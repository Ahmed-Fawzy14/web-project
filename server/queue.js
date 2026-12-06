/** PostgreSQL-backed FIFO admission, kitchen transitions, and wait estimates. */
import { Router } from 'express';
import { estimateMinutes, linesTotal, ordersAhead, orderPrepMinutes, outletWaitMinutes } from '../src/domain/orders.js';
import { hasRole, requireOutlet, requireRole } from './accounts.js';
import { readOutlet, snapshotCart } from './catalog.js';
import { ApiError, transaction } from './platform.js';
import { requestNotification } from './notify.js';

const orderRows = `SELECT o.*, a.name AS customer_name, c.provider AS payment_provider,
  COALESCE((SELECT jsonb_agg(snapshot ORDER BY line_number)
  FROM order_items WHERE order_id=o.id), '[]') AS lines FROM orders o
  LEFT JOIN accounts a ON a.id=o.customer_id LEFT JOIN checkouts c ON c.order_id=o.id`;

/** Convert private database rows to the existing order view model. */
function formatOrder(row) {
  const result = {
    id: row.id, outletId: row.outlet_id, customerId: row.customer_id, seq: row.seq,
    source: row.source === 'walk-in' ? 'walk_in' : 'app', status: row.status,
    customerName: row.customer_name ?? 'Walk-in customer', total: row.total / 100, lines: row.lines,
    payment: row.customer_id ? {
      method: row.payment_method, amount: row.total / 100, provider: row.payment_provider ?? 'simulated',
    } : null,
    placedAt: row.created_at.getTime(), prepStartedAt: row.started_at?.getTime() ?? null,
    readyAt: row.ready_at?.getTime() ?? null, collectedAt: row.collected_at?.getTime() ?? null,
    destination: 'pickup', delivery: null,
  };
  return result;
}

/** Publish a committed queue change for downstream notification consumers. */
async function recordQueueEvent(db, outletId, orderId, kind) {
  await db.query('INSERT INTO queue_events(outlet_id,order_id,kind) VALUES ($1,$2,$3)', [outletId, orderId, kind]);
}

/** Start the first queued order when preparation capacity is free. The caller holds the outlet lock. */
async function startNext(db, outletId) {
  const { rows: [next] } = await db.query(
    `UPDATE orders SET status='preparing', started_at=clock_timestamp()
     WHERE id=(SELECT id FROM orders WHERE outlet_id=$1 AND status='queued' ORDER BY seq LIMIT 1)
       AND NOT EXISTS(SELECT 1 FROM orders WHERE outlet_id=$1 AND status='preparing') RETURNING id`, [outletId],
  );
  if (next) await recordQueueEvent(db, outletId, next.id, 'preparing');
}

/** Atomically allocate an outlet sequence and store the immutable ordered lines. */
export async function enqueueOrder(db, { outletId, customerId, lines, total, method }) {
  const { rows: [outlet] } = await db.query(
    'UPDATE outlets SET last_sequence=last_sequence+1 WHERE id=$1 RETURNING last_sequence', [outletId],
  );
  if (!outlet) throw new ApiError(404, 'OUTLET_NOT_FOUND', 'Outlet not found.');
  const { rows: [{ number }] } = await db.query("SELECT nextval('order_number') AS number");
  const id = `ord-${number}`;
  await db.query(
    `INSERT INTO orders(id,outlet_id,customer_id,seq,source,status,total,payment_method)
     VALUES ($1,$2,$3,$4,$5,'queued',$6,$7)`,
    [id, outletId, customerId, outlet.last_sequence, customerId ? 'app' : 'walk-in', total, method],
  );
  for (const [index, line] of lines.entries()) {
    await db.query('INSERT INTO order_items VALUES ($1,$2,$3)', [id, index, line]);
  }
  await recordQueueEvent(db, outletId, id, 'queued');
  await startNext(db, outletId);
  return id;
}

/** Query active kitchen work for estimating position without returning other customers' records. */
async function kitchenWork(db) {
  const { rows } = await db.query(`${orderRows} WHERE o.status IN ('queued','preparing')`);
  const orders = rows.map(formatOrder);
  return orders;
}

/** Resolve visible orders and their positions against the same saved kitchen state. */
export async function readQueueView(db, account) {
  const kitchen = await kitchenWork(db);
  const now = Date.now();
  const waits = Object.fromEntries(
    [...new Set(kitchen.map(({ outletId }) => outletId))].map((id) => [id, outletWaitMinutes(id, kitchen, now)]),
  );
  const counts = {};
  for (const order of kitchen) counts[order.outletId] = (counts[order.outletId] ?? 0) + 1;
  if (!account) return { orders: [], waits, counts };
  const customerId = hasRole(account, 'customer') ? account.id : null;
  const outlets = hasRole(account, 'restaurant') ? account.outletIds : [];
  const courierId = hasRole(account, 'courier') ? account.id : null;
  const { rows } = await db.query(
    `${orderRows} WHERE o.customer_id=$1 OR o.outlet_id=ANY($2::text[])
       OR ($3::text IS NOT NULL AND o.id IN
         (SELECT order_id FROM deliveries WHERE courier_id=$3 OR
           (status='open' AND customer_id<>$3)))
       ORDER BY o.created_at DESC`,
    [customerId, outlets, courierId],
  );
  const orders = rows.map(formatOrder).map((order) => ({
    ...order, ordersAhead: ordersAhead(order, kitchen).length, estimateMinutes: estimateMinutes(order, kitchen, now),
  }));
  return { orders, waits, counts };
}

