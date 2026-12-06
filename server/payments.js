/** Durable checkout, provider event processing, recovery, and refund tracking. */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { linesTotal } from '../src/domain/orders.js';
import { requireRole } from './accounts.js';
import { readOutlet, snapshotCart } from './catalog.js';
import { ApiError, digest, requiredText, transaction } from './platform.js';
import { enqueueOrder, readOrder } from './queue.js';
import { creditRefund, earningsToReturn } from './wallet.js';

/** Handlers for follow-up payments (S06 edit price increases, S07 delivery fees), keyed by checkout purpose. */
export const purposeHandlers = {};
let shared = {};

/** Give follow-up payment handlers and refunds access to the app's services. */
export function configurePurposes(services) {
  shared = services;
}

/**
 * @typedef {{id: string, checkoutId: string, amount: number, outcome: 'paid'|'failed'}} PaymentEvent
 * Amount is expressed in integer piastres.
 */

/** Provide predictable card and Apple Pay outcomes for the local demonstration. */
export function simulatedPayments(mode = 'paid') {
  return {
    name: 'simulated',
    async charge(checkout) {
      if (mode === 'pending') return null;
      return { id: `simulated:${checkout.id}`, checkoutId: checkout.id, amount: checkout.total, outcome: mode };
    },
    async lookup(checkout) {
      if (mode === 'pending') return null;
      return { id: `simulated:${checkout.id}`, checkoutId: checkout.id, amount: checkout.total, outcome: mode };
    },
    async refund({ id, state }) {
      return { reference: `simulated:${id}`, state: mode === 'paid' ? 'paid' : state === 'paid' ? state : 'failed' };
    },
  };
}

/** Create a stable fingerprint for an intent regardless of JSON key order. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/** Persist an authorized checkout before doing anything at the payment boundary. */
async function recordCheckout(client, account, input, { provider, wallet }) {
  const outletId = requiredText(input.outletId, 'outlet ID');
  const key = requiredText(input.idempotencyKey, 'idempotency key', 128);
  const method = input.paymentMethod;
  if (!['card', 'apple_pay', 'wallet'].includes(method)) {
    throw new ApiError(400, 'INVALID_PAYMENT_METHOD', 'Choose a payment method.');
  }
  if (provider.open && method === 'apple_pay') {
    throw new ApiError(400, 'INVALID_PAYMENT_METHOD', 'Apple Pay is unavailable in Stripe Sandbox.');
  }
  const payload = canonical({ outletId, method, lines: input.lines });
  const fingerprint = digest(JSON.stringify(payload));
  await client.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE', [account.id]);
  const { rows: [existing] } = await client.query(
    'SELECT * FROM checkouts WHERE account_id=$1 AND idempotency_key=$2', [account.id, key],
  );
  if (existing) {
    if (existing.input_hash !== fingerprint) throw new ApiError(409, 'CHECKOUT_CONFLICT', 'This checkout key has different input.');
    return existing;
  }
  const { rows: [pending] } = await client.query(
    "SELECT * FROM checkouts WHERE account_id=$1 AND state='pending' AND purpose='order'", [account.id],
  );
  if (pending?.provider === provider.name && provider.open) {
    if (pending.input_hash === fingerprint) return pending;
    return { ...pending, resumeRequired: true };
  }
  if (pending) throw new ApiError(409, 'PAYMENT_PENDING', 'An earlier payment is pending. Check it before paying again.');
  if (method === 'wallet' && !wallet) {
    throw new ApiError(503, 'WALLET_UNAVAILABLE', 'Wallet payments are unavailable.');
  }
  await client.query('SELECT id FROM outlets WHERE id=$1 FOR SHARE', [outletId]);
  const outlet = await readOutlet(client, outletId);
  const lines = snapshotCart(outlet, input.lines);
  const total = Math.round(linesTotal(lines) * 100);
  if (provider.open && method !== 'wallet' && total === 0) {
    throw new ApiError(400, 'EMPTY_PAYMENT', 'Stripe checkout requires a positive total.');
  }
  const { rows: [checkout] } = await client.query(
    `INSERT INTO checkouts(id,account_id,outlet_id,idempotency_key,input_hash,method,total,lines,state,provider)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) RETURNING *`,
    [randomUUID(), account.id, outletId, key, fingerprint, method, total, JSON.stringify(lines), provider.name],
  );
  return checkout;
}

