/** S07 · Delivery requests, bidding and assignment. */
import { after, before, describe, test } from 'node:test';
import { assert, HOUR, MINUTE, randomUUID, RACE_ROUNDS, setup } from './helpers.js';

let env;
before(async () => { env = await setup('s07'); });
after(async () => { await env?.close(); });

const post = (path, as, body = {}) => env.api(path, { method: 'POST', as, body });
const request = (s, overrides, as = s.customer) => post(`/orders/${s.order.id}/delivery`, as, env.address(overrides));
const acceptFee = (delivery, courier) => post(`/deliveries/${delivery.id}/accept`, courier);
const counter = (delivery, courier, amountPiastres) => post(`/deliveries/${delivery.id}/counteroffers`, courier, { amountPiastres });
const pick = (s, delivery, offerId, extra = {}) => post(`/deliveries/${delivery.id}/offers/${offerId}/accept`, s.customer,
  { paymentMethod: 'card', idempotencyKey: randomUUID(), ...extra });
const status = async (id) => (await env.one('SELECT status FROM deliveries WHERE id=$1', [id])).status;
const pendingOffers = async (id) => env.query("SELECT * FROM delivery_offers WHERE delivery_id=$1 AND state='pending'", [id]);
const feeCheckouts = (orderId) => env.query("SELECT * FROM checkouts WHERE purpose='delivery_fee' AND target_order_id=$1", [orderId]);

describe('S07 · 1. Requesting a delivery', () => {
  test('S07 · a valid request is saved with the address, fee, suggestion and a 3-hour expiry', async () => {
    const s = await env.scenario({ ahead: 0 });
    const r = await request(s, { pin: { x: 50, y: 20 } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const d = r.body.delivery;
    assert.equal(d.status, 'open');
    assert.equal(d.feePiastres, 2500);
    assert.deepEqual(d.address, { buildingId: 'library', buildingName: 'Library', floor: '2', room: '204', notes: 'Near the stairs', pin: { x: 50, y: 20 } });
    assert.ok(d.walkMinutes >= 2);
    assert.equal(d.suggestedFeePiastres, (10 + Math.round(d.walkMinutes * 1.5)) * 100);
    assert.equal(d.expiresAt - d.createdAt, 3 * HOUR);
  });
  test('S07 · without a pin the building location is used', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = (await request(s, { buildingId: 'dorms' })).body.delivery;
    assert.deepEqual(d.address.pin, { x: 14, y: 84 });
  });
  const bad = [
    ['an unknown building', { buildingId: 'moon' }],
    ['a missing building', { buildingId: undefined }],
    ['a missing room', { room: undefined }],
    ['an empty room', { room: '   ' }],
    ['a missing floor', { floor: undefined }],
    ['notes over 300 characters', { notes: 'x'.repeat(301) }],
    ['a pin off the map', { pin: { x: 101, y: 50 } }],
    ['a pin with text', { pin: { x: '5', y: 5 } }],
    ['a fee under 10 EGP (999 piastres)', { feePiastres: 999 }],
    ['a fee over 500 EGP (50001 piastres)', { feePiastres: 50001 }],
    ['a fee that is not a whole number of piastres', { feePiastres: 2500.5 }],
    ['a fee as text', { feePiastres: '2500' }],
    ['a negative fee', { feePiastres: -2500 }],
    ['a missing fee', { feePiastres: undefined }],
  ];
  for (const [name, overrides] of bad) {
    test(`S07 · refuses ${name} (400)`, async () => {
      const s = await env.scenario({ ahead: 0 });
      assert.equal((await request(s, overrides)).status, 400);
    });
  }
  test('S07 · exact fee limits: 10 EGP and 500 EGP are accepted', async () => {
    const a = await env.scenario({ ahead: 0 });
    const b = await env.scenario({ ahead: 0 });
    assert.equal((await request(a, { feePiastres: 1000 })).status, 201);
    assert.equal((await request(b, { feePiastres: 50000 })).status, 201);
  });
  test('S07 · a cancelled order cannot be delivered', async () => {
    const s = await env.scenario({ ahead: 3 });
    await post(`/orders/${s.order.id}/cancel`, s.customer);
    assert.equal((await request(s)).status, 409);
  });
  test('S07 · a collected order cannot be delivered', async () => {
    const s = await env.scenario({ ahead: 0 });
    await env.makeReady(s.outlet, s.order.id);
    const code = await env.api(`/orders/${s.order.id}/pickup-code`, { as: s.customer });
    await post(`/outlets/${s.outlet.id}/handoffs/scan`, s.outlet.staff, { code: code.body.code });
    assert.equal((await request(s)).status, 409);
  });
  test('S07 · a Ready order can still be delivered', async () => {
    const s = await env.scenario({ ahead: 0 });
    await env.makeReady(s.outlet, s.order.id);
    assert.equal((await request(s)).status, 201);
  });
  test('S07 · only one active request per order', async () => {
    const s = await env.scenario({ ahead: 0 });
    assert.equal((await request(s)).status, 201);
    const r = await request(s);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'DELIVERY_EXISTS');
  });
  test('S07 · two requests at the same instant → exactly one is created', async () => {
    const s = await env.scenario({ ahead: 0 });
    const results = await Promise.all([request(s), request(s), request(s)]);
    assert.deepEqual(results.map(({ status: code }) => code).sort(), [201, 409, 409]);
  });
  test('S07 · a new request is allowed after the earlier one was cancelled', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = (await request(s)).body.delivery;
    assert.equal((await post(`/deliveries/${d.id}/cancel`, s.customer, { reason: 'Changed my mind' })).status, 200);
    assert.equal((await request(s)).status, 201);
  });
  test('S07 · the campus building list is available', async () => {
    const r = await env.api('/campus/buildings');
    assert.equal(r.body.buildings.length, 8);
  });
});

