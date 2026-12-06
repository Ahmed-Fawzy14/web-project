/** S14: persisted in-app notifications and low-latency invalidation events. */
import { Router } from 'express';
import { ApiError } from './platform.js';
import { hasRole, readAccount } from './accounts.js';

const validId = (value) => /^[1-9][0-9]{0,18}$/.test(String(value)) &&
  BigInt(value) <= 9223372036854775807n;

function options(query = {}) {
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, 'INVALID_LIMIT', 'Choose a page size from 1 to 100.');
  }
  const before = query.before === undefined ? null : String(query.before);
  if (before !== null && !validId(before)) {
    throw new ApiError(400, 'INVALID_CURSOR', 'Choose a valid notification cursor.');
  }
  return { limit, before };
}

export async function notificationPage(db, account, query) {
  if (!account) return { notifications: [], nextCursor: null, unreadCount: 0 };
  const { limit, before } = options(query);
  const { rows } = await db.query(`
    SELECT n.id, n.kind, n.message, n.order_id, n.delivery_id, n.created_at,
      r.read_at IS NOT NULL AS read
    FROM notification_requests n LEFT JOIN notification_reads r ON r.request_id=n.id AND r.recipient_id=$1
    WHERE n.recipient_id=$1 AND ($2::bigint IS NULL OR n.id<$2::bigint)
    ORDER BY n.id DESC LIMIT $3`, [account.id, before, limit + 1]);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const { rows: [count] } = await db.query(`
    SELECT count(*)::int AS unread FROM notification_requests n
    LEFT JOIN notification_reads r ON r.request_id=n.id AND r.recipient_id=$1
    WHERE n.recipient_id=$1 AND r.request_id IS NULL`, [account.id]);
  return { notifications: page.map((row) => ({
    id: String(row.id), userId: account.id, kind: row.kind, text: row.message,
    orderId: row.order_id, deliveryId: row.delivery_id,
    link: account.roles.includes('admin') && row.kind === 'support_escalated' ? '/admin' :
      account.roles.includes('courier') && ['delivery_assigned', 'offer_declined', 'courier_rating'].includes(row.kind)
        ? (row.order_id ? `/courier/jobs/${encodeURIComponent(row.order_id)}` : '/courier') :
        row.order_id ? `/orders/${encodeURIComponent(row.order_id)}` : null,
    at: row.created_at.getTime(), read: row.read,
  })), nextCursor: more ? String(page.at(-1).id) : null, unreadCount: count.unread };
}

export async function readNotifications(db, account) {
  return (await notificationPage(db, account)).notifications;
}

export function notificationsRouter(db) {
  const router = Router();
  router.get('/notifications', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    res.json(await notificationPage(db, req.account, req.query));
  });
  router.post('/notifications/read', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const id = req.body?.id ?? null;
    if (id !== null && !validId(id)) {
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a valid notification.');
    }
    if (id !== null) {
      const { rowCount } = await db.query(
        'SELECT id FROM notification_requests WHERE id=$1 AND recipient_id=$2', [id, req.account.id]);
      if (!rowCount) throw new ApiError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
    }
    await db.query(`
      INSERT INTO notification_reads(request_id,recipient_id)
      SELECT id,recipient_id FROM notification_requests
      WHERE recipient_id=$1 AND ($2::bigint IS NULL OR id=$2::bigint)
      ON CONFLICT DO NOTHING`, [req.account.id, id]);
    res.json(await notificationPage(db, req.account));
  });

  router.get('/events', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(': connected\n\n');
    let closed = false;
    let checking = false;
    let last = null;
    let timer;
    const check = async () => {
      if (closed || checking) return;
      checking = true;
      try {
        const { rows: [session] } = await db.query(
          'SELECT account_id FROM sessions WHERE token_hash=$1 AND expires_at>now()', [req.sessionHash]);
        if (!session || session.account_id !== req.account.id) {
          closed = true;
          if (timer) clearInterval(timer);
          res.end();
          return;
        }
        const current = await readAccount(db, req.account.id);
        const customerId = hasRole(current, 'customer') ? current.id : null;
        const outletIds = hasRole(current, 'restaurant') ? current.outletIds : [];
        const { rows: [row] } = await db.query(`
          SELECT
            (SELECT COALESCE(max(id),0)::text FROM notification_requests WHERE recipient_id=$1) AS notification,
            (SELECT COALESCE(max(q.id),0)::text FROM queue_events q JOIN orders o ON o.id=q.order_id
              WHERE o.customer_id=$4 OR q.outlet_id=ANY($2::text[])) AS queue,
            (SELECT COALESCE(max(created_at)::text,'') FROM withdrawals
              WHERE $3::boolean AND state='requested') AS withdrawal,
            (SELECT COALESCE(max(l.id),0)::text FROM delivery_locations l
              JOIN deliveries d ON d.id=l.delivery_id WHERE d.customer_id=$4
                AND l.role='courier' AND d.status IN ('assigned','picked_up','no_show_pending','meeting')) AS location
        `, [req.account.id, outletIds, hasRole(current, 'admin'), customerId]);
        const next = `${row.notification}:${row.queue}:${row.withdrawal}:${row.location}`;
        if (last !== null && last !== next) res.write('event: refresh\ndata: {}\n\n');
        last = next;
        res.write(': heartbeat\n\n');
      } catch {
        // A reconnect will recover after a transient database failure.
        if (timer) clearInterval(timer);
        res.end();
      } finally {
        checking = false;
      }
    };
    await check();
    if (res.writableEnded) return;
    timer = setInterval(check, 3000);
    res.on('close', () => { closed = true; clearInterval(timer); });
  });
  return router;
}
