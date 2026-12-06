/** S12: scoped support escalations and audited admin resolutions. */
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { requireRole } from './accounts.js';
import { requestNotification } from './notify.js';
import { ApiError, requiredText, transaction } from './platform.js';
import { refundOrder } from './payments.js';

function transcriptInput(value) {
  if (!Array.isArray(value) || value.length > 50) {
    throw new ApiError(400, 'INVALID_TRANSCRIPT', 'The conversation is too long.');
  }
  return value.map((line) => {
    if (!line || !['user', 'assistant'].includes(line.from)) {
      throw new ApiError(400, 'INVALID_TRANSCRIPT', 'The conversation has an invalid message.');
    }
    return { from: line.from, text: requiredText(line.text, 'message', 1000) };
  });
}

function formatCase(row) {
  return {
    id: row.id, userId: row.user_id, userName: row.user_name, orderId: row.order_id,
    deliveryId: row.delivery_id, assignedTo: row.assigned_to, summary: row.summary,
    orderTotal: row.order_total === null ? null : row.order_total / 100,
    orderStatus: row.order_status,
    reason: row.reason, transcript: row.transcript, status: row.status,
    createdAt: row.created_at.getTime(), updatedAt: row.updated_at.getTime(),
    resolution: row.status === 'resolved'
      ? { note: row.resolution_note, outcome: row.outcome, amount: row.refund_amount / 100,
        at: row.resolved_at?.getTime() ?? null } : null,
  };
}

const caseRows = `SELECT c.*, a.name AS user_name, o.total AS order_total, o.status AS order_status
  FROM support_cases c JOIN accounts a ON a.id=c.user_id
  LEFT JOIN orders o ON o.id=c.order_id`;

export async function readSupportCases(db, account) {
  if (!account) return [];
  const admin = account.roles.includes('admin');
  const { rows } = await db.query(
    `${caseRows} WHERE ${admin ? 'true' : 'c.user_id=$1'} ORDER BY c.created_at DESC LIMIT 100`,
    admin ? [] : [account.id]);
  return rows.map(formatCase);
}

