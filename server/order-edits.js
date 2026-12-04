/** S06: customers edit or cancel a paid order while it waits in the queue. Money is integer piastres. */
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { defaultChoices, lineKey, linesTotal, MAX_QUANTITY, resolveLine } from '../src/domain/orders.js';
import { requireRole } from './accounts.js';
import { readOutlet } from './catalog.js';
import { requestNotification } from './notify.js';
import { purposeHandlers, refundCheckout, refundOrder, settleCheckout } from './payments.js';
import { ApiError, digest, requiredText, transaction } from './platform.js';
import { readOrder } from './queue.js';

/** FR-05: more than this many orders must be ahead for an edit or food cancellation. */
export const EDIT_MIN_AHEAD = 3;
const COURIER_STATUSES = ['assigned', 'picked_up', 'no_show_pending', 'meeting', 'problem'];

/** Lock the outlet (serializing with kitchen transitions), then the order. */
export async function lockOrderForChange(client, orderId) {
  const { rows: [found] } = await client.query('SELECT outlet_id FROM orders WHERE id=$1', [orderId]);
  if (!found) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  await client.query('SELECT id FROM outlets WHERE id=$1 FOR NO KEY UPDATE', [found.outlet_id]);
  const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [orderId]);
  return order;
}

/** Orders ahead in the same outlet's line (queued or preparing, lower sequence). Walk-ins count. */
export async function ordersAheadOf(client, order) {
  const { rows: [{ count }] } = await client.query(
    `SELECT count(*)::int AS count FROM orders WHERE outlet_id=$1 AND status IN ('queued','preparing') AND seq<$2`,
    [order.outlet_id, order.seq],
  );
  return count;
}

/** The FR-05 rule: still queued and more than two orders ahead. */
export async function editRule(client, order) {
  if (order.status !== 'queued') {
    return { allowed: false, reason: 'Preparation has started or the order is finished, so it can no longer be edited or cancelled.' };
  }
  const ahead = await ordersAheadOf(client, order);
  if (ahead < EDIT_MIN_AHEAD) {
    return { allowed: false, reason: `Only ${ahead} ${ahead === 1 ? 'order is' : 'orders are'} ahead, so this order can no longer be edited or cancelled.` };
  }
  return { allowed: true, reason: null, ahead };
}

async function requireEditable(client, order) {
  const rule = await editRule(client, order);
  if (!rule.allowed) throw new ApiError(409, 'EDIT_LOCKED', rule.reason);
}

function ownOrder(account, order) {
  requireRole(account, 'customer');
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  if (order.customer_id !== account.id) throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this order.');
}

function destinationOf(value) {
  if (value === undefined) return 'original';
  if (!['original', 'wallet'].includes(value)) throw new ApiError(400, 'INVALID_INPUT', 'Choose card or wallet for the refund.');
  return value;
}

const keyOf = (line) => lineKey({ itemId: line.itemId, choices: line.choices ?? {} });

/**
 * Build the edited lines. Kept units keep their paid price (decision 3); added units use today's price.
 * Kept units are allowed even if the item is now sold out; added units need an available item.
 */