describe('S07 · 2. Who can do what', () => {
  test('S07 · not signed in → 401', async () => {
    const s = await env.scenario({ ahead: 0 });
    assert.equal((await env.api(`/orders/${s.order.id}/delivery`, { method: 'POST', body: env.address() })).status, 401);
  });
  test('S07 · another customer cannot request delivery for my order (403)', async () => {
    const s = await env.scenario({ ahead: 0 });
    assert.equal((await request(s, {}, await env.customer())).status, 403);
  });
  test('S07 · another customer cannot see my delivery or its offers (403)', async () => {
    const s = await env.scenario({ ahead: 0 });
    await env.requestDelivery(s.customer, s.order);
    assert.equal((await env.api(`/orders/${s.order.id}/delivery`, { as: await env.customer() })).status, 403);
  });
  test('S07 · a courier whose application is not approved cannot offer (403)', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const pending = await env.user();
    await env.db.query("INSERT INTO account_roles VALUES ($1,'courier')", [pending.id]);
    await env.db.query("INSERT INTO verification_reviews(id,account_id,kind,status) VALUES ($1,$2,'courier','pending')", [randomUUID(), pending.id]);
    assert.equal((await acceptFee(d, pending)).status, 403);
  });
  test('S07 · a customer without the courier role cannot offer (403)', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    assert.equal((await counter(d, await env.customer(), 3000)).status, 403);
  });
  test('S07 · a courier cannot bid on their own order', async () => {
    const outlet = await env.outlet();
    const both = await env.user({ courier: true });
    const order = await env.order(both, outlet);
    const d = await env.requestDelivery(both, order);
    const r = await acceptFee(d, both);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'OWN_ORDER');
  });
  test('S07 · a courier cannot accept an offer on the customer\'s behalf (403)', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    const offer = (await acceptFee(d, courier)).body.offer;
    assert.equal((await post(`/deliveries/${d.id}/offers/${offer.id}/accept`, courier, { paymentMethod: 'card', idempotencyKey: 'x' })).status, 403);
  });
  test('S07 · the courier job list shows open jobs but not the courier\'s own orders', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.user({ courier: true });
    const own = await env.order(courier, s.outlet);
    const mine = await env.requestDelivery(courier, own);
    const jobs = (await env.api('/courier/jobs', { as: courier })).body.jobs.map(({ id }) => id);
    assert.ok(jobs.includes(d.id));
    assert.ok(!jobs.includes(mine.id));
    assert.equal((await env.api('/courier/jobs', { as: s.customer })).status, 403);
  });
});