/** Check outlet membership and move a kitchen order through a permitted transition. */
async function transitionOrder(db, account, outletId, orderId, action) {
  requireOutlet(account, outletId);
  await db.query('SELECT id FROM outlets WHERE id=$1 FOR NO KEY UPDATE', [outletId]);
  const updated = action === 'ready'
    ? await db.query(
      `UPDATE orders SET status='ready', ready_at=clock_timestamp()
       WHERE id=$1 AND outlet_id=$2 AND status='preparing'`, [orderId, outletId],
    )
    : await db.query(
      `UPDATE orders SET status='collected', collected_at=clock_timestamp()
       WHERE id=$1 AND outlet_id=$2 AND status='ready' AND source='walk-in'`, [orderId, outletId],
    );
  if (!updated.rowCount) throw new ApiError(409, 'INVALID_TRANSITION', 'The order cannot make this transition.');
  await recordQueueEvent(db, outletId, orderId, action);
  if (action === 'ready') {
    const { rows: [order] } = await db.query('SELECT customer_id FROM orders WHERE id=$1', [orderId]);
    await requestNotification(db, { recipientId: order?.customer_id, kind: 'order_ready',
      message: 'Your order is ready for pickup.', orderId,
      eventKey: `order-ready:${orderId}`, at: new Date() });
  }
  if (action === 'ready') await startNext(db, outletId);
}

/** Read one order through its owner or assigned restaurant scope. */
export async function readOrder(db, account, orderId) {
  if (!account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  const { rows: [row] } = await db.query(`${orderRows} WHERE o.id=$1`, [orderId]);
  if (!row) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  if (row.customer_id === account.id) requireRole(account, 'customer');
  else requireOutlet(account, row.outlet_id);
  const order = formatOrder(row);
  const kitchen = await kitchenWork(db);
  const count = ordersAhead(order, kitchen).length;
  const estimate = estimateMinutes(order, kitchen, Date.now());
  return { ...order, ordersAhead: count, estimateMinutes: estimate };
}

/** Build order, walk-in and staff preparation routes. */
export function queueRouter(db) {
  const router = Router();
  router.get('/orders/:id', async (req, res) => res.json({ order: await readOrder(db, req.account, req.params.id) }));
  router.get('/outlets/:id/queue', async (req, res) => {
    requireOutlet(req.account, req.params.id);
    const view = await readQueueView(db, req.account);
    res.json({ orders: view.orders.filter(({ outletId }) => outletId === req.params.id) });
  });
  router.get('/outlets/:id/queue/metrics', async (req, res) => {
    requireOutlet(req.account, req.params.id);
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { rows } = await db.query(`${orderRows} WHERE o.outlet_id=$1 AND o.ready_at >= $2`, [req.params.id, since]);
    const estimates = rows.map((row) => ({
      orderId: row.id, estimatedMinutes: orderPrepMinutes(row.lines),
      actualMinutes: (row.ready_at - row.started_at) / 60000,
    }));
    const totalError = estimates.reduce((sum, sample) => sum + Math.abs(sample.estimatedMinutes - sample.actualMinutes), 0);
    res.json({
      since, readyCount: rows.length, collectedCount: rows.filter(({ collected_at }) => collected_at).length,
      meanAbsolutePrepErrorMinutes: estimates.length ? totalError / estimates.length : null, estimates,
    });
  });
  router.post('/outlets/:id/walk-ins', async (req, res) => {
    const outletId = req.params.id;
    requireOutlet(req.account, outletId);
    const orderId = await transaction(db, async (client) => {
      await client.query('SELECT id FROM outlets WHERE id=$1 FOR NO KEY UPDATE', [outletId]);
      const outlet = await readOutlet(client, outletId);
      const lines = snapshotCart(outlet, req.body?.lines, true);
      const total = Math.round(linesTotal(lines) * 100);
      return enqueueOrder(client, { outletId, customerId: null, lines, total, method: 'walk-in' });
    });
    res.status(201).json({ orderId });
  });
  for (const action of ['ready', 'collected']) {
    router.post(`/outlets/:id/queue/:orderId/${action}`, async (req, res) => {
      await transaction(db, (client) => transitionOrder(client, req.account, req.params.id, req.params.orderId, action));
      res.json({});
    });
  }
  return router;
}