/** Load the authoritative checkout while holding the lock used by all payment transitions. */
export async function lockCheckout(db, id) {
  const { rows: [checkout] } = await db.query('SELECT * FROM checkouts WHERE id=$1 FOR NO KEY UPDATE', [id]);
  if (!checkout) throw new ApiError(404, 'CHECKOUT_NOT_FOUND', 'Checkout not found.');
  return checkout;
}

/** Record a provider outcome and admit paid orders in the same transaction. */
async function applyOutcome(db, checkout, event) {
  if (checkout.total !== event.amount) throw new ApiError(409, 'AMOUNT_MISMATCH', 'Payment amount does not match checkout.');
  const insert = await db.query(
    `INSERT INTO payment_events(id,checkout_id,outcome,amount) VALUES($1,$2,$3,$4)
     ON CONFLICT DO NOTHING`, [event.id, checkout.id, event.outcome, event.amount],
  );
  if (!insert.rowCount) {
    const { rows: [saved] } = await db.query('SELECT * FROM payment_events WHERE id=$1', [event.id]);
    if (saved.checkout_id !== checkout.id || saved.outcome !== event.outcome || saved.amount !== event.amount) {
      throw new ApiError(409, 'PAYMENT_EVENT_CONFLICT', 'Payment event does not match the original event.');
    }
    return checkout;
  }
  if (checkout.state === 'paid' || (checkout.state === 'failed' && event.outcome === 'failed')) return checkout;
  if (checkout.purpose && checkout.purpose !== 'order') {
    const { rows: [saved] } = await db.query('UPDATE checkouts SET state=$1 WHERE id=$2 RETURNING *', [event.outcome, checkout.id]);
    await purposeHandlers[checkout.purpose]?.(db, saved, event.outcome, shared);
    return saved;
  }
  let orderId = null;
  if (event.outcome === 'paid') {
    const input = {
      outletId: checkout.outlet_id, customerId: checkout.account_id, lines: checkout.lines,
      total: checkout.total, method: checkout.method,
    };
    orderId = await enqueueOrder(db, input);
  }
  const { rows: [updated] } = await db.query(
    'UPDATE checkouts SET state=$1, order_id=$2 WHERE id=$3 RETURNING *', [event.outcome, orderId, checkout.id],
  );
  return updated;
}

/**
 * Process a provider-confirmed event using the same transaction for callbacks and retry recovery.
 * @param {import('pg').Pool} db PostgreSQL pool for the atomic completion.
 * @param {PaymentEvent} event Verified provider outcome.
 * @returns {Promise<object>} The saved checkout state.
 */
export async function processPaymentEvent(db, event) {
  const result = await transaction(db, async (client) => {
    const checkout = await lockCheckout(client, event.checkoutId);
    if (checkout.method === 'wallet' || checkout.provider !== 'simulated') {
      throw new ApiError(409, 'PAYMENT_METHOD_MISMATCH', 'This checkout does not accept simulated payment events.');
    }
    return applyOutcome(client, checkout, event);
  });
  return result;
}

/** Bind the Stripe session and apply its latest confirmed state under the existing checkout lock. */
async function applyHostedSession(client, checkout, session) {
  if (checkout.provider !== 'stripe_sandbox' || checkout.method === 'wallet' ||
      checkout.id !== session.checkoutId || checkout.total !== session.amount ||
      (checkout.provider_session_id && checkout.provider_session_id !== session.sessionId) ||
      (checkout.provider_payment_id && session.paymentId && checkout.provider_payment_id !== session.paymentId)) {
    throw new ApiError(409, 'STRIPE_SESSION_MISMATCH', 'Stripe returned a checkout that does not match this payment.');
  }
  const { rows: [bound] } = await client.query(
    `UPDATE checkouts SET provider_session_id=$2, provider_payment_id=COALESCE(provider_payment_id, $3)
     WHERE id=$1 RETURNING *`, [checkout.id, session.sessionId, session.paymentId],
  );
  if (!session.outcome) return { ...bound, checkoutUrl: bound.state === 'pending' ? session.url : null };
  const event = {
    id: `stripe:${session.sessionId}:${session.outcome}`, amount: session.amount, outcome: session.outcome,
  };
  return applyOutcome(client, bound, event);
}

