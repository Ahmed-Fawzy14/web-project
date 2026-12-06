/** S13: authenticated proposals. Domain routes remain the sole executors of changes. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import { interpret } from '../src/assistant/interpret.js';
import { linesTotal } from '../src/domain/orders.js';
import { requireRole } from './accounts.js';
import { readOutlet, snapshotCart } from './catalog.js';
import { buildEditLines, editRule } from './order-edits.js';
import { ApiError, requiredText, transaction } from './platform.js';

const methods = new Set(['card', 'apple_pay', 'wallet']);
const destinations = new Set(['original', 'wallet']);
const minutes = 5 * 60 * 1000;

function choice(value, allowed, label) {
  if (!allowed.has(value)) throw new ApiError(400, 'INVALID_PROPOSAL', `Choose a valid ${label}.`);
  return value;
}
function identifier(value, label) { return requiredText(value, label, 100); }

async function ownedOrder(db, account, id) {
  const { rows: [order] } = await db.query('SELECT * FROM orders WHERE id=$1', [id]);
  if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  if (order.customer_id !== account.id) throw new ApiError(403, 'FORBIDDEN', 'That order is not yours.');
  return order;
}

/** The quote contains every material value that must still match on confirmation. */
async function describe(db, account, intent, input) {
  requireRole(account, 'customer');
  const body = input ?? {};
  if (intent === 'place_order' || intent === 'cart_build') {
    const outletId = identifier(body.outletId, 'outlet');
    const outlet = await readOutlet(db, outletId);
    const lines = snapshotCart(outlet, body.lines);
    const normalized = lines.map(({ itemId, qty, choices }) => ({ itemId, qty, choices }));
    const method = intent === 'place_order' ? choice(body.paymentMethod, methods, 'payment method') : null;
    return { payload: { outletId, lines: normalized, paymentMethod: method },
      quote: { outletId, totalPiastres: Math.round(linesTotal(lines) * 100), lines: normalized },
      summary: `${outlet.name}: ${normalized.length} item lines, EGP ${linesTotal(lines).toFixed(2)}` };
  }
  if (intent === 'status') {
    const order = await ownedOrder(db, account, identifier(body.orderId, 'order'));
    return { payload: { orderId: order.id }, quote: { status: order.status },
      summary: `Order ${order.id} is ${order.status}.` };
  }
  if (intent === 'cancel_order' || intent === 'edit_order') {
    const order = await ownedOrder(db, account, identifier(body.orderId, 'order'));
    const rule = await editRule(db, order);
    if (!rule.allowed) throw new ApiError(409, 'EDIT_LOCKED', rule.reason);
    const destination = choice(body.refundDestination ?? 'original', destinations, 'refund destination');
    if (intent === 'cancel_order') {
      return { payload: { orderId: order.id, refundDestination: destination },
        quote: { status: order.status, totalPiastres: order.total, ahead: rule.ahead },
        summary: `Cancel order ${order.id}; refund EGP ${(order.total / 100).toFixed(2)} to ${destination}.` };
    }
    const outlet = await readOutlet(db, order.outlet_id);
    const { rows } = await db.query('SELECT snapshot FROM order_items WHERE order_id=$1 ORDER BY line_number', [order.id]);
    const edit = buildEditLines(outlet, rows.map(({ snapshot }) => snapshot), body.lines);
    const method = edit.total > order.total ? choice(body.paymentMethod, methods, 'payment method') : null;
    return { payload: { orderId: order.id, lines: body.lines, paymentMethod: method,
      refundDestination: destination },
      quote: { status: order.status, oldTotalPiastres: order.total,
        newTotalPiastres: edit.total, ahead: rule.ahead },
      summary: `Edit order ${order.id}; price change EGP ${((edit.total - order.total) / 100).toFixed(2)}.` };
  }
  if (intent === 'delivery_request') {
    const order = await ownedOrder(db, account, identifier(body.orderId, 'order'));
    const address = body.address;
    const fee = body.feePiastres;
    if (!address || typeof address !== 'object' || Array.isArray(address) ||
        !Number.isSafeInteger(fee) || fee <= 0 ||
        typeof address.buildingId !== 'string' || typeof address.floor !== 'string' ||
        typeof address.room !== 'string') {
      throw new ApiError(400, 'CLARIFY_DELIVERY', 'Provide a building, floor, room, pin, and delivery fee.');
    }
    const { rows: active } = await db.query(`SELECT id FROM deliveries WHERE order_id=$1
      AND status IN ('open','assigned','picked_up','no_show_pending','meeting','problem')`, [order.id]);
    if (active.length) throw new ApiError(409, 'DELIVERY_EXISTS', 'This order already has an active delivery.');
    return { payload: { orderId: order.id, address, feePiastres: fee },
      quote: { orderStatus: order.status, totalPiastres: order.total, address, feePiastres: fee },
      summary: `Request delivery for ${order.id} to ${address.buildingId}, ${address.room}; offer EGP ${(fee / 100).toFixed(2)}.` };
  }
  if (intent === 'offer_accept') {
    const deliveryId = identifier(body.deliveryId, 'delivery');
    const offerId = identifier(body.offerId, 'courier offer');
    const method = choice(body.paymentMethod, methods, 'payment method');
    const { rows: [offer] } = await db.query(`SELECT o.id,o.amount,o.courier_id,o.state,
      d.customer_id,d.order_id,d.status AS delivery_status
      FROM delivery_offers o JOIN deliveries d ON d.id=o.delivery_id
      WHERE o.id=$1 AND o.delivery_id=$2`, [offerId, deliveryId]);
    if (!offer || offer.customer_id !== account.id) throw new ApiError(404, 'OFFER_NOT_FOUND', 'Courier offer not found.');
    if (offer.state !== 'pending' || offer.delivery_status !== 'open') {
      throw new ApiError(409, 'OFFER_UNAVAILABLE', 'This offer is no longer available.');
    }
    return { payload: { deliveryId, offerId, paymentMethod: method },
      quote: { amountPiastres: offer.amount, courierId: offer.courier_id,
        state: offer.state, deliveryStatus: offer.delivery_status },
      summary: `Accept courier offer and pay EGP ${(offer.amount / 100).toFixed(2)} by ${method}.` };
  }
  throw new ApiError(400, 'UNSUPPORTED_INTENT', 'That action is not supported. Use the normal screen or ask support.');
}

