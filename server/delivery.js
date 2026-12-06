/**
 * S07 delivery requests, bidding and assignment · S08 tracking, cancellation and problems · S09 QR handoffs and no-shows.
 * Money is integer piastres. Lock order: outlet → order → delivery → account.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { hasRole, requireOutlet, requireRole } from './accounts.js';
import { BUILDINGS, getBuilding, insideArea, MAX_FEE, MIN_FEE, suggestion } from './campus-geo.js';
import { requestNotification } from './notify.js';
import { cancelOrderFood, editRule, lockOrderForChange } from './order-edits.js';
import { purposeHandlers, refundCheckout, refundOrder, settleCheckout } from './payments.js';
import { ApiError, digest, requiredText, transaction } from './platform.js';
import { courierCounts, lockAccount, payCourier } from './wallet.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const TIMES = {
  requestOpen: 3 * HOUR, pickupCode: 3 * HOUR, deliveryWindow: 2 * HOUR, arrivalWait: 10 * MINUTE,
  customerReply: 5 * MINUTE, meeting: 5 * MINUTE, blockWindow: 7 * 24 * HOUR, block: 24 * HOUR,
  locationRetention: 30 * 24 * HOUR, disputeFlagWindow: 30 * 24 * HOUR,
};
export const BLOCK_AFTER_CANCELLATIONS = 3;
export const FLAG_AFTER_DISPUTES = 3;
const ACTIVE = ['open', 'assigned', 'picked_up', 'no_show_pending', 'meeting', 'problem'];
const COURIER_ACTIVE = ['assigned', 'picked_up', 'no_show_pending', 'meeting'];
const PICKED = ['picked_up', 'no_show_pending', 'meeting'];
const plus = (date, ms) => new Date(date.getTime() + ms);

/* ---------- input ---------- */

function feeInput(value, field = 'feePiastres') {
  if (!Number.isSafeInteger(value) || value < MIN_FEE || value > MAX_FEE) {
    throw new ApiError(400, 'INVALID_FEE', `The ${field === 'feePiastres' ? 'fee' : 'offer'} must be between ${MIN_FEE / 100} and ${MAX_FEE / 100} EGP, in whole piastres.`);
  }
  return value;
}

function pointInput(body) {
  const lat = body?.lat;
  const lng = body?.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new ApiError(400, 'INVALID_LOCATION', 'Send a valid latitude and longitude.');
  }
  return { lat, lng };
}

const reasonInput = (value) => requiredText(value, 'reason', 300);

function methodInput(value, services) {
  if (!['card', 'apple_pay', 'wallet'].includes(value)) throw new ApiError(400, 'INVALID_PAYMENT_METHOD', 'Choose a payment method.');
  if (value === 'apple_pay' && services.provider.open) throw new ApiError(400, 'INVALID_PAYMENT_METHOD', 'Apple Pay is unavailable in Stripe Sandbox.');
  return value;
}

/* ---------- loading and time rules ---------- */

/** Lock the order, then the delivery. */
async function lockDelivery(client, id, { outlet = false } = {}) {
  const { rows: [found] } = await client.query('SELECT order_id FROM deliveries WHERE id=$1', [id]);
  if (!found) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
  const order = outlet
    ? await lockOrderForChange(client, found.order_id)
    : (await client.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [found.order_id])).rows[0];
  const { rows: [delivery] } = await client.query('SELECT * FROM deliveries WHERE id=$1 FOR NO KEY UPDATE', [id]);
  return { order, delivery };
}

async function reload(client, id) {
  const { rows: [delivery] } = await client.query('SELECT * FROM deliveries WHERE id=$1', [id]);
  return delivery;
}

async function feeCheckout(client, delivery) {
  if (!delivery.fee_checkout_id) return null;
  const { rows: [checkout] } = await client.query('SELECT * FROM checkouts WHERE id=$1', [delivery.fee_checkout_id]);
  return checkout;
}

async function closeOffers(client, deliveryId, now) {
  await client.query("UPDATE delivery_offers SET state='closed', updated_at=$2 WHERE delivery_id=$1 AND state='pending'", [deliveryId, now]);
}

async function voidCodes(client, deliveryId) {
  await client.query('DELETE FROM handoff_codes WHERE delivery_id=$1', [deliveryId]);
}

/** Freeze held money until an admin decides (S08 decision 3). */
async function freeze(client, delivery, reason, now) {
  await client.query(
    "UPDATE deliveries SET status='problem', fee_state='frozen', problem_reason=$2, meeting_until=NULL WHERE id=$1",
    [delivery.id, reason],
  );
  await voidCodes(client, delivery.id);
  for (const recipientId of [delivery.customer_id, delivery.courier_id]) {
    await requestNotification(client, { recipientId, kind: 'delivery_problem', message: `A problem was reported: ${reason}`, orderId: delivery.order_id, deliveryId: delivery.id, at: now });
  }
}

/** No-show confirmed: courier paid, no refund, food left at the building's front desk. */
async function confirmNoShow(client, delivery, now) {
  await client.query("UPDATE deliveries SET status='no_show', fee_state='released', closed_at=$2 WHERE id=$1", [delivery.id, now]);
  await voidCodes(client, delivery.id);
  await payCourier(client, { courierId: delivery.courier_id, fee: delivery.fee, kind: 'no_show_pay', orderId: delivery.order_id, deliveryId: delivery.id, at: now });
  const building = getBuilding(delivery.building_id)?.name ?? 'the building';
  await requestNotification(client, { recipientId: delivery.customer_id, kind: 'no_show_confirmed', message: `Your courier waited and left your food at the ${building} front desk.`, orderId: delivery.order_id, deliveryId: delivery.id, at: now });
}

/** Apply every time rule that is due for one locked delivery. */
async function refresh(client, order, delivery, now) {
  const d = delivery;
  if (d.status === 'open' && now >= plus(d.created_at, TIMES.requestOpen)) {
    await client.query("UPDATE deliveries SET status='expired', closed_at=$2 WHERE id=$1", [d.id, now]);
    await closeOffers(client, d.id, now);
    await requestNotification(client, { recipientId: d.customer_id, kind: 'delivery_expired', message: 'No courier took your delivery within 3 hours. Post it again or pick the food up yourself.', orderId: d.order_id, deliveryId: d.id, at: now });
  } else if (d.status === 'assigned' && order.status === 'ready' && order.ready_at && now >= plus(order.ready_at, TIMES.pickupCode)) {
    await freeze(client, d, 'The courier did not pick up the food within 3 hours of it being ready.', now);
  } else if (d.status === 'picked_up' && now >= plus(d.picked_up_at, TIMES.deliveryWindow)) {
    await freeze(client, d, 'Not delivered within 2 hours of pickup.', now);
  } else if (d.status === 'no_show_pending' && now >= plus(d.no_show_at, TIMES.customerReply)) {
    await confirmNoShow(client, d, now);
  } else if (d.status === 'meeting' && now >= d.meeting_until) {
    await client.query('INSERT INTO no_show_disputes(delivery_id,courier_id,customer_id,created_at) VALUES ($1,$2,$3,$4)',
      [d.id, d.courier_id, d.customer_id, now]);
    await freeze(client, d, 'Customer and courier were both at the destination but no handoff happened.', now);
  } else {
    return d;
  }
  return reload(client, d.id);
}