/** Bind provider callbacks and lookups under the same lock used to start and cancel checkout. */
async function syncHostedCheckout(db, checkoutId, session) {
  return transaction(db, async (client) => {
    const checkout = await lockCheckout(client, checkoutId);
    return applyHostedSession(client, checkout, session);
  });
}

/** Open or cancel a hosted session without racing the browser's first access to its URL. */
async function changeHostedCheckout(db, provider, checkoutId, action) {
  return transaction(db, async (client) => {
    const checkout = await lockCheckout(client, checkoutId);
    if (checkout.state !== 'pending') return checkout;
    if (action === 'cancel' && !checkout.provider_session_id) {
      // The URL is only returned after binding commits, so an unbound checkout was never available to pay.
      const event = { id: `stripe:unopened:${checkout.id}`, amount: checkout.total, outcome: 'failed' };
      return applyOutcome(client, checkout, event);
    }
    const session = action === 'cancel' ? await provider.cancel(checkout) : await provider.open(checkout);
    return session ? applyHostedSession(client, checkout, session) : checkout;
  });
}

/** Verify raw Stripe callbacks and reuse the same transition as server-side lookups. */
export function stripeWebhookHandler(db, provider) {
  return async (req, res) => {
    const session = provider.verifyWebhook(req.body, req.get('Stripe-Signature'));
    if (session) await syncHostedCheckout(db, session.checkoutId, session);
    res.status(204).end();
  };
}

/** Settle a pending checkout with a provider or the single S10 wallet ledger. */
export async function settleCheckout(db, { provider, wallet }, checkout) {
  if (checkout.state !== 'pending') return checkout;
  if (checkout.method === 'wallet') {
    if (!wallet) return checkout;
    return transaction(db, async (client) => {
      const pending = await lockCheckout(client, checkout.id);
      if (pending.state !== 'pending') return pending;
      const paid = await wallet.debit(client, pending.account_id, pending.total, pending.id);
      const event = { id: `wallet:${pending.id}`, outcome: paid ? 'paid' : 'failed', amount: pending.total };
      return applyOutcome(client, pending, event);
    });
  }
  if (checkout.provider !== provider.name) {
    throw new ApiError(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'This checkout needs its original payment provider.');
  }
  if (provider.open) {
    return changeHostedCheckout(db, provider, checkout.id, 'open');
  }
  // Provider adapters must use the persisted checkout ID as their idempotency key.
  const event = await provider.charge(checkout);
  const result = event ? await processPaymentEvent(db, event) : checkout;
  return result;
}

/** Retry unfinished payment work and retain its pending state when the provider is unavailable. */
export async function recoverPayments(db, services, log) {
  const { rows } = await db.query(
    `SELECT * FROM checkouts WHERE state='pending' AND provider=$1
     AND (provider='simulated' OR provider_session_id IS NOT NULL)
     ORDER BY last_retry_at NULLS FIRST, created_at LIMIT 30`, [services.provider.name],
  );
  for (const checkout of rows) {
    const claim = await db.query(
      `UPDATE checkouts SET last_retry_at=now() WHERE id=$1 AND state='pending'
       AND (last_retry_at IS NULL OR last_retry_at<now()-interval '20 seconds')`, [checkout.id],
    );
    if (!claim.rowCount) continue;
    try {
      const confirmed = checkout.method !== 'wallet' && await services.provider.lookup?.(checkout);
      if (confirmed && services.provider.open) await syncHostedCheckout(db, checkout.id, confirmed);
      else if (confirmed) await processPaymentEvent(db, confirmed);
      else if (!services.provider.open) await settleCheckout(db, services, checkout);
    } catch (error) {
      log({ event: 'payment_recovery_failed', checkoutId: checkout.id, type: error.name });
    }
  }
  const refunds = await db.query(
    `SELECT r.* FROM refunds r JOIN checkouts c ON c.id=r.checkout_id
     WHERE c.provider=$1 AND r.state<>'paid' AND r.attempts<5
     AND NOT (c.provider='stripe_sandbox' AND r.state='failed' AND r.provider_reference IS NOT NULL)
     AND (r.last_attempt_at IS NULL OR r.last_attempt_at<now()-interval '1 minute')
     ORDER BY r.updated_at LIMIT 30`, [services.provider.name],
  );
  for (const refund of refunds.rows) {
    try {
      await dispatchRefund(db, services.provider, refund);
    } catch (error) {
      log({ event: 'refund_recovery_failed', refundId: refund.id, type: error.name });
    }
  }
}