function command(proposal) {
  const p = proposal.payload;
  const key = `assistant:${proposal.id}`;
  switch (proposal.intent) {
    case 'place_order': return { method: 'POST', path: '/orders',
      body: { outletId: p.outletId, lines: p.lines, paymentMethod: p.paymentMethod, idempotencyKey: key } };
    case 'cancel_order': return { method: 'POST', path: `/orders/${encodeURIComponent(p.orderId)}/cancel`,
      body: { refundDestination: p.refundDestination } };
    case 'edit_order': return { method: 'POST', path: `/orders/${encodeURIComponent(p.orderId)}/edit`,
      body: { lines: p.lines, paymentMethod: p.paymentMethod,
        refundDestination: p.refundDestination, idempotencyKey: key } };
    case 'delivery_request': return { method: 'POST', path: `/orders/${encodeURIComponent(p.orderId)}/delivery`,
      body: { ...p.address, feePiastres: p.feePiastres } };
    case 'offer_accept': return { method: 'POST',
      path: `/deliveries/${encodeURIComponent(p.deliveryId)}/offers/${encodeURIComponent(p.offerId)}/accept`,
      body: { paymentMethod: p.paymentMethod, idempotencyKey: key } };
    default: return null;
  }
}

export function assistantRouter(db, { clock, readWorkspace }) {
  const router = Router();
  router.post('/assistant/interpret', async (req, res) => {
    requireRole(req.account, 'customer');
    const transcript = requiredText(req.body?.text, 'assistant message', 1000);
    const confidence = req.body?.confidence;
    if (confidence !== undefined && (typeof confidence !== 'number' || confidence < 0 || confidence > 1)) {
      throw new ApiError(400, 'INVALID_CONFIDENCE', 'Choose a valid transcript confidence.');
    }
    if (confidence !== undefined && confidence < 0.65) {
      return res.json({ kind: 'clarify', text: 'I may have misheard. Please repeat or type your request.' });
    }
    const pendingText = req.body?.pendingText;
    if (pendingText !== undefined && (typeof pendingText !== 'string' || pendingText.length > 1000)) {
      throw new ApiError(400, 'INVALID_INPUT', 'Clarification context is too long.');
    }
    const state = await readWorkspace(db, req.account);
    const answer = interpret(transcript, { state, user: req.account, pendingText });
    res.json(answer);
  });
  router.post('/assistant/proposals', async (req, res) => {
    requireRole(req.account, 'customer');
    const intent = requiredText(req.body?.intent, 'assistant intent', 40);
    if (['status','cart_build'].includes(intent)) {
      return res.json({ kind: 'information', ...(await describe(db, req.account, intent, req.body?.parameters)) });
    }
    const proposal = await transaction(db, async (client) => {
      const details = await describe(client, req.account, intent, req.body?.parameters);
      const id = randomUUID();
      const expiresAt = new Date(clock.now().getTime() + minutes);
      await client.query(`INSERT INTO assistant_proposals(id,user_id,intent,payload,quote,expires_at)
        VALUES($1,$2,$3,$4,$5,$6)`, [id, req.account.id, intent,
        JSON.stringify(details.payload), JSON.stringify(details.quote), expiresAt]);
      return { id, intent, summary: details.summary, quote: details.quote, expiresAt: expiresAt.getTime() };
    });
    res.status(201).json({ proposal });
  });
  router.get('/assistant/proposals/:id', async (req, res) => {
    requireRole(req.account, 'customer');
    const { rows: [proposal] } = await db.query(
      'SELECT id,intent,quote,state,expires_at FROM assistant_proposals WHERE id=$1 AND user_id=$2',
      [req.params.id, req.account.id]);
    if (!proposal) throw new ApiError(404, 'PROPOSAL_NOT_FOUND', 'Proposal not found.');
    res.json({ proposal: { ...proposal, expiresAt: proposal.expires_at.getTime() } });
  });
  router.post('/assistant/proposals/:id/confirm', async (req, res) => {
    requireRole(req.account, 'customer');
    const proposal = await transaction(db, async (client) => {
      const { rows: [current] } = await client.query(
        'SELECT * FROM assistant_proposals WHERE id=$1 AND user_id=$2 FOR UPDATE',
        [req.params.id, req.account.id]);
      if (!current) throw new ApiError(404, 'PROPOSAL_NOT_FOUND', 'Proposal not found.');
      if (current.state === 'discarded') throw new ApiError(409, 'PROPOSAL_DISCARDED', 'This proposal was discarded.');
      if (current.state === 'confirmed') return current;
      if (current.expires_at <= clock.now()) throw new ApiError(409, 'PROPOSAL_EXPIRED', 'Ask for a new proposal.');
      const latest = await describe(client, req.account, current.intent, current.payload);
      if (!isDeepStrictEqual(latest.quote, current.quote)) {
        throw new ApiError(409, 'STALE_PROPOSAL', 'The terms changed. Review a new proposal before confirming.');
      }
      const { rows: [confirmed] } = await client.query(
        "UPDATE assistant_proposals SET state='confirmed',decided_at=$2 WHERE id=$1 RETURNING *",
        [current.id, clock.now()]);
      return confirmed;
    });
    res.json({ proposalId: proposal.id, command: command(proposal) });
  });
  router.post('/assistant/proposals/:id/discard', async (req, res) => {
    requireRole(req.account, 'customer');
    const { rows: [proposal] } = await db.query(`UPDATE assistant_proposals SET state='discarded',decided_at=$3
      WHERE id=$1 AND user_id=$2 AND state='pending' RETURNING id`,
      [req.params.id, req.account.id, clock.now()]);
    if (!proposal) throw new ApiError(409, 'PROPOSAL_UNAVAILABLE', 'This proposal is no longer pending.');
    res.json({ discarded: true });
  });
  return router;
}