export function supportRouter(db, { clock, supportAI }) {
  const router = Router();
  router.get('/support/cases', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    res.json({ cases: await readSupportCases(db, req.account) });
  });
  router.post('/support/cases', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const reason = requiredText(req.body?.reason, 'reason', 500);
    const transcript = transcriptInput(req.body?.transcript ?? []);
    const orderId = req.body?.orderId ?? null;
    const deliveryId = req.body?.deliveryId ?? null;
    const key = req.body?.idempotencyKey ?? null;
    if (key !== null && (typeof key !== 'string' || !key.trim() || key.length > 128)) {
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a valid request key.');
    }
    if (orderId !== null && (typeof orderId !== 'string' || orderId.length > 100)) {
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a valid order.');
    }
    if (deliveryId !== null && (typeof deliveryId !== 'string' || deliveryId.length > 100)) {
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a valid delivery.');
    }
    const record = await transaction(db, async (client) => {
      if (key) {
        const { rows: [replay] } = await client.query(
          'SELECT * FROM support_cases WHERE user_id=$1 AND idempotency_key=$2 FOR UPDATE', [req.account.id, key]);
        if (replay) {
          if (replay.reason !== reason || replay.order_id !== orderId || replay.delivery_id !== deliveryId ||
              JSON.stringify(replay.transcript) !== JSON.stringify(transcript)) {
            throw new ApiError(409, 'CASE_REQUEST_CONFLICT', 'That request key belongs to another case.');
          }
          return { row: (await client.query(`${caseRows} WHERE c.id=$1`, [replay.id])).rows[0], created: false };
        }
      }
      if (orderId) {
        const { rows: [order] } = await client.query('SELECT customer_id FROM orders WHERE id=$1', [orderId]);
        if (!order || order.customer_id !== req.account.id) {
          throw new ApiError(403, 'FORBIDDEN', 'That order is not on your account.');
        }
      }
      if (deliveryId) {
        const { rows: [delivery] } = await client.query(
          'SELECT customer_id,order_id FROM deliveries WHERE id=$1', [deliveryId]);
        if (!delivery || delivery.customer_id !== req.account.id || (orderId && delivery.order_id !== orderId)) {
          throw new ApiError(403, 'FORBIDDEN', 'That delivery is not on your account.');
        }
      }
      const id = randomUUID();
      const summary = `${reason}: ${transcript.filter((line) => line.from === 'user').at(-1)?.text ?? ''}`.slice(0, 300);
      await client.query(
        `INSERT INTO support_cases(id,user_id,order_id,delivery_id,reason,transcript,summary,idempotency_key,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)`,
        [id, req.account.id, orderId, deliveryId, reason, JSON.stringify(transcript), summary, key, clock.now()]);
      const { rows: admins } = await client.query(
        "SELECT account_id FROM account_roles WHERE role='admin'");
      for (const admin of admins) {
        await requestNotification(client, { recipientId: admin.account_id, kind: 'support_escalated',
          message: 'A new support case needs review.', orderId,
          eventKey: `support-created:${id}`, at: clock.now() });
      }
      const { rows: [row] } = await client.query(`${caseRows} WHERE c.id=$1`, [id]);
      return { row, created: true };
    });
    res.status(record.created ? 201 : 200).json({ case: formatCase(record.row) });
  });
  router.get('/support/cases/:id', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const { rows: [row] } = await db.query(`${caseRows} WHERE c.id=$1 AND (c.user_id=$2 OR $3::boolean)`,
      [req.params.id, req.account.id, req.account.roles.includes('admin')]);
    if (!row) throw new ApiError(404, 'CASE_NOT_FOUND', 'Support case not found.');
    res.json({ case: formatCase(row) });
  });
  router.post('/support/cases/:id/messages', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const message = requiredText(req.body?.message, 'message', 1000);
    const key = requiredText(req.body?.idempotencyKey, 'message request key', 128);
    const record = await transaction(db, async (client) => {
      const { rows: [current] } = await client.query('SELECT * FROM support_cases WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!current || (current.user_id !== req.account.id && !req.account.roles.includes('admin'))) {
        throw new ApiError(404, 'CASE_NOT_FOUND', 'Support case not found.');
      }
      const { rows: [prior] } = await client.query(
        'SELECT message FROM support_case_messages WHERE case_id=$1 AND sender_id=$2 AND idempotency_key=$3',
        [current.id, req.account.id, key]);
      if (prior && prior.message !== message) throw new ApiError(409, 'MESSAGE_CONFLICT', 'This request key has another message.');
      if (!prior) {
        if (current.status === 'resolved') throw new ApiError(409, 'CASE_RESOLVED', 'Start a new case for another issue.');
        if (current.transcript.length >= 100) throw new ApiError(409, 'TRANSCRIPT_FULL', 'Start a new case to continue.');
        const from = current.user_id === req.account.id ? 'user' : 'support';
        await client.query(
          'INSERT INTO support_case_messages(case_id,sender_id,idempotency_key,message) VALUES($1,$2,$3,$4)',
          [current.id, req.account.id, key, message]);
        await client.query(`UPDATE support_cases SET transcript=transcript || $2::jsonb,updated_at=$3 WHERE id=$1`,
          [current.id, JSON.stringify([{ from, text: message }]), clock.now()]);
        await requestNotification(client, { recipientId: from === 'support' ? current.user_id : current.assigned_to,
          kind: 'support_message', message: 'Your support case has a new message.', orderId: current.order_id,
          eventKey: `support-message:${current.id}:${req.account.id}:${key}`, at: clock.now() });
      }
      return (await client.query(`${caseRows} WHERE c.id=$1`, [current.id])).rows[0];
    });
    res.json({ case: formatCase(record) });
  });
  router.post('/support/answer', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const question = requiredText(req.body?.question, 'question', 1000);
    const orderId = req.body?.orderId ?? null;
    let order = null;
    if (orderId !== null) {
      const { rows: [owned] } = await db.query(
        'SELECT id,status,total FROM orders WHERE id=$1 AND customer_id=$2', [orderId, req.account.id]);
      if (!owned) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      order = owned;
    }
    try {
      const answer = await supportAI?.answer({ question, order });
      if (answer) return res.json({ answer, mode: 'provider' });
    } catch {
      // Provider errors cannot change operational state; the customer gets a clear fallback.
    }
    return res.json({ mode: 'unavailable',
      answer: 'Live AI support is unavailable. You can check your order in Orders or ask a person to review this issue.' });
  });
  router.get('/admin/support/cases', async (req, res) => {
    requireRole(req.account, 'admin');
    res.json({ cases: await readSupportCases(db, req.account) });
  });
  router.post('/admin/support/cases/:id/assign', async (req, res) => {
    requireRole(req.account, 'admin');
    const assigneeId = req.body?.assigneeId ?? req.account.id;
    const reason = requiredText(req.body?.reason, 'assignment reason', 500);
    const record = await transaction(db, async (client) => {
      const { rows: [staff] } = await client.query(
        "SELECT 1 FROM account_roles WHERE account_id=$1 AND role='admin'", [assigneeId]);
      if (!staff) throw new ApiError(400, 'INVALID_ASSIGNEE', 'Choose an admin account.');
      const { rows: [current] } = await client.query('SELECT * FROM support_cases WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!current) throw new ApiError(404, 'CASE_NOT_FOUND', 'Support case not found.');
      if (current.status !== 'open') throw new ApiError(409, 'CASE_RESOLVED', 'This case is already resolved.');
      if (current.assigned_to !== assigneeId) {
        await client.query('UPDATE support_cases SET assigned_to=$2,updated_at=$3 WHERE id=$1',
          [current.id, assigneeId, clock.now()]);
        await client.query(`INSERT INTO admin_action_audit(actor_id,action,target_id,details,actor_role,reason,outcome)
          VALUES($1,'assign_support_case',$2,$3,'admin',$4,'assigned')`,
          [req.account.id, current.id, JSON.stringify({ before: current.assigned_to, after: assigneeId }), reason]);
      }
      return (await client.query(`${caseRows} WHERE c.id=$1`, [current.id])).rows[0];
    });
    res.json({ case: formatCase(record) });
  });
  router.post('/admin/support/cases/:id/resolve', async (req, res) => {
    requireRole(req.account, 'admin');
    const outcome = req.body?.outcome;
    if (!['no_action', 'refund'].includes(outcome)) {
      throw new ApiError(400, 'INVALID_OUTCOME', 'Choose a resolution outcome.');
    }
    const note = requiredText(req.body?.note, 'resolution note', 500);
    const amount = outcome === 'refund' ? req.body?.refundAmountPiastres : 0;
    if (!Number.isSafeInteger(amount) || amount < 0 || (outcome === 'refund' && amount === 0)) {
      throw new ApiError(400, 'INVALID_AMOUNT', 'Enter a positive refund amount in piastres.');
    }
    const record = await transaction(db, async (client) => {
      const { rows: [current] } = await client.query(
        'SELECT * FROM support_cases WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!current) throw new ApiError(404, 'CASE_NOT_FOUND', 'Support case not found.');
      if (current.status === 'resolved') {
        if (current.outcome === outcome && current.refund_amount === amount && current.resolution_note === note) {
          return (await client.query(`${caseRows} WHERE c.id=$1`, [current.id])).rows[0];
        }
        throw new ApiError(409, 'CASE_RESOLVED', 'This case has already been resolved.');
      }
      if (outcome === 'refund') {
        if (!current.order_id) throw new ApiError(400, 'ORDER_REQUIRED', 'A refund needs an order on this case.');
        const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [current.order_id]);
        const { rows: [prior] } = await client.query(`
          SELECT
            COALESCE((SELECT sum(r.amount) FROM refunds r JOIN checkouts c ON c.id=r.checkout_id
              WHERE (c.order_id=$1 OR c.target_order_id=$1) AND c.purpose IN ('order','order_edit')
                AND r.destination='original' AND r.state IN ('paid','pending')),0)::int AS original_refunds,
            COALESCE((SELECT sum(w.amount) FROM wallet_entries w
              WHERE w.order_id=$1 AND w.account_id=$2 AND w.kind='refund_credit' AND w.bucket='credit'),0)::int AS wallet_refunds
        `, [order.id, current.user_id]);
        if (amount > order.total - prior.original_refunds - prior.wallet_refunds) {
          throw new ApiError(409, 'REFUND_LIMIT', 'The refund exceeds the remaining food order amount.');
        }
        await refundOrder(client, { order, amount, destination: 'wallet',
          keyPrefix: `support-refund:${current.id}`, note: `Support resolution: ${note}`, at: clock.now() });
      }
      await client.query(`
        UPDATE support_cases SET status='resolved', resolved_at=$2, resolved_by=$3,
          resolution_note=$4, outcome=$5, refund_amount=$6, updated_at=$2 WHERE id=$1`,
        [current.id, clock.now(), req.account.id, note, outcome, amount]);
      await client.query(
        `INSERT INTO admin_action_audit(actor_id,action,target_id,details,actor_role,reason,outcome)
         VALUES($1,'resolve_support_case',$2,$3,'admin',$4,$5)`,
        [req.account.id, current.id, JSON.stringify({ before: current.status, after: 'resolved', amount }), note, outcome]);
      await requestNotification(client, { recipientId: current.user_id, kind: 'support_resolved',
        message: 'The team resolved your support case. Open Support to see the decision.',
        orderId: current.order_id, eventKey: `support-resolved:${current.id}`, at: clock.now() });
      return (await client.query(`${caseRows} WHERE c.id=$1`, [current.id])).rows[0];
    });
    res.json({ case: formatCase(record) });
  });
  router.get('/admin/actions', async (req, res) => {
    requireRole(req.account, 'admin');
    const { rows } = await db.query(
      'SELECT actor_id,action,target_id,details,actor_role,reason,outcome,created_at FROM admin_action_audit ORDER BY id DESC LIMIT 100');
    res.json({ actions: rows.map((row) => ({ actorId: row.actor_id, action: row.action,
      targetId: row.target_id, details: row.details, actorRole: row.actor_role,
      reason: row.reason, outcome: row.outcome, at: row.created_at.getTime() })) });
  });
  return router;
}