/** Verify the provider signature before parsing and accepting a callback. */
function readPaymentEvent(raw, signature, secret) {
  if (!Buffer.isBuffer(raw) || !/^[a-f0-9]{64}$/.test(signature ?? '')) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Payment signature is invalid.');
  }
  const expected = createHmac('sha256', secret).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    throw new ApiError(401, 'INVALID_SIGNATURE', 'Payment signature is invalid.');
  }
  let event;
  try {
    event = JSON.parse(raw.toString());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ApiError(400, 'INVALID_PAYMENT_EVENT', 'Payment event is invalid.');
  }
  const id = requiredText(event?.id, 'event ID', 200);
  const checkoutId = requiredText(event.checkoutId, 'checkout ID', 200);
  if (!['paid', 'failed'].includes(event.outcome) || !Number.isSafeInteger(event.amount) || event.amount < 0) {
    throw new ApiError(400, 'INVALID_PAYMENT_EVENT', 'Payment event is invalid.');
  }
  return { id, checkoutId, outcome: event.outcome, amount: event.amount };
}

/** Mount the signed callback ahead of JSON body parsing. */
export function webhookHandler(db, secret) {
  return async (req, res) => {
    const event = readPaymentEvent(req.body, req.get('X-Payment-Signature'), secret);
    await processPaymentEvent(db, event);
    res.status(204).end();
  };
}

/** Expose pending, failed and paid state to the owner with the documented order response. */
async function checkoutResponse(db, req, res, checkout, created = false) {
  const payment = { id: checkout.id, state: checkout.state, amount: checkout.total / 100 };
  if (checkout.checkoutUrl) payment.checkoutUrl = checkout.checkoutUrl;
  if (checkout.purpose === 'delivery_fee' || checkout.purpose === 'order_edit') {
    return res.json({ payment, purpose: checkout.purpose, orderId: checkout.target_order_id });
  }
  if (checkout.state === 'failed' && created) {
    return res.status(402).json({ payment, error: { code: 'PAYMENT_DECLINED', message: 'Payment was declined. Your cart is still available.' } });
  }
  if (checkout.state !== 'paid') return res.status(created ? 202 : 200).json({ payment });
  const order = await readOrder(db, req.account, checkout.order_id);
  const result = res.status(created ? 201 : 200).json({ order, payment });
  return result;
}

/** Reserve a refund against the paid total and keep its status visible on provider failure. */
async function reserveRefund(db, checkoutId, amount, refundId) {
  const checkout = await lockCheckout(db, checkoutId);
  if (checkout.state !== 'paid' || checkout.method === 'wallet') {
    throw new ApiError(409, 'REFUND_UNAVAILABLE', 'This checkout cannot receive a provider refund.');
  }
  const { rows: [existing] } = await db.query('SELECT * FROM refunds WHERE id=$1', [refundId]);
  if (existing) {
    if (existing.checkout_id !== checkoutId || existing.amount !== amount) {
      throw new ApiError(409, 'REFUND_CONFLICT', 'This refund key has different input.');
    }
    return existing;
  }
  const { rows: [totals] } = await db.query(
    `SELECT COALESCE(sum(amount),0) AS total FROM refunds WHERE checkout_id=$1
     AND NOT ($2 AND state='failed' AND provider_reference IS NOT NULL)`,
    [checkoutId, checkout.provider === 'stripe_sandbox'],
  );
  if (Number(totals.total) + amount > checkout.total) {
    throw new ApiError(409, 'REFUND_EXCEEDS_PAYMENT', 'Refund exceeds the remaining paid balance.');
  }
  const { rows: [refund] } = await db.query(
    `INSERT INTO refunds(id,checkout_id,amount,state) VALUES($1,$2,$3,'pending') RETURNING *`,
    [refundId, checkoutId, amount],
  );
  return refund;
}