describe('S07 · 3. Courier offers', () => {
  test('S07 · accepting the fee creates an offer at exactly the fee', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order, { feePiastres: 2750 });
    const r = await acceptFee(d, await env.courier());
    assert.equal(r.status, 201);
    assert.equal(r.body.offer.amountPiastres, 2750);
    assert.equal(r.body.offer.kind, 'accept');
    assert.equal((await env.notifications(s.customer.id, 'delivery_offer')).length, 1);
  });
  for (const [name, amount] of [['equal to the fee', 2500], ['zero', 0], ['negative', -100], ['under 10 EGP', 999], ['over 500 EGP', 50001], ['not whole piastres', 3000.5], ['missing', undefined]]) {
    test(`S07 · a counteroffer ${name} is refused (400)`, async () => {
      const s = await env.scenario({ ahead: 0 });
      const d = await env.requestDelivery(s.customer, s.order);
      assert.equal((await counter(d, await env.courier(), amount)).status, 400);
    });
  }
  test('S07 · a counteroffer at the 500 EGP limit is allowed', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    assert.equal((await counter(d, await env.courier(), 50000)).status, 201);
  });
  test('S07 · a second offer from the same courier replaces the first', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    await counter(d, courier, 3000);
    await counter(d, courier, 3500);
    await acceptFee(d, courier);
    const offers = await pendingOffers(d.id);
    assert.equal(offers.length, 1);
    assert.equal(offers[0].amount, 2500);
  });
  test('S07 · several couriers can offer on the same job', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    for (const amount of [2600, 2700, 2800]) assert.equal((await counter(d, await env.courier(), amount)).status, 201);
    const view = await env.api(`/orders/${s.order.id}/delivery`, { as: s.customer });
    assert.deepEqual(view.body.offers.map(({ amountPiastres }) => amountPiastres), [2600, 2700, 2800]);
  });
  test('S07 · a courier with an active job cannot offer', async () => {
    const busy = await env.assigned();
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const r = await acceptFee(d, busy.courier);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'COURIER_BUSY');
  });
  test('S07 · declining an offer marks it declined and tells the courier', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    const offer = (await counter(d, courier, 4000)).body.offer;
    const r = await post(`/deliveries/${d.id}/offers/${offer.id}/decline`, s.customer);
    assert.equal(r.body.offer.state, 'declined');
    assert.equal((await env.notifications(courier.id, 'offer_declined')).length, 1);
    assert.equal((await post(`/deliveries/${d.id}/offers/${offer.id}/decline`, s.customer)).status, 409);
  });
});