export function buildEditLines(outlet, oldLines, rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new ApiError(400, 'EMPTY_EDIT', 'An edit must keep at least one item. Cancel the order instead.');
  }
  if (rawLines.length > 50) throw new ApiError(400, 'INVALID_ORDER', 'Too many lines.');
  const wanted = new Map();
  for (const raw of rawLines) {
    if (!raw || typeof raw.itemId !== 'string' || !Number.isInteger(raw.qty) || raw.qty < 1 || raw.qty > MAX_QUANTITY) {
      throw new ApiError(400, 'INVALID_ORDER', 'Check item and quantity.');
    }
    if (raw.choices !== undefined && (!raw.choices || typeof raw.choices !== 'object' || Array.isArray(raw.choices))) {
      throw new ApiError(400, 'INVALID_OPTIONS', 'Choose valid menu options.');
    }
    const item = outlet.menu.find(({ id }) => id === raw.itemId);
    let choices;
    if (item) {
      const given = raw.choices ?? {};
      const invalid = Object.entries(given).some(([group, value]) => !item.options?.some(
        (option) => option.id === group && option.choices.some(({ id }) => id === value)));
      if (invalid) throw new ApiError(400, 'INVALID_OPTIONS', 'Choose valid menu options.');
      choices = { ...defaultChoices(item), ...given };
    } else {
      const previous = oldLines.filter((line) => line.itemId === raw.itemId);
      const keys = [...new Set(previous.map(keyOf))];
      if (!keys.length) throw new ApiError(400, 'INVALID_ORDER', 'This item is not on the outlet menu.');
      if (raw.choices === undefined && keys.length === 1) choices = previous[0].choices;
      else {
        const match = previous.find((line) => keyOf(line) === lineKey({ itemId: raw.itemId, choices: raw.choices ?? {} }));
        if (!match) throw new ApiError(400, 'INVALID_OPTIONS', 'Choose valid menu options.');
        choices = match.choices;
      }
    }
    const key = lineKey({ itemId: raw.itemId, choices });
    const entry = wanted.get(key) ?? { itemId: raw.itemId, choices, qty: 0, item };
    entry.qty += raw.qty;
    if (entry.qty > MAX_QUANTITY) throw new ApiError(400, 'INVALID_ORDER', 'Item quantity exceeds the maximum.');
    wanted.set(key, entry);
  }
  const lines = [];
  for (const [key, entry] of wanted) {
    const previous = oldLines.filter((line) => keyOf(line) === key);
    const oldQty = previous.reduce((sum, line) => sum + line.qty, 0);
    let keep = Math.min(entry.qty, oldQty);
    const kept = [];
    for (const line of previous) {
      if (keep <= 0) break;
      const qty = Math.min(line.qty, keep);
      kept.push({ ...line, qty });
      keep -= qty;
    }
    const extra = entry.qty - oldQty;
    if (extra > 0) {
      if (!entry.item?.available) throw new ApiError(400, 'ITEM_UNAVAILABLE', 'This item is not available to add.');
      const fresh = resolveLine(outlet, { itemId: entry.itemId, qty: extra, choices: entry.choices });
      const same = kept.find((line) => line.unitPrice === fresh.unitPrice && line.prepMinutes === fresh.prepMinutes);
      if (same) same.qty += extra;
      else kept.push(fresh);
    }
    lines.push(...kept);
  }
  const before = new Map();
  for (const line of oldLines) before.set(keyOf(line), (before.get(keyOf(line)) ?? 0) + line.qty);
  const unchanged = before.size === wanted.size && [...wanted].every(([key, { qty }]) => before.get(key) === qty);
  return { lines, total: Math.round(linesTotal(lines) * 100), unchanged };
}

async function orderLines(client, orderId) {
  const { rows } = await client.query('SELECT snapshot FROM order_items WHERE order_id=$1 ORDER BY line_number', [orderId]);
  return rows.map(({ snapshot }) => snapshot);
}

/** Replace the order's lines and total. Queue position and order number never change. */
async function applyLines(client, order, lines, total) {
  await client.query('DELETE FROM order_items WHERE order_id=$1', [order.id]);
  for (const [index, line] of lines.entries()) {
    await client.query('INSERT INTO order_items VALUES ($1,$2,$3)', [order.id, index, line]);
  }
  await client.query('UPDATE orders SET total=$2 WHERE id=$1', [order.id, total]);
  await client.query("INSERT INTO queue_events(outlet_id,order_id,kind) VALUES ($1,$2,'edited')", [order.outlet_id, order.id]);
}

function formatEdit(edit) {
  return {
    id: edit.id, orderId: edit.order_id, state: edit.state, reason: edit.reason,
    oldTotalPiastres: edit.old_total, newTotalPiastres: edit.new_total, differencePiastres: edit.difference,
    refundDestination: edit.refund_destination,
  };
}

/** Payment outcome of an edit's price increase (decision 1: the edit waits until it is paid). */
purposeHandlers.order_edit = async (client, checkout, outcome, { clock }) => {
  const now = clock.now();
  const order = await lockOrderForChange(client, checkout.target_order_id);
  const { rows: [edit] } = await client.query('SELECT * FROM order_edits WHERE id=$1 FOR NO KEY UPDATE', [checkout.target_id]);
  if (outcome === 'failed') {
    if (edit.state === 'pending_payment') {
      await client.query("UPDATE order_edits SET state='failed', reason=$2, decided_at=$3 WHERE id=$1",
        [edit.id, 'Payment was declined or abandoned. Your order is unchanged.', now]);
    }
    return;
  }
  const refundExtra = (reason) => refundCheckout(client, {
    checkout, amount: checkout.total, destination: 'original', key: `edit-unused:${checkout.id}`,
    orderId: order.id, note: reason, at: now,
  });
  if (edit.state !== 'pending_payment') {
    await refundExtra('Edit was no longer pending, payment returned');
    return;
  }
  const rule = await editRule(client, order);
  if (!rule.allowed || order.total !== edit.old_total) {
    const reason = rule.allowed ? 'The order changed during payment. Your payment was refunded.' : `${rule.reason} Your payment was refunded.`;
    await client.query("UPDATE order_edits SET state='rejected', reason=$2, decided_at=$3 WHERE id=$1", [edit.id, reason, now]);
    await refundExtra('Edit could not be applied');
    await requestNotification(client, { recipientId: order.customer_id, kind: 'edit_rejected', message: reason, orderId: order.id, at: now });
    return;
  }
  await applyLines(client, order, edit.new_lines, edit.new_total);
  await client.query("UPDATE order_edits SET state='applied', decided_at=$2 WHERE id=$1", [edit.id, now]);
  await requestNotification(client, { recipientId: order.customer_id, kind: 'order_edited', message: 'Your order was updated.', orderId: order.id, at: now });
};