/** Record a new lease and its audit row in the same transaction. */
async function claimRefund(client, refundId, stripe) {
  const { rows: [claimed] } = await client.query(
    `UPDATE refunds SET attempts=attempts+1, last_attempt_at=now(), updated_at=now() WHERE id=$1
     AND state<>'paid' AND (last_attempt_at IS NULL OR last_attempt_at<now()-interval '1 minute')
     AND NOT ($2 AND state='failed' AND provider_reference IS NOT NULL)
     RETURNING *`, [refundId, stripe],
  );
  if (claimed) await client.query(
    "INSERT INTO refund_attempts(refund_id,attempt,state) VALUES($1,$2,'started')", [refundId, claimed.attempts],
  );
  if (!claimed) return null;
  const { rows: [first] } = await client.query(
    'SELECT min(started_at) AS first_attempt_at FROM refund_attempts WHERE refund_id=$1', [refundId],
  );
  return { ...claimed, first_attempt_at: first.first_attempt_at };
}

/** Lease a refund attempt before calling the provider with the durable refund ID as its idempotency key. */
export async function dispatchRefund(db, provider, refund) {
  const { rows: [checkout] } = await db.query('SELECT * FROM checkouts WHERE id=$1', [refund.checkout_id]);
  if (checkout.provider !== provider.name) {
    throw new ApiError(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'This refund needs its original payment provider.');
  }
  const claimed = await transaction(db, (client) => claimRefund(client, refund.id, checkout.provider === 'stripe_sandbox'));
  if (!claimed) {
    const { rows: [current] } = await db.query('SELECT * FROM refunds WHERE id=$1', [refund.id]);
    return current;
  }
  let result;
  try {
    result = await provider.refund(claimed, checkout);
  } catch (error) {
    await db.query(
      "UPDATE refund_attempts SET state='unknown',finished_at=now() WHERE refund_id=$1 AND attempt=$2",
      [claimed.id, claimed.attempts],
    );
    throw error;
  }
  const updated = await transaction(db, async (client) => {
    await client.query(
      'UPDATE refund_attempts SET state=$1,provider_reference=$2,finished_at=now() WHERE refund_id=$3 AND attempt=$4',
      [result.state, result.reference, claimed.id, claimed.attempts],
    );
    const { rows: [saved] } = await client.query(
      `UPDATE refunds SET state=$1, provider_reference=$2, updated_at=now() WHERE id=$3
       AND state<>'paid' AND attempts=$4 RETURNING *`,
      [result.state, result.reference, claimed.id, claimed.attempts],
    );
    return saved;
  });
  return updated ?? claimed;
}

/** Validate the amount and idempotency key before reserving a refund. */
function refundInput(body) {
  const amount = body?.amountPiastres;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 2147483647) {
    throw new ApiError(400, 'INVALID_REFUND', 'Enter a positive amount in piastres.');
  }
  const refundId = requiredText(body.idempotencyKey, 'refund key', 128);
  return { amount, refundId };
}

/** Return the checkout only to its approved owner. */
async function ownedCheckout(db, account, id) {
  requireRole(account, 'customer');
  const { rows: [checkout] } = await db.query('SELECT * FROM checkouts WHERE id=$1 AND account_id=$2',
    [id, account.id]);
  if (!checkout) throw new ApiError(404, 'CHECKOUT_NOT_FOUND', 'Checkout not found.');
  return checkout;
}