describe('S07 · 4. Picking a courier and paying the fee (decision 1)', () => {
  test('S07 · accepting an offer charges its amount, then assigns that courier', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    const offer = (await counter(d, courier, 3200)).body.offer;
    const r = await pick(s, d, offer.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.delivery.status, 'assigned');
    assert.equal(r.body.delivery.courierId, courier.id);
    assert.equal(r.body.delivery.feePiastres, 3200);
    assert.equal(r.body.delivery.feeState, 'held');
    const [checkout] = await feeCheckouts(s.order.id);
    assert.equal(checkout.total, 3200);
    assert.equal(checkout.state, 'paid');
    assert.equal((await env.notifications(courier.id, 'delivery_assigned')).length, 1);
  });
  test('S07 · after assignment every other offer is closed', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offers = [];
    for (const amount of [2600, 2700, 2800]) offers.push((await counter(d, await env.courier(), amount)).body.offer);
    await pick(s, d, offers[1].id);
    const states = await env.query('SELECT id, state FROM delivery_offers WHERE delivery_id=$1', [d.id]);
    assert.deepEqual(Object.fromEntries(states.map(({ id, state }) => [id, state])), { [offers[0].id]: 'closed', [offers[1].id]: 'accepted', [offers[2].id]: 'closed' });
    const late = await pick(s, d, offers[0].id);
    assert.equal(late.status, 409);
  });
  test('S07 · a declined offer cannot be accepted', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await counter(d, await env.courier(), 4000)).body.offer;
    await post(`/deliveries/${d.id}/offers/${offer.id}/decline`, s.customer);
    assert.equal((await pick(s, d, offer.id)).status, 409);
  });
  test('S07 · an offer from a courier who just became busy cannot be accepted', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    const offer = (await acceptFee(d, courier)).body.offer;
    const other = await env.scenario({ ahead: 0 });
    const job = await env.requestDelivery(other.customer, other.order);
    const otherOffer = (await acceptFee(job, courier)).body.offer;
    assert.equal((await pick(other, job, otherOffer.id)).status, 200);
    const r = await pick(s, d, offer.id);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'COURIER_BUSY');
    assert.equal((await feeCheckouts(s.order.id)).length, 0);
  });
  test('S07 · declined payment → 402, nobody assigned, offers still open, retry works', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await acceptFee(d, await env.courier())).body.offer;
    env.payments.mode = 'failed';
    let r;
    try { r = await pick(s, d, offer.id); } finally { env.payments.mode = 'paid'; }
    assert.equal(r.status, 402);
    assert.equal(await status(d.id), 'open');
    assert.equal((await pendingOffers(d.id)).length, 1);
    assert.equal((await pick(s, d, offer.id)).status, 200);
  });
  test('S07 · paying with an empty wallet → 402, nothing charged', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await acceptFee(d, await env.courier())).body.offer;
    assert.equal((await pick(s, d, offer.id, { paymentMethod: 'wallet' })).status, 402);
    assert.equal((await env.query('SELECT * FROM wallet_entries WHERE account_id=$1', [s.customer.id])).length, 0);
  });
  test('S07 · invalid payment method → 400', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await acceptFee(d, await env.courier())).body.offer;
    assert.equal((await pick(s, d, offer.id, { paymentMethod: 'cash' })).status, 400);
    assert.equal((await pick(s, d, offer.id, { idempotencyKey: undefined })).status, 400);
  });
  test('S07 · pending payment → 202; a second acceptance meanwhile → 409; confirmed later → assigned', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const first = (await acceptFee(d, await env.courier())).body.offer;
    const second = (await counter(d, await env.courier(), 3000)).body.offer;
    env.payments.mode = 'pending';
    let r;
    try {
      r = await pick(s, d, first.id);
      assert.equal(r.status, 202);
      const other = await pick(s, d, second.id);
      assert.equal(other.status, 409);
      assert.equal(other.body.error.code, 'PAYMENT_PENDING');
    } finally { env.payments.mode = 'paid'; }
    assert.equal((await env.webhook(r.body.payment.id, 'paid', 2500)).status, 204);
    assert.equal(await status(d.id), 'assigned');
  });
  test('S07 · the courier got busy while the customer was paying → fee refunded, request stays open', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    const offer = (await acceptFee(d, courier)).body.offer;
    env.payments.mode = 'pending';
    let r;
    try { r = await pick(s, d, offer.id); } finally { env.payments.mode = 'paid'; }
    const other = await env.scenario({ ahead: 0 });
    const job = await env.requestDelivery(other.customer, other.order);
    const busyOffer = (await acceptFee(job, courier)).body.offer;
    assert.equal((await pick(other, job, busyOffer.id)).status, 200);
    await env.webhook(r.body.payment.id, 'paid', 2500);
    assert.equal(await status(d.id), 'open');
    const refunds = await env.refundsForCheckout(r.body.payment.id);
    assert.equal(refunds[0].amount, 2500);
    assert.equal((await env.notifications(s.customer.id, 'delivery_fee_refunded')).length, 1);
  });
  test('S07 · an expired request cannot be accepted', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await acceptFee(d, await env.courier())).body.offer;
    env.advance(3 * HOUR);
    try {
      assert.equal((await pick(s, d, offer.id)).status, 409);
    } finally { env.advance(-3 * HOUR); }
  });
});

describe('S07 · 5. Raising the fee', () => {
  const raise = (s, d, feePiastres) => env.api(`/deliveries/${d.id}/fee`, { method: 'PATCH', as: s.customer, body: { feePiastres } });
  test('S07 · raising the fee works', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const r = await raise(s, d, 3000);
    assert.equal(r.status, 200);
    assert.equal(r.body.delivery.feePiastres, 3000);
  });
  for (const [name, fee] of [['lowering', 2000], ['keeping the same fee', 2500], ['going above 500 EGP', 50001]]) {
    test(`S07 · ${name} is refused (400)`, async () => {
      const s = await env.scenario({ ahead: 0 });
      const d = await env.requestDelivery(s.customer, s.order);
      assert.equal((await raise(s, d, fee)).status, 400);
    });
  }
  test('S07 · changing the fee after assignment is refused (409)', async () => {
    const s = await env.assigned();
    assert.equal((await raise(s, s.delivery, 5000)).status, 409);
  });
  test('S07 · changing the fee while a fee payment is pending is refused (409)', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await acceptFee(d, await env.courier())).body.offer;
    env.payments.mode = 'pending';
    try { await pick(s, d, offer.id); } finally { env.payments.mode = 'paid'; }
    assert.equal((await raise(s, d, 5000)).status, 409);
  });
  test('S07 · only the customer can change the fee (403)', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    assert.equal((await env.api(`/deliveries/${d.id}/fee`, { method: 'PATCH', as: await env.courier(), body: { feePiastres: 3000 } })).status, 403);
  });
});