/** Food not collected within 3 hours of Ready (S09 decision 2): not collected, no refund. */
async function refreshOrder(client, order, now) {
  if (order.status !== 'ready' || !order.ready_at || now < plus(order.ready_at, TIMES.pickupCode)) return order;
  const { rows: [courier] } = await client.query(
    'SELECT 1 FROM deliveries WHERE order_id=$1 AND status = ANY($2::text[])', [order.id, COURIER_ACTIVE],
  );
  if (courier) return order;
  await client.query("UPDATE orders SET status='not_collected' WHERE id=$1", [order.id]);
  await client.query('DELETE FROM handoff_codes WHERE order_id=$1', [order.id]);
  const { rows: open } = await client.query("SELECT id FROM deliveries WHERE order_id=$1 AND status='open'", [order.id]);
  for (const { id } of open) {
    await client.query("UPDATE deliveries SET status='closed', closed_at=$2 WHERE id=$1", [id, now]);
    await closeOffers(client, id, now);
  }
  await requestNotification(client, { recipientId: order.customer_id, kind: 'order_not_collected', message: 'Your order was not collected within 3 hours of being ready.', orderId: order.id, at: now });
  return { ...order, status: 'not_collected' };
}

async function courierBusy(client, courierId) {
  const { rows: [row] } = await client.query('SELECT 1 FROM deliveries WHERE courier_id=$1 AND status = ANY($2::text[])', [courierId, COURIER_ACTIVE]);
  return Boolean(row);
}

async function courierBlocked(client, courierId, now) {
  const { rows: [row] } = await client.query('SELECT blocked_until FROM courier_blocks WHERE courier_id=$1 AND blocked_until>$2 ORDER BY blocked_until DESC LIMIT 1', [courierId, now]);
  return row?.blocked_until ?? null;
}

async function recordCancellation(client, { delivery, actorId, actorRole, scope = 'delivery', stage, reason, now }) {
  await client.query(
    'INSERT INTO delivery_cancellations(delivery_id,actor_id,actor_role,scope,stage,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [delivery.id, actorId, actorRole, scope, stage, reason, now],
  );
}

/* ---------- views ---------- */

export function formatDelivery(d) {
  return {
    id: d.id, orderId: d.order_id, customerId: d.customer_id, outletId: d.outlet_id, status: d.status,
    address: {
      buildingId: d.building_id, buildingName: getBuilding(d.building_id)?.name ?? d.building_id,
      floor: d.floor, room: d.room, notes: d.notes, pin: { x: Number(d.pin_x), y: Number(d.pin_y) },
    },
    walkMinutes: d.walk_minutes, suggestedFeePiastres: d.suggested_fee, feePiastres: d.fee, feeState: d.fee_state,
    courierId: d.courier_id, createdAt: d.created_at.getTime(),
    expiresAt: d.status === 'open' ? plus(d.created_at, TIMES.requestOpen).getTime() : null,
    assignedAt: d.assigned_at?.getTime() ?? null, pickedUpAt: d.picked_up_at?.getTime() ?? null,
    arrivedAt: d.arrived_at?.getTime() ?? null, noShowAt: d.no_show_at?.getTime() ?? null,
    meetingUntil: d.meeting_until?.getTime() ?? null, deliveredAt: d.delivered_at?.getTime() ?? null,
    closedAt: d.closed_at?.getTime() ?? null, problemReason: d.problem_reason, resolution: d.resolution,
  };
}

function formatOffer(o, extra = {}) {
  return { id: o.id, deliveryId: o.delivery_id, courierId: o.courier_id, amountPiastres: o.amount, kind: o.kind, state: o.state, createdAt: o.created_at.getTime(), ...extra };
}

/** Tracking view. Phone numbers only for that customer and courier, only while the delivery is active. */
async function trackingView(client, delivery, viewer) {
  const view = formatDelivery(delivery);
  if (COURIER_ACTIVE.includes(delivery.status)) {
    const other = viewer.id === delivery.customer_id ? delivery.courier_id : delivery.customer_id;
    const { rows: [person] } = await client.query('SELECT name, phone FROM accounts WHERE id=$1', [other]);
    view.contact = { name: person.name, phone: person.phone };
  } else {
    view.contact = null;
  }
  return view;
}