/** Return the owner-visible checkout ID even if Stripe could not start the hosted session. */
function checkoutRecoveryResponse(res, checkout, status) {
  return res.status(status).json({
    payment: { id: checkout.id, state: checkout.state, amount: checkout.total / 100 },
    error: { code: 'PAYMENT_PENDING', message: 'Resume or cancel the earlier payment before starting another.' },
  });
}

/** Create checkout and admin financial operations against the selected payment adapter. */
export function paymentRouter(db, services) {
  const router = Router();
  router.post('/orders', async (req, res) => {
    requireRole(req.account, 'customer');
    const checkout = await transaction(db, (client) => recordCheckout(client, req.account, req.body ?? {}, services));
    if (checkout.resumeRequired) return checkoutRecoveryResponse(res, checkout, 409);
    try {
      const result = await settleCheckout(db, services, checkout);
      await checkoutResponse(db, req, res, result, true);
    } catch (error) {
      if (checkout.provider === 'stripe_sandbox' &&
          (error.type?.startsWith('Stripe') || error.code === 'CHECKOUT_REVIEW_REQUIRED')) {
        return checkoutRecoveryResponse(res, checkout, 503);
      }
      throw error;
    }
  });
  router.get('/checkouts', async (req, res) => {
    requireRole(req.account, 'customer');
    const { rows } = await db.query(
      `SELECT id,state,total,order_id FROM checkouts WHERE account_id=$1
       ORDER BY created_at DESC LIMIT 20`, [req.account.id],
    );
    res.json({ checkouts: rows.map((checkout) => ({
      id: checkout.id, state: checkout.state, amount: checkout.total / 100, orderId: checkout.order_id,
    })) });
  });
  router.get('/checkouts/:id', async (req, res) => {
    const checkout = await ownedCheckout(db, req.account, req.params.id);
    const provider = services.provider;
    const session = checkout.state === 'pending' && checkout.provider === provider.name && provider.open
      ? await provider.lookup(checkout) : null;
    const result = session ? await syncHostedCheckout(db, checkout.id, session) : checkout;
    await checkoutResponse(db, req, res, result);
  });
  router.post('/checkouts/:id/cancel', async (req, res) => {
    const checkout = await ownedCheckout(db, req.account, req.params.id);
    const provider = services.provider;
    if (checkout.provider !== provider.name || !provider.cancel) {
      throw new ApiError(409, 'CANCELLATION_UNAVAILABLE', 'This checkout cannot be canceled here.');
    }
    const result = await changeHostedCheckout(db, provider, checkout.id, 'cancel');
    await checkoutResponse(db, req, res, result);
  });
  router.get('/checkouts/:id/refunds', async (req, res) => {
    requireRole(req.account, 'customer');
    const owner = await db.query('SELECT id FROM checkouts WHERE id=$1 AND account_id=$2', [req.params.id, req.account.id]);
    if (!owner.rowCount) throw new ApiError(404, 'CHECKOUT_NOT_FOUND', 'Checkout not found.');
    const { rows: refunds } = await db.query(
      `SELECT id,state,amount,attempts,updated_at,destination FROM refunds WHERE checkout_id=$1 ORDER BY updated_at DESC`, [req.params.id],
    );
    res.json({ refunds: refunds.map((refund) => ({ ...refund, amount: refund.amount / 100 })) });
  });
  router.post('/admin/checkouts/:id/refunds', async (req, res) => {
    requireRole(req.account, 'admin');
    const { amount, refundId } = refundInput(req.body);
    const refund = await transaction(db, (client) => reserveRefund(client, req.params.id, amount, refundId));
    const updated = await dispatchRefund(db, services.provider, refund);
    res.json({ refund: updated });
  });
  router.get('/admin/reconciliation', async (req, res) => {
    requireRole(req.account, 'admin');
    const { rows: checkouts } = await db.query(
      `SELECT c.id, c.state, c.total, c.order_id, count(e.id) FILTER (WHERE e.outcome='paid')::int AS paid_events
       FROM checkouts c LEFT JOIN payment_events e ON e.checkout_id=c.id GROUP BY c.id
       HAVING c.state='pending' OR count(e.id) FILTER (WHERE e.outcome='paid') > 1
       OR (c.state='paid' AND count(e.id) FILTER (WHERE e.outcome='paid') = 0)
       ORDER BY c.created_at DESC LIMIT 100`,
    );
    const { rows: refunds } = await db.query("SELECT * FROM refunds WHERE state<>'paid' ORDER BY updated_at DESC LIMIT 100");
    const { rows: attempts } = await db.query('SELECT * FROM refund_attempts ORDER BY started_at DESC LIMIT 100');
    res.json({ checkouts, refunds, attempts });
  });
  return router;
}