describe('S07 · 6. Expiry after 3 hours (decision 3)', () => {
  test('S07 · at 2h59 the request is still open and couriers can still offer', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    env.advance(3 * HOUR - MINUTE);
    try {
      assert.equal((await acceptFee(d, await env.courier())).status, 201);
      await env.maintenance();
      assert.equal(await status(d.id), 'open');
    } finally { env.advance(-(3 * HOUR - MINUTE)); }
  });
  test('S07 · at 3h the request closes with its offers, and the customer is notified', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    await acceptFee(d, await env.courier());
    env.advance(3 * HOUR);
    try {
      assert.equal((await acceptFee(d, await env.courier())).status, 409);
      await env.maintenance();
      assert.equal(await status(d.id), 'expired');
      assert.equal((await pendingOffers(d.id)).length, 0);
      assert.equal((await env.notifications(s.customer.id, 'delivery_expired')).length, 1);
      assert.ok(!(await env.api('/courier/jobs', { as: await env.courier() })).body.jobs.some(({ id }) => id === d.id));
      assert.equal((await request(s)).status, 201, 'the customer can post again');
    } finally { env.advance(-3 * HOUR); }
  });
});

describe('S07 · 7. Courier counts exposed for S11', () => {
  test('S07 · a new courier has 0 deliveries and 0 cancellations', async () => {
    const courier = await env.courier();
    const r = await env.api(`/couriers/${courier.id}/stats`, { as: courier });
    assert.equal(r.body.completedDeliveries, 0);
    assert.equal(r.body.cancellations, 0);
  });
  test('S07 · completed deliveries and cancellations are counted exactly once', async () => {
    const s = await env.pickedUp();
    const code = await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.customer });
    await post(`/deliveries/${s.delivery.id}/dropoff`, s.courier, { code: code.body.code });
    await post(`/deliveries/${s.delivery.id}/dropoff`, s.courier, { code: code.body.code });
    const second = await env.assigned({ scenario: await env.scenario({ ahead: 0 }) });
    await env.db.query('DELETE FROM courier_blocks WHERE courier_id=$1', [second.courier.id]);
    await post(`/deliveries/${second.delivery.id}/courier-cancel`, second.courier, { reason: 'Flat tyre' });
    assert.equal((await env.api(`/couriers/${s.courier.id}/stats`, { as: s.customer })).body.completedDeliveries, 1);
    assert.equal((await env.api(`/couriers/${second.courier.id}/stats`, { as: s.customer })).body.cancellations, 1);
  });
  test('S07 · offers show each courier\'s counts and name', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    await acceptFee(d, await env.courier());
    const [offer] = (await env.api(`/orders/${s.order.id}/delivery`, { as: s.customer })).body.offers;
    assert.deepEqual(offer.courier, { completedDeliveries: 0, cancellations: 0 });
    assert.equal(offer.courierName, 'Test Courier');
  });
  test('S07 · stats need sign-in (401) and a real courier (404)', async () => {
    const courier = await env.courier();
    assert.equal((await env.api(`/couriers/${courier.id}/stats`)).status, 401);
    assert.equal((await env.api('/couriers/nobody/stats', { as: courier })).status, 404);
  });
});