async function readEdit(db, id) {
  const { rows: [edit] } = await db.query('SELECT * FROM order_edits WHERE id=$1', [id]);
  return edit;
}

async function editResponse(db, req, res, edit, checkout) {
  const body = { edit: formatEdit(edit) };
  if (edit.state === 'applied') return res.status(200).json({ ...body, order: await readOrder(db, req.account, edit.order_id) });
  if (edit.state === 'pending_payment') {
    const payment = checkout ? { id: checkout.id, state: checkout.state, amountPiastres: checkout.total } : null;
    if (checkout?.checkoutUrl) payment.checkoutUrl = checkout.checkoutUrl;
    return res.status(202).json({ ...body, payment });
  }
  if (edit.state === 'failed') return res.status(402).json({ ...body, error: { code: 'PAYMENT_DECLINED', message: edit.reason } });
  return res.status(409).json({ ...body, error: { code: 'EDIT_LOCKED', message: edit.reason ?? 'This edit was not applied.' } });
}

/**
 * Cancel the food of a queued order (FR-05) and refund it. The caller holds the outlet and order locks.
 * Refuses when a courier is assigned: that goes through S08 delivery cancellation.
 */
export async function cancelOrderFood(client, order, { destination, now, keyPrefix, allowCourier = false }) {
  await requireEditable(client, order);
  const { rows: active } = await client.query(
    `SELECT id, status FROM deliveries WHERE order_id=$1 AND status IN ('open','assigned','picked_up','no_show_pending','meeting','problem')`,
    [order.id],
  );
  if (!allowCourier && active.some(({ status }) => COURIER_STATUSES.includes(status))) {
    throw new ApiError(409, 'COURIER_ASSIGNED', 'A courier is assigned. Cancel from the delivery page.');
  }
  for (const delivery of active.filter(({ status }) => status === 'open')) {
    await client.query("UPDATE deliveries SET status='closed', closed_at=$2 WHERE id=$1", [delivery.id, now]);
    await client.query("UPDATE delivery_offers SET state='closed', updated_at=$2 WHERE delivery_id=$1 AND state='pending'", [delivery.id, now]);
  }
  await client.query(
    "UPDATE order_edits SET state='cancelled', reason='Order was cancelled', decided_at=$2 WHERE order_id=$1 AND state='pending_payment'",
    [order.id, now],
  );
  await client.query("UPDATE orders SET status='cancelled', cancelled_at=$2 WHERE id=$1", [order.id, now]);
  await client.query("INSERT INTO queue_events(outlet_id,order_id,kind) VALUES ($1,$2,'cancelled')", [order.outlet_id, order.id]);
  await client.query("DELETE FROM handoff_codes WHERE order_id=$1", [order.id]);
  await refundOrder(client, { order, amount: order.total, destination, keyPrefix, note: 'Order cancelled', at: now });
  await requestNotification(client, {
    recipientId: order.customer_id, kind: 'order_cancelled', message: 'Your order was cancelled and refunded.', orderId: order.id, at: now,
  });
}

