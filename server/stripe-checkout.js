/** Create and verify hosted Stripe Checkout sessions in Sandbox. */
import Stripe from 'stripe';
import { ApiError } from './platform.js';

/** Accept only Checkout sessions created for OtlobAUC in test mode and priced in piastres. */
function readSession(session) {
  if (session.livemode !== false || session.mode !== 'payment' || session.currency !== 'egp' ||
      session.metadata?.application !== 'otlobauc' || session.client_reference_id !== session.metadata.checkoutId ||
      !/^cs_test_/.test(session.id) || typeof session.client_reference_id !== 'string' ||
      !Number.isSafeInteger(session.amount_total) || session.amount_total <= 0) {
    throw new ApiError(409, 'STRIPE_SESSION_MISMATCH', 'Stripe returned a checkout that does not match this payment.');
  }
  const checkoutId = session.client_reference_id;
  const amount = session.amount_total;
  const paid = session.payment_status === 'paid';
  const outcome = paid ? 'paid' : session.status === 'expired' ? 'failed' : null;
  const paymentId = typeof session.payment_intent === 'string' ? session.payment_intent : null;
  if (paid && !paymentId) {
    throw new ApiError(409, 'STRIPE_PAYMENT_MISSING', 'Stripe did not identify the confirmed payment.');
  }
  const url = session.status === 'open' && session.url?.startsWith('https://checkout.stripe.com/') ? session.url : null;
  return { checkoutId, amount, sessionId: session.id, paymentId, outcome, url };
}

/** Configure the hosted Sandbox adapter. The Stripe SDK verifies the raw webhook body. */
export function stripeSandboxPayments({ secretKey, webhookSecret, origin, stripe }) {
  if (!/^(sk|rk)_test_/.test(secretKey ?? '') || !webhookSecret?.startsWith('whsec_')) {
    throw new Error('Stripe Sandbox requires a test secret key and a whsec_ webhook signing secret.');
  }
  const client = stripe ?? new Stripe(secretKey, { timeout: 7000, maxNetworkRetries: 1 });
  const returnUrl = (checkoutId, returned) => {
    const url = new URL(origin);
    url.hash = `/checkout?checkout=${checkoutId}&returned=${returned}`;
    return url.toString();
  };
  return {
    name: 'stripe_sandbox',
    async open(checkout) {
      if (checkout.provider_session_id) return this.lookup(checkout);
      // Stay inside Stripe's idempotency window even when the first response was lost.
      if (Date.now() - checkout.created_at.getTime() >= 23 * 60 * 60 * 1000) {
        throw new ApiError(409, 'CHECKOUT_REVIEW_REQUIRED', 'This payment needs review before it can be retried.');
      }
      const session = await client.checkout.sessions.create({
        mode: 'payment',
        client_reference_id: checkout.id,
        metadata: { application: 'otlobauc', checkoutId: checkout.id },
        allowed_payment_method_types: ['card'],
        adaptive_pricing: { enabled: false },
        line_items: [{
          quantity: 1,
          price_data: { currency: 'egp', unit_amount: checkout.total, product_data: { name: 'OtlobAUC order' } },
        }],
        success_url: returnUrl(checkout.id, 'success'),
        cancel_url: returnUrl(checkout.id, 'cancel'),
      }, { idempotencyKey: `otlobauc-checkout-v2:${checkout.id}` });
      return readSession(session);
    },
    async lookup(checkout) {
      if (!checkout.provider_session_id) return null;
      const session = await client.checkout.sessions.retrieve(checkout.provider_session_id);
      return readSession(session);
    },
    async cancel(checkout) {
      const current = await this.lookup(checkout);
      if (!current?.url) return current;
      try {
        const session = await client.checkout.sessions.expire(current.sessionId);
        return readSession(session);
      } catch (error) {
        // Checkout may have completed in another tab while the cancellation was in flight.
        if (error.type !== 'StripeInvalidRequestError') throw error;
        return this.lookup(checkout);
      }
    },
    verifyWebhook(raw, signature) {
      let event;
      try {
        event = client.webhooks.constructEvent(raw, signature, webhookSecret);
      } catch {
        throw new ApiError(401, 'INVALID_SIGNATURE', 'Stripe webhook signature is invalid.');
      }
      if (event.livemode !== false || !['checkout.session.completed', 'checkout.session.expired'].includes(event.type)) return null;
      if (event.data.object.metadata?.application !== 'otlobauc') return null;
      return readSession(event.data.object);
    },
    async refund(refund, checkout) {
      const existing = refund.provider_reference;
      if (!existing && Date.now() - refund.first_attempt_at.getTime() >= 23 * 60 * 60 * 1000) {
        throw new ApiError(409, 'REFUND_REVIEW_REQUIRED', 'This refund needs review before it can be retried.');
      }
      const result = existing
        ? await client.refunds.retrieve(existing)
        : await client.refunds.create({
          amount: refund.amount, payment_intent: checkout.provider_payment_id,
        }, { idempotencyKey: `otlobauc-refund:${refund.id}` });
      const state = result.status === 'succeeded' ? 'paid' :
        ['failed', 'canceled'].includes(result.status) ? 'failed' : 'pending';
      return { reference: result.id, state };
    },
  };
}