describe(`S07 · 8. Races (×${RACE_ROUNDS})`, () => {
  test('S07 · two couriers respond at once → both offers saved; customer accepts both at once → exactly one assigned', async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await env.scenario({ ahead: 0 });
      const d = await env.requestDelivery(s.customer, s.order);
      const [a, b] = await Promise.all([acceptFee(d, await env.courier()), counter(d, await env.courier(), 3000)]);
      assert.deepEqual([a.status, b.status], [201, 201]);
      const results = await Promise.all([pick(s, d, a.body.offer.id), pick(s, d, b.body.offer.id)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      const paid = (await feeCheckouts(s.order.id)).filter(({ state }) => state === 'paid');
      assert.equal(paid.length, 1, 'only one fee charged');
    }));
  });
  test('S07 · two customers accept the same courier at once → the courier gets exactly one job', async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const courier = await env.courier();
      const jobs = [];
      for (let i = 0; i < 2; i += 1) {
        const s = await env.scenario({ ahead: 0 });
        const d = await env.requestDelivery(s.customer, s.order);
        jobs.push({ s, d, offer: (await acceptFee(d, courier)).body.offer });
      }
      const results = await Promise.all(jobs.map(({ s, d, offer }) => pick(s, d, offer.id)));
      assert.equal(results.filter((r) => r.status === 200).length, 1);
      assert.equal((await env.one("SELECT count(*)::int AS n FROM deliveries WHERE courier_id=$1 AND status='assigned'", [courier.id])).n, 1);
      const charged = (await env.query("SELECT * FROM checkouts WHERE purpose='delivery_fee' AND account_id = ANY($1) AND state='paid'", [jobs.map(({ s }) => s.customer.id)]));
      const refunded = await env.query('SELECT * FROM refunds WHERE checkout_id = ANY($1)', [charged.map(({ id }) => id)]);
      assert.equal(charged.length - refunded.length, 1, 'only the winning fee is kept');
    }));
  });
  test('S07 · the order is cancelled while the customer accepts a courier → one clean outcome', async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await env.scenario({ ahead: 3 });
      const d = await env.requestDelivery(s.customer, s.order);
      const offer = (await acceptFee(d, await env.courier())).body.offer;
      const [cancelled, picked] = await Promise.all([post(`/orders/${s.order.id}/cancel`, s.customer), pick(s, d, offer.id)]);
      const order = await env.one('SELECT status FROM orders WHERE id=$1', [s.order.id]);
      const delivery = await env.one('SELECT status FROM deliveries WHERE id=$1', [d.id]);
      if (cancelled.status === 200) {
        assert.equal(order.status, 'cancelled');
        assert.notEqual(delivery.status, 'assigned');
        const kept = (await feeCheckouts(s.order.id)).filter(({ state }) => state === 'paid');
        for (const checkout of kept) assert.equal((await env.refundsForCheckout(checkout.id)).length, 1, 'a fee paid for a cancelled order is refunded');
      } else {
        assert.equal(picked.status, 200, JSON.stringify(env.errors));
        assert.equal(cancelled.body.error.code, 'COURIER_ASSIGNED', JSON.stringify(env.errors));
        assert.equal(order.status, 'queued');
        assert.equal(delivery.status, 'assigned');
      }
    }));
  });
});

describe('S07 · 9. Money', () => {
  test('S07 · fees are exact piastres (25.51 EGP stays 2551)', async () => {
    const s = await env.assigned({ fee: 2551 });
    assert.equal(s.delivery.feePiastres, 2551);
    assert.equal((await feeCheckouts(s.order.id))[0].total, 2551);
  });
  test('S07 · the same acceptance sent twice → charged once', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = (await acceptFee(d, await env.courier())).body.offer;
    const key = randomUUID();
    const before = env.payments.chargedCheckouts.length;
    const results = await Promise.all([pick(s, d, offer.id, { idempotencyKey: key }), pick(s, d, offer.id, { idempotencyKey: key })]);
    assert.ok(results.every(({ status: code }) => code === 200), JSON.stringify(results.map(({ body }) => body)));
    const checkouts = await feeCheckouts(s.order.id);
    assert.equal(checkouts.length, 1);
    // The provider may be asked twice, but always with the same checkout ID as its idempotency key.
    assert.deepEqual([...new Set(env.payments.chargedCheckouts.slice(before))], [checkouts[0].id]);
    assert.equal((await env.query("SELECT * FROM payment_events WHERE checkout_id=$1 AND outcome='paid'", [checkouts[0].id])).length, 1);
  });
  test('S07 · reusing a payment key for another offer → 409', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const a = (await acceptFee(d, await env.courier())).body.offer;
    const b = (await counter(d, await env.courier(), 3000)).body.offer;
    env.payments.mode = 'failed';
    const key = randomUUID();
    try { await pick(s, d, a.id, { idempotencyKey: key }); } finally { env.payments.mode = 'paid'; }
    assert.equal((await pick(s, d, b.id, { idempotencyKey: key })).status, 409);
  });
  test('S07 · paying the delivery fee from wallet credit works', async () => {
    const s = await env.scenario({ ahead: 3 });
    await post(`/orders/${s.order.id}/edit`, s.customer, { lines: [{ itemId: 'burger', qty: 1 }], refundDestination: 'wallet', idempotencyKey: randomUUID() });
    const r = await env.assigned({ scenario: s, method: 'wallet' });
    assert.equal(r.delivery.status, 'assigned');
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 15000 - 2500);
  });
});