function requireParty(account, delivery) {
  if (!account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
  const customer = delivery.customer_id === account.id && hasRole(account, 'customer');
  const courier = delivery.courier_id === account.id && hasRole(account, 'courier');
  if (!customer && !courier) throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this delivery.');
  return customer ? 'customer' : 'courier';
}

function requireCustomer(account, delivery) {
  requireRole(account, 'customer');
  if (delivery.customer_id !== account.id) throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this delivery.');
}

function requireCourier(account, delivery) {
  requireRole(account, 'courier');
  if (delivery.courier_id !== account.id) throw new ApiError(403, 'FORBIDDEN', 'This delivery is not assigned to you.');
}

/* ---------- S09 codes ---------- */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const normalizeShort = (value) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
const qrHash = (value) => digest(`qr:${value.toLowerCase()}`);
const shortHash = (value) => digest(`short:${normalizeShort(value)}`);

/** Issue a fresh random code for one handoff (replacing any earlier one). Only hashes are stored. */
async function issueCode(client, { orderId, deliveryId = null, stage, holderId, now }) {
  await client.query('DELETE FROM handoff_codes WHERE order_id=$1 AND stage=$2', [orderId, stage]);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const qr = randomBytes(32).toString('hex');
    let short = '';
    for (let i = 0; i < 6; i += 1) short += ALPHABET[randomInt(ALPHABET.length)];
    const shortCode = `${short.slice(0, 3)}-${short.slice(3)}`;
    const { rowCount } = await client.query(
      `INSERT INTO handoff_codes(id,order_id,delivery_id,stage,holder_id,code_hash,short_hash,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [randomUUID(), orderId, deliveryId, stage, holderId, qrHash(qr), shortHash(shortCode), now],
    );
    if (rowCount) return { code: qr, shortCode, stage };
  }
  throw new ApiError(503, 'CODE_UNAVAILABLE', 'Try again.');
}

async function findCode(client, raw) {
  if (typeof raw !== 'string' || raw.length > 100) return null;
  const value = raw.trim();
  if (/^[a-f0-9]{64}$/i.test(value)) {
    const { rows: [code] } = await client.query('SELECT * FROM handoff_codes WHERE code_hash=$1', [qrHash(value)]);
    return code ? { ...code, method: 'qr' } : null;
  }
  if (normalizeShort(value).length === 6) {
    const { rows: [code] } = await client.query('SELECT * FROM handoff_codes WHERE short_hash=$1', [shortHash(value)]);
    return code ? { ...code, method: 'typed' } : null;
  }
  return null;
}

/** Use a code exactly once and keep a record of the handoff. */
async function consumeCode(client, code, scannerId, now) {
  const { rowCount } = await client.query('DELETE FROM handoff_codes WHERE id=$1', [code.id]);
  if (!rowCount) throw new ApiError(409, 'CODE_USED', 'This code has already been used.');
  await client.query(
    'INSERT INTO handoff_records(order_id,delivery_id,stage,holder_id,scanner_id,method,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [code.order_id, code.delivery_id, code.stage, code.holder_id, scannerId, code.method, now],
  );
}

const CODE_ERRORS = new Set(['INVALID_CODE', 'WRONG_STAGE', 'WRONG_ORDER', 'WRONG_OUTLET', 'CODE_USED', 'CODE_EXPIRED', 'WRONG_PERSON', 'NOT_READY', 'NOT_PICKED_UP']);

/* ---------- payment of the delivery fee (S07 decision 1) ---------- */

purposeHandlers.delivery_fee = async (client, checkout, outcome, { clock }) => {
  const now = clock.now();
  const { rows: [offer] } = await client.query('SELECT * FROM delivery_offers WHERE id=$1', [checkout.target_id]);
  const locked = await lockDelivery(client, offer.delivery_id);
  const delivery = await refresh(client, locked.order, locked.delivery, now);
  const ours = delivery.fee_checkout_id === checkout.id;
  if (outcome === 'failed') {
    if (ours && delivery.status === 'open') await client.query('UPDATE deliveries SET fee_checkout_id=NULL WHERE id=$1', [delivery.id]);
    return;
  }
  const reject = async (reason) => {
    await refundCheckout(client, { checkout, amount: checkout.total, key: `fee-unused:${checkout.id}`, orderId: delivery.order_id, note: reason, at: now });
    if (ours && delivery.status === 'open') await client.query('UPDATE deliveries SET fee_checkout_id=NULL WHERE id=$1', [delivery.id]);
    await requestNotification(client, { recipientId: delivery.customer_id, kind: 'delivery_fee_refunded', message: `${reason} Your delivery fee was refunded.`, orderId: delivery.order_id, deliveryId: delivery.id, at: now });
  };
  if (!ours || delivery.status !== 'open') return reject('The delivery is no longer open.');
  const { rows: [current] } = await client.query('SELECT * FROM delivery_offers WHERE id=$1 FOR NO KEY UPDATE', [offer.id]);
  if (current.state !== 'pending') return reject('That offer is no longer available.');
  await lockAccount(client, offer.courier_id);
  if (await courierBusy(client, offer.courier_id) || await courierBlocked(client, offer.courier_id, now)) {
    await client.query("UPDATE delivery_offers SET state='closed', updated_at=$2 WHERE id=$1", [offer.id, now]);
    return reject('This courier is no longer available.');
  }
  await client.query(
    `UPDATE deliveries SET status='assigned', courier_id=$2, offer_id=$3, fee=$4, fee_state='held', assigned_at=$5 WHERE id=$1`,
    [delivery.id, offer.courier_id, offer.id, offer.amount, now],
  );
  await client.query("UPDATE delivery_offers SET state='accepted', updated_at=$2 WHERE id=$1", [offer.id, now]);
  await closeOffers(client, delivery.id, now);
  await requestNotification(client, { recipientId: offer.courier_id, kind: 'delivery_assigned', message: 'You are assigned to a delivery.', orderId: delivery.order_id, deliveryId: delivery.id, eventKey: `assigned:${delivery.id}`, at: now });
  await requestNotification(client, { recipientId: delivery.customer_id, kind: 'courier_assigned', message: 'A courier is assigned to your delivery.', orderId: delivery.order_id, deliveryId: delivery.id, eventKey: `assigned:${delivery.id}`, at: now });
};

async function refundFee(client, delivery, now, reason) {
  const checkout = await feeCheckout(client, delivery);
  if (checkout?.state === 'paid') {
    await refundCheckout(client, { checkout, amount: delivery.fee, key: `fee-refund:${delivery.id}`, orderId: delivery.order_id, note: reason, at: now });
  }
  await client.query("UPDATE deliveries SET fee_state='refunded' WHERE id=$1", [delivery.id]);
}

/* ---------- maintenance ---------- */

/** Apply due time rules everywhere and delete old location data. Run every 30 seconds by the server. */
export async function runDeliveryMaintenance(db, { clock }) {
  const now = clock.now();
  const { rows } = await db.query(
    `SELECT id FROM deliveries WHERE (status='open' AND created_at<=$1) OR (status='picked_up' AND picked_up_at<=$2)
     OR (status='no_show_pending' AND no_show_at<=$3) OR (status='meeting' AND meeting_until<=$4) OR status='assigned'`,
    [new Date(now - TIMES.requestOpen), new Date(now - TIMES.deliveryWindow), new Date(now - TIMES.customerReply), now],
  );
  for (const { id } of rows) {
    await transaction(db, async (client) => {
      const { order, delivery } = await lockDelivery(client, id);
      await refresh(client, order, delivery, now);
    });
  }
  const { rows: orders } = await db.query("SELECT id FROM orders WHERE status='ready' AND ready_at<=$1", [new Date(now - TIMES.pickupCode)]);
  for (const { id } of orders) {
    await transaction(db, async (client) => {
      const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [id]);
      await refreshOrder(client, order, now);
    });
  }
  await db.query(
    `DELETE FROM delivery_locations l WHERE recorded_at<$1
     AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id=l.delivery_id AND d.status='problem')`,
    [new Date(now - TIMES.locationRetention)],
  );
  await db.query('DELETE FROM handoff_failures WHERE created_at<$1', [new Date(now - 24 * HOUR)]);
}

/* ---------- routes ---------- */

export function deliveryRouter(db, services) {
  const { clock } = services;
  const limit = services.handoffLimit ?? { max: 10, windowMs: 10 * MINUTE };
  const router = Router();
  const tx = (run) => transaction(db, run);

  /** Refresh and return a locked delivery. */
  const load = async (client, id, options) => {
    const now = clock.now();
    const { order, delivery } = await lockDelivery(client, id, options);
    return { order, delivery: await refresh(client, order, delivery, now), now };
  };

  /* S07: request a delivery */
  router.post('/orders/:id/delivery', async (req, res) => {
    requireRole(req.account, 'customer');
    const body = req.body ?? {};
    const delivery = await tx(async (client) => {
      const now = clock.now();
      const { rows: [locked] } = await client.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [req.params.id]);
      if (!locked) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      if (locked.customer_id !== req.account.id) throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this order.');
      const order = await refreshOrder(client, locked, now);
      if (!['queued', 'preparing', 'ready'].includes(order.status)) throw new ApiError(409, 'ORDER_NOT_DELIVERABLE', 'This order can no longer be delivered.');
      const { rows: active } = await client.query('SELECT id FROM deliveries WHERE order_id=$1 AND status = ANY($2::text[]) FOR NO KEY UPDATE', [order.id, ACTIVE]);
      for (const { id } of active) {
        const current = await refresh(client, order, await reload(client, id), now);
        if (ACTIVE.includes(current.status)) throw new ApiError(409, 'DELIVERY_EXISTS', 'This order already has a delivery request.');
      }
      const building = getBuilding(body.buildingId);
      if (!building) throw new ApiError(400, 'INVALID_ADDRESS', 'Choose a campus building.');
      const floor = requiredText(body.floor, 'floor', 20);
      const room = requiredText(body.room, 'room', 40);
      if (body.notes !== undefined && (typeof body.notes !== 'string' || body.notes.length > 300)) {
        throw new ApiError(400, 'INVALID_ADDRESS', 'Notes must be under 300 characters.');
      }
      let pin = { x: building.x, y: building.y };
      if (body.pin !== undefined) {
        const { x, y } = body.pin ?? {};
        if (![x, y].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100)) {
          throw new ApiError(400, 'INVALID_ADDRESS', 'The map pin must be on the campus map.');
        }
        pin = { x, y };
      }
      const fee = feeInput(body.feePiastres);
      const { rows: [outlet] } = await client.query('SELECT details FROM outlets WHERE id=$1', [order.outlet_id]);
      const { minutes, suggestedFee } = suggestion(outlet.details.buildingId, pin);
      const { rows: [created] } = await client.query(
        `INSERT INTO deliveries(id,order_id,customer_id,outlet_id,status,building_id,floor,room,notes,pin_x,pin_y,walk_minutes,suggested_fee,fee,created_at)
         VALUES ($1,$2,$3,$4,'open',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
        [randomUUID(), order.id, req.account.id, order.outlet_id, building.id, floor, room, (body.notes ?? '').trim(), pin.x, pin.y, minutes, Math.min(Math.max(suggestedFee, MIN_FEE), MAX_FEE), fee, now],
      );
      return created;
    });
    res.status(201).json({ delivery: formatDelivery(delivery) });
  });

  router.get('/campus/buildings', (_req, res) => res.json({ buildings: BUILDINGS }));

  router.get('/orders/:id/delivery', async (req, res) => {
    requireRole(req.account, 'customer');
    const view = await tx(async (client) => {
      const { rows: [order] } = await client.query('SELECT * FROM orders WHERE id=$1', [req.params.id]);
      if (!order) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      if (order.customer_id !== req.account.id) throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this order.');
      const { rows: [latest] } = await client.query('SELECT id FROM deliveries WHERE order_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1', [order.id]);
      if (!latest) return null;
      const { delivery } = await load(client, latest.id);
      const { rows: offers } = await client.query(
        `SELECT o.*, a.name AS courier_name FROM delivery_offers o JOIN accounts a ON a.id=o.courier_id
         WHERE o.delivery_id=$1 AND o.state='pending' ORDER BY o.amount, o.created_at`, [delivery.id],
      );
      const withCounts = [];
      for (const offer of offers) {
        withCounts.push(formatOffer(offer, { courierName: offer.courier_name, courier: await courierCounts(client, offer.courier_id) }));
      }
      return { delivery: await trackingView(client, delivery, req.account), offers: withCounts };
    });
    if (!view) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'This order has no delivery request.');
    res.json(view);
  });

  router.patch('/deliveries/:id/fee', async (req, res) => {
    const delivery = await tx(async (client) => {
      const { delivery: d } = await load(client, req.params.id);
      requireCustomer(req.account, d);
      if (d.status !== 'open') throw new ApiError(409, 'FEE_LOCKED', 'The fee can only change before a courier is assigned.');
      const pending = await feeCheckout(client, d);
      if (pending?.state === 'pending') throw new ApiError(409, 'PAYMENT_PENDING', 'Finish the delivery fee payment first.');
      const fee = feeInput(req.body?.feePiastres);
      if (fee <= d.fee) throw new ApiError(400, 'FEE_NOT_HIGHER', 'Enter more than the current fee.');
      await client.query('UPDATE deliveries SET fee=$2 WHERE id=$1', [d.id, fee]);
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  /* S07: couriers */
  router.get('/courier/jobs', async (req, res) => {
    requireRole(req.account, 'courier');
    const now = clock.now();
    const { rows: stale } = await db.query("SELECT id FROM deliveries WHERE status='open' AND created_at<=$1", [new Date(now - TIMES.requestOpen)]);
    for (const { id } of stale) await tx((client) => load(client, id));
    const { rows } = await db.query(
      `SELECT d.*, o.amount AS my_offer FROM deliveries d
       LEFT JOIN delivery_offers o ON o.delivery_id=d.id AND o.courier_id=$1 AND o.state='pending'
       WHERE d.status='open' AND d.customer_id<>$1 ORDER BY d.created_at`, [req.account.id],
    );
    res.json({ jobs: rows.map((row) => ({ ...formatDelivery(row), myOfferPiastres: row.my_offer ?? null })) });
  });

  const makeOffer = (kind) => async (req, res) => {
    requireRole(req.account, 'courier');
    const offer = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      if (d.status !== 'open') throw new ApiError(409, 'JOB_UNAVAILABLE', 'This delivery is no longer open.');
      if (d.customer_id === req.account.id) throw new ApiError(409, 'OWN_ORDER', 'You cannot deliver your own order.');
      if (await courierBlocked(client, req.account.id, now)) throw new ApiError(403, 'COURIER_BLOCKED', 'You are blocked from new jobs for 24 hours after 3 cancellations in a week.');
      if (await courierBusy(client, req.account.id)) throw new ApiError(409, 'COURIER_BUSY', 'Finish your active delivery first.');
      let amount = d.fee;
      if (kind === 'counter') {
        amount = feeInput(req.body?.amountPiastres, 'amountPiastres');
        if (amount === d.fee) throw new ApiError(400, 'SAME_AS_FEE', 'A counteroffer must differ from the offered fee. Accept the fee instead.');
      }
      const { rows: [existing] } = await client.query(
        "SELECT * FROM delivery_offers WHERE delivery_id=$1 AND courier_id=$2 AND state='pending' FOR NO KEY UPDATE", [d.id, req.account.id],
      );
      let saved;
      if (existing && existing.amount === amount && existing.kind === kind) return existing;
      if (existing) {
        ({ rows: [saved] } = await client.query('UPDATE delivery_offers SET amount=$2, kind=$3, updated_at=$4 WHERE id=$1 RETURNING *', [existing.id, amount, kind, now]));
      } else {
        ({ rows: [saved] } = await client.query(
          "INSERT INTO delivery_offers(id,delivery_id,courier_id,amount,kind,state,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'pending',$6,$6) RETURNING *",
          [randomUUID(), d.id, req.account.id, amount, kind, now]));
      }
      await requestNotification(client, { recipientId: d.customer_id, kind: 'delivery_offer', message: 'A courier responded to your delivery request.', orderId: d.order_id, deliveryId: d.id, eventKey: `offer:${saved.id}:${saved.updated_at.getTime()}`, at: now });
      return saved;
    });
    res.status(201).json({ offer: formatOffer(offer) });
  };
  router.post('/deliveries/:id/accept', makeOffer('accept'));
  router.post('/deliveries/:id/counteroffers', makeOffer('counter'));

  router.post('/deliveries/:id/offers/:offerId/decline', async (req, res) => {
    const offer = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCustomer(req.account, d);
      const { rows: [o] } = await client.query('SELECT * FROM delivery_offers WHERE id=$1 AND delivery_id=$2 FOR NO KEY UPDATE', [req.params.offerId, d.id]);
      if (!o || o.state !== 'pending') throw new ApiError(409, 'OFFER_UNAVAILABLE', 'That offer is no longer available.');
      const { rows: [saved] } = await client.query("UPDATE delivery_offers SET state='declined', updated_at=$2 WHERE id=$1 RETURNING *", [o.id, now]);
      await requestNotification(client, { recipientId: o.courier_id, kind: 'offer_declined', message: 'Your delivery offer was declined.', deliveryId: d.id, orderId: d.order_id, at: now });
      return saved;
    });
    res.json({ offer: formatOffer(offer) });
  });

  /* S07: customer accepts an offer → pays the fee → courier assigned */
  router.post('/deliveries/:id/offers/:offerId/accept', async (req, res) => {
    requireRole(req.account, 'customer');
    const key = requiredText(req.body?.idempotencyKey, 'idempotency key', 128);
    const result = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCustomer(req.account, d);
      const { rows: [replay] } = await client.query('SELECT * FROM checkouts WHERE account_id=$1 AND idempotency_key=$2', [req.account.id, `fee:${key}`]);
      if (replay) {
        if (replay.target_id !== req.params.offerId) throw new ApiError(409, 'CHECKOUT_CONFLICT', 'This key was used for another offer.');
        return { checkout: replay };
      }
      const method = methodInput(req.body?.paymentMethod, services);
      if (d.status !== 'open') throw new ApiError(409, 'DELIVERY_NOT_OPEN', 'This delivery already has a courier or is closed.');
      const { rows: [offer] } = await client.query('SELECT * FROM delivery_offers WHERE id=$1 AND delivery_id=$2 FOR NO KEY UPDATE', [req.params.offerId, d.id]);
      if (!offer || offer.state !== 'pending') throw new ApiError(409, 'OFFER_UNAVAILABLE', 'That offer is no longer available.');
      const pending = await feeCheckout(client, d);
      if (pending?.state === 'pending') throw new ApiError(409, 'PAYMENT_PENDING', 'Another delivery fee payment is in progress.');
      if (await courierBusy(client, offer.courier_id) || await courierBlocked(client, offer.courier_id, now)) {
        throw new ApiError(409, 'COURIER_BUSY', 'This courier is no longer available. Choose another offer.');
      }
      const { rows: [checkout] } = await client.query(
        `INSERT INTO checkouts(id,account_id,outlet_id,idempotency_key,input_hash,method,total,lines,state,provider,purpose,target_order_id,target_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'[]','pending',$8,'delivery_fee',$9,$10) RETURNING *`,
        [randomUUID(), req.account.id, d.outlet_id, `fee:${key}`, digest(`${offer.id}:${method}`), method, offer.amount, services.provider.name, d.order_id, offer.id],
      );
      await client.query('UPDATE deliveries SET fee_checkout_id=$2 WHERE id=$1', [d.id, checkout.id]);
      return { checkout };
    });
    let { checkout } = result;
    if (checkout.state === 'pending') {
      try {
        checkout = await settleCheckout(db, services, checkout);
      } catch (error) {
        if (!error.type?.startsWith('Stripe')) throw error;
      }
    }
    const delivery = await reload(db, req.params.id);
    const payment = { id: checkout.id, state: checkout.state, amountPiastres: checkout.total };
    if (checkout.checkoutUrl) payment.checkoutUrl = checkout.checkoutUrl;
    if (checkout.state === 'pending') return res.status(202).json({ delivery: formatDelivery(delivery), payment });
    if (checkout.state === 'failed') return res.status(402).json({ delivery: formatDelivery(delivery), payment, error: { code: 'PAYMENT_DECLINED', message: 'Payment was declined. No courier was assigned.' } });
    if (delivery.offer_id === checkout.target_id && delivery.fee_checkout_id === checkout.id) return res.json({ delivery: formatDelivery(delivery), payment });
    return res.status(409).json({ delivery: formatDelivery(delivery), payment, error: { code: 'COURIER_BUSY', message: 'This courier is no longer available. Your fee was refunded.' } });
  });

  /* S08: tracking */
  router.get('/deliveries/:id', async (req, res) => {
    const view = await tx(async (client) => {
      const { delivery } = await load(client, req.params.id);
      requireParty(req.account, delivery);
      return trackingView(client, delivery, req.account);
    });
    res.json({ delivery: view });
  });

  router.post('/deliveries/:id/location', async (req, res) => {
    const point = pointInput(req.body);
    const result = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCourier(req.account, d);
      if (!COURIER_ACTIVE.includes(d.status)) throw new ApiError(409, 'TRACKING_ENDED', 'This delivery is not active.');
      const inside = insideArea(d, point);
      await client.query(
        "INSERT INTO delivery_locations(delivery_id,account_id,role,lat,lng,inside_area,recorded_at) VALUES ($1,$2,'courier',$3,$4,$5,$6)",
        [d.id, req.account.id, point.lat, point.lng, inside, now],
      );
      if (d.status === 'picked_up' && d.arrived_at && !inside) {
        await client.query('UPDATE deliveries SET arrived_at=NULL WHERE id=$1', [d.id]);
      }
      return { insideArea: inside };
    });
    res.status(201).json(result);
  });

  router.get('/deliveries/:id/location', async (req, res) => {
    const view = await tx(async (client) => {
      const { delivery: d } = await load(client, req.params.id);
      const role = requireParty(req.account, d);
      if (!COURIER_ACTIVE.includes(d.status)) throw new ApiError(409, 'TRACKING_ENDED', 'This delivery is not active.');
      const wanted = role === 'customer' ? 'courier' : 'customer';
      if (wanted === 'customer' && d.status !== 'meeting') throw new ApiError(403, 'FORBIDDEN', 'The customer location is only shared while meeting.');
      const { rows: [point] } = await client.query(
        'SELECT lat,lng,recorded_at FROM delivery_locations WHERE delivery_id=$1 AND role=$2 ORDER BY recorded_at DESC, id DESC LIMIT 1', [d.id, wanted],
      );
      return point ? { lat: point.lat, lng: point.lng, at: point.recorded_at.getTime() } : null;
    });
    res.json({ location: view });
  });

  /* S08: customer cancels */
  router.post('/deliveries/:id/cancel', async (req, res) => {
    requireRole(req.account, 'customer');
    const body = req.body ?? {};
    const scope = body.scope ?? 'delivery';
    if (!['delivery', 'order'].includes(scope)) throw new ApiError(400, 'INVALID_INPUT', 'Choose delivery or order.');
    const reason = reasonInput(body.reason);
    const destination = body.refundDestination ?? 'original';
    if (!['original', 'wallet'].includes(destination)) throw new ApiError(400, 'INVALID_INPUT', 'Choose card or wallet for the refund.');
    const delivery = await tx(async (client) => {
      const { order, delivery: d, now } = await load(client, req.params.id, { outlet: true });
      requireCustomer(req.account, d);
      if (PICKED.includes(d.status)) throw new ApiError(409, 'ALREADY_PICKED_UP', 'The courier already has your food. Report a problem instead.');
      if (!['open', 'assigned'].includes(d.status)) throw new ApiError(409, 'DELIVERY_NOT_ACTIVE', 'This delivery cannot be cancelled.');
      if (scope === 'order') {
        const rule = await editRule(client, order);
        if (!rule.allowed) throw new ApiError(409, 'EDIT_LOCKED', rule.reason);
      }
      if (d.status === 'assigned') {
        if (body.confirmFee !== true) {
          throw new ApiError(409, 'CONFIRMATION_REQUIRED', `Your courier is on the way. Cancelling still costs the ${(d.fee / 100).toFixed(2)} EGP delivery fee.`);
        }
        await payCourier(client, { courierId: d.courier_id, fee: d.fee, kind: 'cancellation_pay', orderId: d.order_id, deliveryId: d.id, at: now });
        await client.query("UPDATE deliveries SET status='cancelled', fee_state='released', closed_at=$2 WHERE id=$1", [d.id, now]);
        await requestNotification(client, { recipientId: d.courier_id, kind: 'delivery_cancelled', message: 'The customer cancelled. Your share of the fee is in your wallet.', orderId: d.order_id, deliveryId: d.id, at: now });
      } else {
        await client.query("UPDATE deliveries SET status='cancelled', closed_at=$2 WHERE id=$1", [d.id, now]);
      }
      await closeOffers(client, d.id, now);
      await voidCodes(client, d.id);
      await recordCancellation(client, { delivery: d, actorId: req.account.id, actorRole: 'customer', scope, stage: d.status, reason, now });
      if (scope === 'order') {
        await cancelOrderFood(client, order, { destination, now, keyPrefix: `cancel:${order.id}`, allowCourier: true });
      }
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  /* S08: courier cancels before pickup */
  router.post('/deliveries/:id/courier-cancel', async (req, res) => {
    requireRole(req.account, 'courier');
    const reason = reasonInput(req.body?.reason);
    const result = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCourier(req.account, d);
      if (PICKED.includes(d.status)) throw new ApiError(409, 'ALREADY_PICKED_UP', 'You already picked up the food. Report a problem instead.');
      if (d.status !== 'assigned') throw new ApiError(409, 'DELIVERY_NOT_ACTIVE', 'This delivery cannot be cancelled.');
      await refundFee(client, d, now, 'Courier cancelled, delivery fee refunded');
      await client.query("UPDATE deliveries SET status='courier_cancelled', closed_at=$2 WHERE id=$1", [d.id, now]);
      await closeOffers(client, d.id, now);
      await voidCodes(client, d.id);
      await recordCancellation(client, { delivery: d, actorId: req.account.id, actorRole: 'courier', stage: d.status, reason, now });
      const { rows: [{ count }] } = await client.query(
        "SELECT count(*)::int AS count FROM delivery_cancellations WHERE actor_id=$1 AND actor_role='courier' AND created_at>$2",
        [req.account.id, new Date(now - TIMES.blockWindow)],
      );
      let blockedUntil = null;
      if (count >= BLOCK_AFTER_CANCELLATIONS) {
        blockedUntil = new Date(now.getTime() + TIMES.block);
        await client.query('INSERT INTO courier_blocks(courier_id,blocked_until,created_at) VALUES ($1,$2,$3)', [req.account.id, blockedUntil, now]);
      }
      await requestNotification(client, { recipientId: d.customer_id, kind: 'courier_cancelled', message: 'Your courier cancelled and your fee was refunded. Post the delivery again, pick up yourself, or cancel.', orderId: d.order_id, deliveryId: d.id, at: now });
      return { delivery: await reload(client, d.id), blockedUntil };
    });
    res.json({ delivery: formatDelivery(result.delivery), blockedUntil: result.blockedUntil?.getTime() ?? null });
  });

  router.get('/couriers/:id/stats', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const { rows: [exists] } = await db.query("SELECT 1 FROM account_roles WHERE account_id=$1 AND role='courier'", [req.params.id]);
    if (!exists) throw new ApiError(404, 'COURIER_NOT_FOUND', 'Courier not found.');
    const counts = await courierCounts(db, req.params.id);
    const blockedUntil = await courierBlocked(db, req.params.id, clock.now());
    res.json({ courierId: req.params.id, ...counts, blockedUntil: blockedUntil?.getTime() ?? null });
  });

  /* S08: problems and admin decisions */
  router.post('/deliveries/:id/problem', async (req, res) => {
    const reason = reasonInput(req.body?.reason);
    const delivery = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireParty(req.account, d);
      if (['open', 'assigned'].includes(d.status)) throw new ApiError(409, 'USE_CANCEL', 'Before pickup, cancel the delivery instead.');
      if (!PICKED.includes(d.status)) throw new ApiError(409, 'DELIVERY_NOT_ACTIVE', 'This delivery is not active.');
      await freeze(client, d, reason, now);
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  router.get('/admin/deliveries/problems', async (req, res) => {
    requireRole(req.account, 'admin');
    const { rows } = await db.query("SELECT * FROM deliveries WHERE status='problem' ORDER BY created_at LIMIT 200");
    res.json({ deliveries: rows.map(formatDelivery) });
  });

  router.post('/admin/deliveries/:id/resolve', async (req, res) => {
    requireRole(req.account, 'admin');
    const outcome = req.body?.outcome;
    if (!['refund_customer', 'pay_courier', 'split'].includes(outcome)) throw new ApiError(400, 'INVALID_INPUT', 'Choose refund_customer, pay_courier or split.');
    const note = reasonInput(req.body?.note ?? outcome);
    const delivery = await tx(async (client) => {
      const { order, delivery: d, now } = await load(client, req.params.id);
      if (d.status !== 'problem') throw new ApiError(409, 'NOT_DISPUTED', 'This delivery has no open problem.');
      const checkout = await feeCheckout(client, d);
      const refundFeePart = async (amount) => {
        if (amount > 0 && checkout?.state === 'paid') {
          await refundCheckout(client, { checkout, amount, key: `dispute-fee:${d.id}`, orderId: d.order_id, note: 'Dispute decision', at: now });
        }
      };
      if (outcome === 'refund_customer') {
        await refundFeePart(d.fee);
        await refundOrder(client, { order, amount: order.total, destination: 'original', keyPrefix: `dispute-food:${d.id}`, note: 'Dispute decision: food refunded', at: now });
      } else if (outcome === 'pay_courier') {
        await payCourier(client, { courierId: d.courier_id, fee: d.fee, kind: 'dispute_pay', orderId: d.order_id, deliveryId: d.id, at: now });
      } else {
        const customerPart = Math.floor(d.fee / 2);
        await refundFeePart(customerPart);
        await payCourier(client, { courierId: d.courier_id, fee: d.fee - customerPart, kind: 'dispute_pay', orderId: d.order_id, deliveryId: d.id, at: now });
      }
      await client.query("UPDATE deliveries SET status='resolved', fee_state='settled', resolution=$2, closed_at=$3 WHERE id=$1", [d.id, `${outcome}: ${note}`, now]);
      await client.query(
        `INSERT INTO admin_action_audit(actor_id,action,target_id,details,actor_role,reason,outcome)
         VALUES($1,'resolve_delivery_problem',$2,$3,'admin',$4,$5)`,
        [req.account.id, d.id, JSON.stringify({ before: d.status, after: 'resolved' }), note, outcome]);
      for (const recipientId of [d.customer_id, d.courier_id]) {
        await requestNotification(client, { recipientId, kind: 'dispute_resolved', message: `An admin resolved the delivery problem (${outcome.replace('_', ' ')}).`, orderId: d.order_id, deliveryId: d.id, at: now });
      }
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  router.get('/admin/delivery-flags', async (req, res) => {
    requireRole(req.account, 'admin');
    const since = new Date(clock.now() - TIMES.disputeFlagWindow);
    const { rows } = await db.query(
      `SELECT account_id, role, count(*)::int AS disputes FROM (
         SELECT courier_id AS account_id, 'courier' AS role FROM no_show_disputes WHERE created_at>$1
         UNION ALL SELECT customer_id, 'customer' FROM no_show_disputes WHERE created_at>$1) t
       GROUP BY account_id, role HAVING count(*) >= $2 ORDER BY disputes DESC`, [since, FLAG_AFTER_DISPUTES],
    );
    res.json({ flags: rows.map((row) => ({ accountId: row.account_id, role: row.role, disputedNoShows: row.disputes })) });
  });

  /* S09: codes */
  router.get('/orders/:id/pickup-code', async (req, res) => {
    requireRole(req.account, 'customer');
    const code = await tx(async (client) => {
      const now = clock.now();
      const { rows: [locked] } = await client.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [req.params.id]);
      if (!locked) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      if (locked.customer_id !== req.account.id) throw new ApiError(403, 'FORBIDDEN', 'You do not have access to this order.');
      const order = await refreshOrder(client, locked, now);
      if (!['queued', 'preparing', 'ready'].includes(order.status)) throw new ApiError(409, 'CODE_UNAVAILABLE', 'This order cannot be picked up.');
      const { rows: [courier] } = await client.query('SELECT 1 FROM deliveries WHERE order_id=$1 AND status = ANY($2::text[])', [order.id, [...COURIER_ACTIVE, 'problem']]);
      if (courier) throw new ApiError(409, 'COURIER_ASSIGNED', 'A courier is assigned to this order.');
      return issueCode(client, { orderId: order.id, stage: 'customer_pickup', holderId: req.account.id, now });
    });
    res.json(code);
  });

  router.get('/deliveries/:id/pickup-code', async (req, res) => {
    const code = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCourier(req.account, d);
      if (d.status !== 'assigned') throw new ApiError(409, 'CODE_UNAVAILABLE', 'The pickup code is only available before pickup.');
      return issueCode(client, { orderId: d.order_id, deliveryId: d.id, stage: 'courier_pickup', holderId: req.account.id, now });
    });
    res.json(code);
  });

  router.get('/deliveries/:id/dropoff-code', async (req, res) => {
    const code = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCustomer(req.account, d);
      if (!COURIER_ACTIVE.includes(d.status)) throw new ApiError(409, 'CODE_UNAVAILABLE', 'The delivery code is only available during an active delivery.');
      return issueCode(client, { orderId: d.order_id, deliveryId: d.id, stage: 'delivery', holderId: req.account.id, now });
    });
    res.json(code);
  });

  /** Count wrong scans per person and slow them down. */
  const guarded = (handler) => async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const since = new Date(clock.now() - limit.windowMs);
    const { rows: [{ count }] } = await db.query('SELECT count(*)::int AS count FROM handoff_failures WHERE account_id=$1 AND created_at>$2', [req.account.id, since]);
    if (count >= limit.max) throw new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes. Wait a few minutes.');
    try {
      await handler(req, res);
    } catch (error) {
      if (CODE_ERRORS.has(error.code)) {
        await db.query('INSERT INTO handoff_failures(account_id,created_at) VALUES ($1,$2)', [req.account.id, clock.now()]);
      }
      throw error;
    }
  };

  /* S09: restaurant staff scan self-pickup and courier-pickup codes */
  router.post('/outlets/:outletId/handoffs/scan', guarded(async (req, res) => {
    requireOutlet(req.account, req.params.outletId);
    const result = await tx(async (client) => {
      const now = clock.now();
      const code = await findCode(client, req.body?.code);
      if (!code) throw new ApiError(400, 'INVALID_CODE', 'This code is not valid.');
      if (code.stage === 'delivery') throw new ApiError(409, 'WRONG_STAGE', 'This is a delivery code. Only the courier scans it at drop-off.');
      const { rows: [locked] } = await client.query('SELECT * FROM orders WHERE id=$1 FOR NO KEY UPDATE', [code.order_id]);
      if (locked.outlet_id !== req.params.outletId) throw new ApiError(403, 'WRONG_OUTLET', 'This code belongs to another outlet.');
      const order = await refreshOrder(client, locked, now);
      if (order.status === 'not_collected') throw new ApiError(409, 'CODE_EXPIRED', 'This code expired 3 hours after the order was ready.');
      if (order.status !== 'ready') throw new ApiError(409, 'NOT_READY', 'This order is not Ready yet.');
      if (code.stage === 'customer_pickup') {
        const { rows: deliveries } = await client.query('SELECT * FROM deliveries WHERE order_id=$1 AND status = ANY($2::text[]) FOR NO KEY UPDATE', [order.id, ACTIVE]);
        if (deliveries.some(({ status }) => status !== 'open')) throw new ApiError(409, 'WRONG_PERSON', 'A courier is assigned. Scan the courier code instead.');
        await consumeCode(client, code, req.account.id, now);
        for (const d of deliveries) {
          await client.query("UPDATE deliveries SET status='closed', closed_at=$2 WHERE id=$1", [d.id, now]);
          await closeOffers(client, d.id, now);
        }
        await client.query("UPDATE orders SET status='collected', collected_at=$2 WHERE id=$1", [order.id, now]);
        await requestNotification(client, { recipientId: order.customer_id, kind: 'order_collected', message: 'Your order was collected.', orderId: order.id, at: now });
        return { stage: code.stage, orderId: order.id, method: code.method };
      }
      const { rows: [d] } = await client.query('SELECT * FROM deliveries WHERE id=$1 FOR NO KEY UPDATE', [code.delivery_id]);
      if (now >= plus(order.ready_at, TIMES.pickupCode)) throw new ApiError(409, 'CODE_EXPIRED', 'This code expired 3 hours after the order was ready.');
      if (d.status !== 'assigned' || d.courier_id !== code.holder_id) throw new ApiError(409, 'WRONG_PERSON', 'This code does not match the assigned courier.');
      await consumeCode(client, code, req.account.id, now);
      await client.query("UPDATE deliveries SET status='picked_up', picked_up_at=$2 WHERE id=$1", [d.id, now]);
      await client.query("UPDATE orders SET status='collected', collected_at=$2 WHERE id=$1", [order.id, now]);
      await requestNotification(client, { recipientId: d.customer_id, kind: 'courier_picked_up', message: 'Your courier picked up your order.', orderId: order.id, deliveryId: d.id, eventKey: `picked-up:${d.id}`, at: now });
      return { stage: code.stage, orderId: order.id, deliveryId: d.id, method: code.method };
    });
    res.json({ handoff: result });
  }));

  /* S09: courier scans the customer's code at drop-off */
  router.post('/deliveries/:id/dropoff', guarded(async (req, res) => {
    requireRole(req.account, 'courier');
    const result = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCourier(req.account, d);
      const code = await findCode(client, req.body?.code);
      if (!code) {
        if (d.status === 'problem' && d.picked_up_at && now >= plus(d.picked_up_at, TIMES.deliveryWindow)) {
          throw new ApiError(409, 'CODE_EXPIRED', 'The delivery code expired 2 hours after pickup.');
        }
        throw new ApiError(400, 'INVALID_CODE', 'This code is not valid.');
      }
      if (code.stage !== 'delivery') throw new ApiError(409, 'WRONG_STAGE', 'This is not the customer’s delivery code.');
      if (code.delivery_id !== d.id) throw new ApiError(409, 'WRONG_ORDER', 'This code belongs to a different order.');
      if (!PICKED.includes(d.status)) throw new ApiError(409, 'NOT_PICKED_UP', 'Collect the food from the outlet before completing delivery.');
      await consumeCode(client, code, req.account.id, now);
      await client.query("UPDATE deliveries SET status='delivered', fee_state='released', delivered_at=$2, closed_at=$2, meeting_until=NULL WHERE id=$1", [d.id, now]);
      await voidCodes(client, d.id);
      const earned = await payCourier(client, { courierId: d.courier_id, fee: d.fee, kind: 'earning', orderId: d.order_id, deliveryId: d.id, at: now });
      await requestNotification(client, { recipientId: d.customer_id, kind: 'delivered', message: 'Your order was delivered. Enjoy your meal!', orderId: d.order_id, deliveryId: d.id, eventKey: `delivered:${d.id}`, at: now });
      return { earnedPiastres: earned, method: code.method };
    });
    res.json(result);
  }));

  /* S09: arrival and no-show */
  router.post('/deliveries/:id/arrived', async (req, res) => {
    const point = pointInput(req.body);
    const delivery = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCourier(req.account, d);
      if (d.status !== 'picked_up') throw new ApiError(409, 'NOT_PICKED_UP', 'You can only arrive after pickup.');
      const inside = insideArea(d, point);
      await client.query(
        "INSERT INTO delivery_locations(delivery_id,account_id,role,lat,lng,inside_area,recorded_at) VALUES ($1,$2,'courier',$3,$4,$5,$6)",
        [d.id, req.account.id, point.lat, point.lng, inside, now],
      );
      if (!inside) throw new ApiError(409, 'NOT_AT_DESTINATION', 'You are not at the delivery destination yet.');
      await client.query('UPDATE deliveries SET arrived_at=$2 WHERE id=$1', [d.id, now]);
      await requestNotification(client, { recipientId: d.customer_id, kind: 'courier_arrived', message: 'Your courier has arrived and will wait 10 minutes.', orderId: d.order_id, deliveryId: d.id, at: now });
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  router.post('/deliveries/:id/no-show', async (req, res) => {
    const point = pointInput(req.body);
    const delivery = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCourier(req.account, d);
      if (d.status !== 'picked_up') throw new ApiError(409, 'NOT_PICKED_UP', 'No-show can only be reported after pickup.');
      if (!insideArea(d, point)) throw new ApiError(409, 'NOT_AT_DESTINATION', 'You must be at the destination to report a no-show.');
      if (!d.arrived_at) throw new ApiError(409, 'NOT_ARRIVED', 'Tap Arrived first.');
      if (now < plus(d.arrived_at, TIMES.arrivalWait)) throw new ApiError(409, 'WAIT_NOT_OVER', 'Wait the full 10 minutes first.');
      await client.query(
        "INSERT INTO delivery_locations(delivery_id,account_id,role,lat,lng,inside_area,recorded_at) VALUES ($1,$2,'courier',$3,$4,true,$5)",
        [d.id, req.account.id, point.lat, point.lng, now],
      );
      await client.query("UPDATE deliveries SET status='no_show_pending', no_show_at=$2 WHERE id=$1", [d.id, now]);
      await requestNotification(client, { recipientId: d.customer_id, kind: 'no_show_check', message: 'Your courier says you are not there. Are you? Answer within 5 minutes.', orderId: d.order_id, deliveryId: d.id, at: now });
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  router.post('/deliveries/:id/no-show/respond', async (req, res) => {
    const body = req.body ?? {};
    if (typeof body.present !== 'boolean') throw new ApiError(400, 'INVALID_INPUT', 'Answer whether you are there.');
    const delivery = await tx(async (client) => {
      const { delivery: d, now } = await load(client, req.params.id);
      requireCustomer(req.account, d);
      if (d.status !== 'no_show_pending') throw new ApiError(409, 'NO_QUESTION', 'There is no open no-show question.');
      if (!body.present) {
        await confirmNoShow(client, d, now);
        return reload(client, d.id);
      }
      const point = pointInput(body);
      const inside = insideArea(d, point);
      await client.query(
        "INSERT INTO delivery_locations(delivery_id,account_id,role,lat,lng,inside_area,recorded_at) VALUES ($1,$2,'customer',$3,$4,$5,$6)",
        [d.id, req.account.id, point.lat, point.lng, inside, now],
      );
      if (!inside) {
        await confirmNoShow(client, d, now);
      } else {
        await client.query("UPDATE deliveries SET status='meeting', meeting_until=$2 WHERE id=$1", [d.id, plus(now, TIMES.meeting)]);
        await requestNotification(client, { recipientId: d.courier_id, kind: 'customer_is_here', message: 'The customer says they are here. Check their pin; you have 5 more minutes.', orderId: d.order_id, deliveryId: d.id, at: now });
      }
      return reload(client, d.id);
    });
    res.json({ delivery: formatDelivery(delivery) });
  });

  return router;
}