/** Amount of a paid checkout that has not been refunded or reserved for refund yet. */
export async function refundableAmount(client, checkout) {
  if (checkout.state !== 'paid') return 0;
  const { rows: [totals] } = await client.query(
    `SELECT COALESCE(sum(amount),0)::int AS total FROM refunds WHERE checkout_id=$1
     AND NOT ($2 AND state='failed' AND provider_reference IS NOT NULL)`,
    [checkout.id, checkout.provider === 'stripe_sandbox'],
  );
  return checkout.total - totals.total;
}

/**
 * Refund part of a paid checkout, exactly once per key. Wallet refunds settle immediately in the ledger;
 * card refunds are reserved now and sent to the provider after the transaction commits.
 * The caller holds the lock of the order the checkout belongs to.
 */
export async function refundCheckout(client, { checkout, amount, destination = 'original', key, orderId, note, at }) {
  if (amount <= 0) return null;
  const { rows: [existing] } = await client.query('SELECT * FROM refunds WHERE id=$1', [key]);
  if (existing) return existing;
  const remaining = await refundableAmount(client, checkout);
  if (amount > remaining) throw new ApiError(409, 'REFUND_EXCEEDS_PAYMENT', 'Refund exceeds the remaining paid balance.');
  const toWallet = destination === 'wallet' || checkout.method === 'wallet';
  const { rows: [refund] } = await client.query(
    `INSERT INTO refunds(id,checkout_id,amount,state,destination) VALUES($1,$2,$3,$4,$5) RETURNING *`,
    [key, checkout.id, amount, toWallet ? 'paid' : 'pending', toWallet ? 'wallet' : 'original'],
  );
  if (toWallet) {
    // Money a courier spent from earnings goes back to earnings; everything else becomes spend-only credit.
    const toEarnings = checkout.method === 'wallet' ? Math.min(amount, await earningsToReturn(client, checkout.id)) : 0;
    const base = { accountId: checkout.account_id, orderId, checkoutId: checkout.id, note, at };
    if (toEarnings > 0) await creditRefund(client, { ...base, amount: toEarnings, bucket: 'earnings', key: `refund:${key}:earnings` });
    if (amount - toEarnings > 0) await creditRefund(client, { ...base, amount: amount - toEarnings, key: `refund:${key}:credit` });
  } else {
    const { db, provider } = shared;
    const send = () => dispatchRefund(db, provider, refund);
    if (client.afterCommit) client.afterCommit(send);
    else await send();
  }
  return refund;
}

/** Refund food money for an order across its order and edit payments, newest first. */
export async function refundOrder(client, { order, amount, destination, keyPrefix, note, at }) {
  let left = amount;
  const { rows: checkouts } = await client.query(
    `SELECT * FROM checkouts WHERE state='paid' AND ((purpose='order' AND order_id=$1) OR (purpose='order_edit' AND target_order_id=$1))
     ORDER BY created_at DESC, id`, [order.id],
  );
  for (const checkout of checkouts) {
    if (left <= 0) break;
    const part = Math.min(left, await refundableAmount(client, checkout));
    if (part <= 0) continue;
    await refundCheckout(client, { checkout, amount: part, destination, key: `${keyPrefix}:${checkout.id}`, orderId: order.id, note, at });
    left -= part;
  }
  if (left > 0) {
    // Orders without a recorded payment (fictional seed data) are refunded as wallet credit.
    await creditRefund(client, { accountId: order.customer_id, amount: left, orderId: order.id, key: `${keyPrefix}:uncovered`, note, at });
  }
}