/** S06 routes. */
export function orderEditsRouter(db, services) {
  const { clock } = services;
  const router = Router();

  router.get('/orders/:id/edit-rule', async (req, res) => {
    const result = await transaction(db, async (client) => {
      const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id=$1', [req.params.id]);
      ownOrder(req.account, order);
      return editRule(client, order);
    });
    res.json({ allowed: result.allowed, reason: result.reason });
  });

  router.post('/orders/:id/edit', async (req, res) => {
    requireRole(req.account, 'customer');
    const body = req.body ?? {};
    const key = requiredText(body.idempotencyKey, 'idempotency key', 128);
    const destination = destinationOf(body.refundDestination);
    const fingerprint = digest(JSON.stringify({ lines: body.lines ?? null, method: body.paymentMethod ?? null, destination }));
    const outcome = await transaction(db, async (client) => {
      const order = await lockOrderForChange(client, req.params.id);
      ownOrder(req.account, order);
      const { rows: [replay] } = await client.query('SELECT * FROM order_edits WHERE order_id=$1 AND idempotency_key=$2', [order.id, key]);
      if (replay) {
        if (replay.input_hash !== fingerprint) throw new ApiError(409, 'EDIT_CONFLICT', 'This key was used with a different edit.');
        const { rows: [checkout] } = await client.query("SELECT * FROM checkouts WHERE target_id=$1 AND purpose='order_edit'", [replay.id]);
        return { edit: replay, checkout, replay: true };
      }
      const { rows: [pending] } = await client.query("SELECT id FROM order_edits WHERE order_id=$1 AND state='pending_payment'", [order.id]);
      if (pending) throw new ApiError(409, 'EDIT_PENDING', 'Finish or cancel the earlier edit payment first.');
      await requireEditable(client, order);
      const outlet = await readOutlet(client, order.outlet_id);
      const oldLines = await orderLines(client, order.id);
      const { lines, total, unchanged } = buildEditLines(outlet, oldLines, body.lines);
      if (unchanged) return { unchanged: true };
      const difference = total - order.total;
      const now = clock.now();
      const id = randomUUID();
      if (difference > 0 && !['card', 'apple_pay', 'wallet'].includes(body.paymentMethod)) {
        throw new ApiError(400, 'INVALID_PAYMENT_METHOD', 'Choose how to pay the difference.');
      }
      const state = difference > 0 ? 'pending_payment' : 'applied';
      const { rows: [edit] } = await client.query(
        `INSERT INTO order_edits(id,order_id,account_id,idempotency_key,input_hash,new_lines,old_total,new_total,difference,refund_destination,state,created_at,decided_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [id, order.id, req.account.id, key, fingerprint, JSON.stringify(lines), order.total, total, difference, destination,
          state, now, state === 'applied' ? now : null],
      );
      if (difference <= 0) {
        await applyLines(client, order, lines, total);
        if (difference < 0) {
          await refundOrder(client, { order, amount: -difference, destination, keyPrefix: `edit:${id}`, note: 'Order edit refund', at: now });
        }
        await requestNotification(client, { recipientId: order.customer_id, kind: 'order_edited', message: 'Your order was updated.', orderId: order.id, at: now });
        return { edit };
      }
      if (body.paymentMethod === 'apple_pay' && services.provider.open) {
        throw new ApiError(400, 'INVALID_PAYMENT_METHOD', 'Apple Pay is unavailable in Stripe Sandbox.');
      }
      const { rows: [checkout] } = await client.query(
        `INSERT INTO checkouts(id,account_id,outlet_id,idempotency_key,input_hash,method,total,lines,state,provider,purpose,target_order_id,target_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'[]','pending',$8,'order_edit',$9,$10) RETURNING *`,
        [randomUUID(), req.account.id, order.outlet_id, `edit:${id}`, fingerprint, body.paymentMethod, difference,
          services.provider.name, order.id, id],
      );
      return { edit, checkout };
    });
    if (outcome.unchanged) return res.json({ edit: { state: 'unchanged', differencePiastres: 0 } });
    let { checkout } = outcome;
    if (checkout?.state === 'pending') {
      try {
        checkout = await settleCheckout(db, services, checkout);
      } catch (error) {
        if (!error.type?.startsWith('Stripe')) throw error;
      }
    }
    return editResponse(db, req, res, await readEdit(db, outcome.edit.id), checkout);
  });

  router.post('/orders/:id/cancel', async (req, res) => {
    requireRole(req.account, 'customer');
    const destination = destinationOf(req.body?.refundDestination);
    await transaction(db, async (client) => {
      const order = await lockOrderForChange(client, req.params.id);
      ownOrder(req.account, order);
      if (order.status === 'cancelled') throw new ApiError(409, 'ALREADY_CANCELLED', 'This order is already cancelled.');
      await cancelOrderFood(client, order, { destination, now: clock.now(), keyPrefix: `cancel:${order.id}` });
    });
    res.json({ order: await readOrder(db, req.account, req.params.id) });
  });

  return router;
}
