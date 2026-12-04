/** S08 · Delivery tracking, cancellation and problems. */
import { after, before, describe, test } from 'node:test';
import { assert, DAY, HOUR, MINUTE, randomUUID, RACE_ROUNDS, setup } from './helpers.js';

let env;
before(async () => { env = await setup('s08'); });
after(async () => { await env?.close(); });

const post = (path, as, body = {}) => env.api(path, { method: 'POST', as, body });
const customerCancel = (s, body = {}) => post(`/deliveries/${s.delivery.id}/cancel`, s.customer, { reason: 'Plans changed', confirmFee: true, ...body });
const courierCancel = (s, as = s.courier, body = {}) => post(`/deliveries/${s.delivery.id}/courier-cancel`, as, { reason: 'Emergency', ...body });
const status = async (id) => (await env.one('SELECT status FROM deliveries WHERE id=$1', [id])).status;
const earnings = async (user) => (await env.wallet(user)).balance.withdrawablePiastres;
const refundSum = async (orderId) => (await env.refundsForOrder(orderId)).reduce((sum, r) => sum + r.amount, 0);
const feeRefunds = async (s) => env.query(
  "SELECT r.* FROM refunds r JOIN checkouts c ON c.id=r.checkout_id WHERE c.purpose='delivery_fee' AND c.target_order_id=$1", [s.order.id]);
const deliver = async (s) => {
  const code = await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.customer });
  return post(`/deliveries/${s.delivery.id}/dropoff`, s.courier, { code: code.body.code });
};

describe('S08 · 1. Stages happen in order', () => {
  test('S08 · stages go assigned → picked_up → delivered with times recorded', async () => {
    const s = await env.pickedUp();
    let view = (await env.api(`/deliveries/${s.delivery.id}`, { as: s.customer })).body.delivery;
    assert.equal(view.status, 'picked_up');
    assert.ok(view.assignedAt && view.pickedUpAt && !view.deliveredAt);
    assert.equal((await deliver(s)).status, 200);
    view = (await env.api(`/deliveries/${s.delivery.id}`, { as: s.customer })).body.delivery;
    assert.equal(view.status, 'delivered');
    assert.ok(view.deliveredAt >= view.pickedUpAt && view.pickedUpAt >= view.assignedAt);
  });
  test('S08 · delivered before pickup is impossible', async () => {
    const s = await env.assigned();
    const r = await deliver(s);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'NOT_PICKED_UP');
  });
  test('S08 · pickup before the food is Ready is impossible', async () => {
    const s = await env.assigned({ ahead: 2 });
    const code = await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier });
    const r = await post(`/outlets/${s.outlet.id}/handoffs/scan`, s.outlet.staff, { code: code.body.code });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'NOT_READY');
  });
  test('S08 · nothing can change after delivery', async () => {
    const s = await env.pickedUp();
    await deliver(s);
    assert.equal((await courierCancel(s)).status, 409);
    assert.equal((await customerCancel(s)).status, 409);
    assert.equal((await post(`/deliveries/${s.delivery.id}/problem`, s.customer, { reason: 'late' })).status, 409);
    assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.courier, { lat: 30, lng: 31 })).status, 409);
    assert.equal(await status(s.delivery.id), 'delivered');
  });
});

describe('S08 · 2. Who can see tracking', () => {
  test('S08 · customer and assigned courier can see tracking', async () => {
    const s = await env.assigned();
    assert.equal((await env.api(`/deliveries/${s.delivery.id}`, { as: s.customer })).status, 200);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}`, { as: s.courier })).status, 200);
  });
  test('S08 · other customers, other couriers and staff get 403; signed-out gets 401', async () => {
    const s = await env.assigned();
    for (const other of [await env.customer(), await env.courier(), s.outlet.staff]) {
      assert.equal((await env.api(`/deliveries/${s.delivery.id}`, { as: other })).status, 403);
    }
    assert.equal((await env.api(`/deliveries/${s.delivery.id}`)).status, 401);
    assert.equal((await env.api('/deliveries/missing', { as: s.customer })).status, 404);
  });
  test('S08 · phone numbers are shown to each side only during the active delivery', async () => {
    const s = await env.assigned();
    const forCustomer = (await env.api(`/deliveries/${s.delivery.id}`, { as: s.customer })).body.delivery.contact;
    const forCourier = (await env.api(`/deliveries/${s.delivery.id}`, { as: s.courier })).body.delivery.contact;
    assert.equal(forCustomer.phone, s.courier.phone);
    assert.equal(forCourier.phone, s.customer.phone);
    assert.equal((await customerCancel(s)).status, 200);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}`, { as: s.customer })).body.delivery.contact, null);
  });
  test('S08 · no phone number before a courier is assigned', async () => {
    const s = await env.scenario({ ahead: 0 });
    await env.requestDelivery(s.customer, s.order);
    const view = await env.api(`/orders/${s.order.id}/delivery`, { as: s.customer });
    assert.equal(view.body.delivery.contact, null);
  });
  test('S08 · no phone number after delivery', async () => {
    const s = await env.pickedUp();
    await deliver(s);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}`, { as: s.courier })).body.delivery.contact, null);
  });
});

describe('S08 · 3. Customer cancels (decision 1: the courier is paid in full after assignment)', () => {
  test('S08 · cancelling an open request costs nothing', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const r = await post(`/deliveries/${d.id}/cancel`, s.customer, { reason: 'I will pick it up' });
    assert.equal(r.status, 200);
    assert.equal(r.body.delivery.status, 'cancelled');
    assert.equal((await env.query("SELECT * FROM checkouts WHERE purpose='delivery_fee' AND target_order_id=$1", [s.order.id])).length, 0);
    assert.equal((await env.one('SELECT status FROM orders WHERE id=$1', [s.order.id])).status, 'preparing', 'the food stays for self-pickup');
  });
  test('S08 · after assignment the warning step is required (409 with the fee amount)', async () => {
    const s = await env.assigned({ fee: 2550 });
    const r = await customerCancel(s, { confirmFee: undefined });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'CONFIRMATION_REQUIRED');
    assert.match(r.body.error.message, /25\.50 EGP/);
    assert.equal(await status(s.delivery.id), 'assigned');
    assert.equal(await earnings(s.courier), 0);
  });
  test('S08 · confirmed cancel after assignment pays the courier their full share, no fee refund', async () => {
    const s = await env.assigned({ fee: 2500 });
    const r = await customerCancel(s);
    assert.equal(r.status, 200);
    assert.equal(r.body.delivery.status, 'cancelled');
    assert.equal(await earnings(s.courier), 2375);
    assert.equal((await feeRefunds(s)).length, 0);
    assert.equal((await env.one("SELECT amount FROM wallet_entries WHERE kind='commission' AND delivery_id=$1", [s.delivery.id])).amount, 125);
    assert.equal((await env.notifications(s.courier.id, 'delivery_cancelled')).length, 1);
    assert.equal((await env.one('SELECT status FROM orders WHERE id=$1', [s.order.id])).status, 'preparing');
  });
  test('S08 · cancelling the whole order (3+ ahead) refunds the food and still pays the courier', async () => {
    const s = await env.assigned({ ahead: 3 });
    const r = await customerCancel(s, { scope: 'order' });
    assert.equal(r.status, 200);
    assert.equal((await env.one('SELECT status FROM orders WHERE id=$1', [s.order.id])).status, 'cancelled');
    assert.equal(await refundSum(s.order.id), 30000);
    assert.equal(await earnings(s.courier), 2375);
  });
  test('S08 · cancelling the whole order with only 2 ahead is refused and nothing changes', async () => {
    const s = await env.assigned({ ahead: 2 });
    const r = await customerCancel(s, { scope: 'order' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'EDIT_LOCKED');
    assert.equal(await status(s.delivery.id), 'assigned');
    assert.equal(await earnings(s.courier), 0);
    assert.equal(await refundSum(s.order.id), 0);
  });
  test('S08 · whole-order cancel can refund the food to the wallet', async () => {
    const s = await env.assigned({ ahead: 3 });
    await customerCancel(s, { scope: 'order', refundDestination: 'wallet' });
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 30000);
  });
  test('S08 · after pickup the customer cannot cancel', async () => {
    const s = await env.pickedUp();
    const r = await customerCancel(s);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'ALREADY_PICKED_UP');
  });
  test('S08 · cancelling twice at the same instant pays the courier once', async () => {
    const s = await env.assigned();
    const results = await Promise.all([customerCancel(s), customerCancel(s)]);
    assert.deepEqual(results.map(({ status: code }) => code).sort(), [200, 409]);
    assert.equal(await earnings(s.courier), 2375);
  });
  for (const [name, body, code] of [['a missing reason', { reason: undefined }, 400], ['an unknown scope', { scope: 'everything' }, 400], ['an unknown refund destination', { refundDestination: 'bank' }, 400]]) {
    test(`S08 · customer cancel with ${name} → ${code}`, async () => {
      const s = await env.assigned();
      assert.equal((await customerCancel(s, body)).status, code);
    });
  }
  test('S08 · only the delivery\'s customer can cancel it (403)', async () => {
    const s = await env.assigned();
    assert.equal((await post(`/deliveries/${s.delivery.id}/cancel`, await env.customer(), { reason: 'x', confirmFee: true })).status, 403);
  });
});

describe('S08 · 4. Courier cancels (decision 2)', () => {
  test('S08 · BE-70 · courier cancels before pickup → customer\'s fee refunded, courier not paid', async () => {
    const s = await env.assigned({ fee: 3000 });
    const r = await courierCancel(s);
    assert.equal(r.status, 200);
    assert.equal(r.body.delivery.status, 'courier_cancelled');
    const refunds = await feeRefunds(s);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount, 3000);
    assert.equal(await earnings(s.courier), 0);
    assert.equal((await env.notifications(s.customer.id, 'courier_cancelled')).length, 1);
  });
  test('S08 · BE-70 · courier cannot cancel after pickup', async () => {
    const s = await env.pickedUp();
    const r = await courierCancel(s);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'ALREADY_PICKED_UP');
  });
  test('S08 · BE-70 · another courier cannot cancel the job (403)', async () => {
    const s = await env.assigned();
    assert.equal((await courierCancel(s, await env.courier())).status, 403);
  });
  test('S08 · BE-70 · courier cancel needs a reason (400)', async () => {
    const s = await env.assigned();
    assert.equal((await courierCancel(s, s.courier, { reason: ' ' })).status, 400);
  });
  test('S08 · the cancellation count goes up by exactly one', async () => {
    const s = await env.assigned();
    await courierCancel(s);
    await courierCancel(s);
    assert.equal((await env.api(`/couriers/${s.courier.id}/stats`, { as: s.courier })).body.cancellations, 1);
  });
  const cancelJob = async (courier) => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    const offer = await post(`/deliveries/${d.id}/accept`, courier);
    if (offer.status !== 201) return offer;
    await post(`/deliveries/${d.id}/offers/${offer.body.offer.id}/accept`, s.customer, { paymentMethod: 'card', idempotencyKey: randomUUID() });
    return courierCancel({ delivery: d }, courier);
  };
  test('S08 · 3 cancellations in 7 days → blocked from new jobs for 24 hours, then allowed again', async () => {
    const courier = await env.courier();
    for (let i = 0; i < 2; i += 1) assert.equal((await cancelJob(courier)).status, 200);
    const third = await cancelJob(courier);
    assert.equal(third.status, 200);
    assert.ok(third.body.blockedUntil);
    const blocked = await cancelJob(courier);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'COURIER_BLOCKED');
    env.advance(24 * HOUR - MINUTE);
    try {
      assert.equal((await cancelJob(courier)).status, 403, 'still blocked at 23h59');
      env.advance(MINUTE);
      const s = await env.scenario({ ahead: 0 });
      const d = await env.requestDelivery(s.customer, s.order);
      assert.equal((await post(`/deliveries/${d.id}/accept`, courier)).status, 201, 'allowed again after 24h');
    } finally { env.advance(-24 * HOUR); }
  });
  test('S08 · cancellations older than 7 days do not count toward the block', async () => {
    const courier = await env.courier();
    assert.equal((await cancelJob(courier)).status, 200);
    assert.equal((await cancelJob(courier)).status, 200);
    env.advance(7 * DAY + MINUTE);
    try {
      const third = await cancelJob(courier);
      assert.equal(third.status, 200);
      assert.equal(third.body.blockedUntil, null);
    } finally { env.advance(-(7 * DAY + MINUTE)); }
  });
  test('S08 · after a courier cancel the customer can post again and a new courier gets new codes', async () => {
    const s = await env.assigned();
    const oldCode = await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier });
    await courierCancel(s);
    const again = await env.assigned({ scenario: s });
    assert.notEqual(again.delivery.id, s.delivery.id);
    await env.makeReady(s.outlet, s.order.id);
    assert.equal((await post(`/outlets/${s.outlet.id}/handoffs/scan`, s.outlet.staff, { code: oldCode.body.code })).status, 400, 'the old code is dead');
    const newCode = await env.api(`/deliveries/${again.delivery.id}/pickup-code`, { as: again.courier });
    assert.equal((await post(`/outlets/${s.outlet.id}/handoffs/scan`, s.outlet.staff, { code: newCode.body.code })).status, 200);
  });
});

describe('S08 · 5. Records (BE-73) and dead codes and offers (BE-71)', () => {
  test('S08 · BE-73 · every cancellation records who, role, scope, stage, reason and time', async () => {
    const a = await env.assigned();
    await courierCancel(a, a.courier, { reason: 'Bike broke' });
    const b = await env.assigned({ ahead: 3 });
    await customerCancel(b, { scope: 'order', reason: 'Not hungry' });
    const rows = await env.query('SELECT * FROM delivery_cancellations WHERE delivery_id = ANY($1) ORDER BY id', [[a.delivery.id, b.delivery.id]]);
    assert.deepEqual(rows.map(({ actor_id: actor, actor_role: role, scope, stage, reason }) => [actor, role, scope, stage, reason]), [
      [a.courier.id, 'courier', 'delivery', 'assigned', 'Bike broke'],
      [b.customer.id, 'customer', 'order', 'assigned', 'Not hungry'],
    ]);
    assert.ok(rows.every(({ created_at: at }) => at instanceof Date));
  });
  test('S08 · BE-71 · a cancel kills the old pickup and drop-off codes', async () => {
    const s = await env.assigned();
    await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier });
    await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.customer });
    assert.equal((await env.query('SELECT * FROM handoff_codes WHERE delivery_id=$1', [s.delivery.id])).length, 2);
    await customerCancel(s);
    assert.equal((await env.query('SELECT * FROM handoff_codes WHERE delivery_id=$1', [s.delivery.id])).length, 0);
  });
  test('S08 · BE-71 · a cancel closes all pending offers', async () => {
    const s = await env.scenario({ ahead: 0 });
    const d = await env.requestDelivery(s.customer, s.order);
    for (const amount of [2600, 2700]) await post(`/deliveries/${d.id}/counteroffers`, await env.courier(), { amountPiastres: amount });
    await post(`/deliveries/${d.id}/cancel`, s.customer, { reason: 'x' });
    assert.equal((await env.query("SELECT * FROM delivery_offers WHERE delivery_id=$1 AND state='pending'", [d.id])).length, 0);
  });
});

describe('S08 · 6. Problems after pickup (decision 3)', () => {
  test('S08 · BE-72 · the customer reports a problem → money frozen, shown as pending to the courier', async () => {
    const s = await env.pickedUp({ fee: 2000 });
    const r = await post(`/deliveries/${s.delivery.id}/problem`, s.customer, { reason: 'Courier not answering' });
    assert.equal(r.status, 200);
    assert.equal(r.body.delivery.status, 'problem');
    assert.equal(r.body.delivery.feeState, 'frozen');
    const wallet = await env.wallet(s.courier);
    assert.equal(wallet.balance.pendingPiastres, 1900);
    assert.equal(wallet.balance.withdrawablePiastres, 0);
  });
  test('S08 · BE-72 · the courier can report a problem too', async () => {
    const s = await env.pickedUp();
    assert.equal((await post(`/deliveries/${s.delivery.id}/problem`, s.courier, { reason: 'Wrong building' })).status, 200);
  });
  test('S08 · BE-72 · before pickup, reporting a problem is refused (use cancel)', async () => {
    const s = await env.assigned();
    const r = await post(`/deliveries/${s.delivery.id}/problem`, s.customer, { reason: 'x' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'USE_CANCEL');
  });
  test('S08 · BE-72 · strangers cannot report problems (403) and a reason is required (400)', async () => {
    const s = await env.pickedUp();
    assert.equal((await post(`/deliveries/${s.delivery.id}/problem`, await env.customer(), { reason: 'x' })).status, 403);
    assert.equal((await post(`/deliveries/${s.delivery.id}/problem`, s.customer, {})).status, 400);
  });
  const disputed = async (fee = 2500) => {
    const s = await env.pickedUp({ fee });
    await post(`/deliveries/${s.delivery.id}/problem`, s.customer, { reason: 'Never arrived' });
    return { ...s, admin: await env.admin() };
  };
  const resolve = (s, outcome, as = s.admin) => post(`/admin/deliveries/${s.delivery.id}/resolve`, as, { outcome, note: 'Checked the GPS' });
  test('S08 · BE-72 · admin decides "refund customer" → fee and food refunded once, courier unpaid', async () => {
    const s = await disputed();
    assert.equal((await resolve(s, 'refund_customer')).status, 200);
    assert.equal((await feeRefunds(s))[0].amount, 2500);
    assert.equal(await refundSum(s.order.id), 30000);
    assert.equal(await earnings(s.courier), 0);
    assert.equal((await env.one('SELECT status, fee_state FROM deliveries WHERE id=$1', [s.delivery.id])).fee_state, 'settled');
  });
  test('S08 · BE-72 · admin decides "pay courier" → courier gets exactly 95%, no refunds', async () => {
    const s = await disputed();
    assert.equal((await resolve(s, 'pay_courier')).status, 200);
    assert.equal(await earnings(s.courier), 2375);
    assert.equal((await feeRefunds(s)).length, 0);
  });
  test('S08 · BE-72 · admin decides "split" with exact piastres (fee 25.51 EGP)', async () => {
    const s = await disputed(2551);
    assert.equal((await resolve(s, 'split')).status, 200);
    assert.equal((await feeRefunds(s))[0].amount, 1275);
    assert.equal(await earnings(s.courier), 1212);
    const commission = await env.one("SELECT amount FROM wallet_entries WHERE kind='commission' AND delivery_id=$1", [s.delivery.id]);
    assert.equal(1275 + 1212 + commission.amount, 2551);
  });
  test('S08 · BE-72 · only admins decide (403); deciding twice → 409; an unknown outcome → 400', async () => {
    const s = await disputed();
    assert.equal((await resolve(s, 'pay_courier', s.customer)).status, 403);
    assert.equal((await resolve(s, 'pay_courier', s.courier)).status, 403);
    assert.equal((await resolve(s, 'give_everyone_money')).status, 400);
    assert.equal((await resolve(s, 'pay_courier')).status, 200);
    assert.equal((await resolve(s, 'refund_customer')).status, 409);
    assert.equal(await earnings(s.courier), 2375);
  });
  test('S08 · BE-72 · two admin decisions at the same instant → money moves once', async () => {
    const s = await disputed();
    const results = await Promise.all([resolve(s, 'pay_courier'), resolve(s, 'pay_courier')]);
    assert.deepEqual(results.map(({ status: code }) => code).sort(), [200, 409]);
    assert.equal(await earnings(s.courier), 2375);
  });
  test('S08 · BE-72 · resolving a delivery without a problem → 409', async () => {
    const s = await env.pickedUp();
    assert.equal((await resolve({ ...s, admin: await env.admin() }, 'pay_courier')).status, 409);
  });
  test('S08 · BE-72 · open problems are listed for admins only', async () => {
    const s = await disputed();
    const list = await env.api('/admin/deliveries/problems', { as: s.admin });
    assert.ok(list.body.deliveries.some(({ id }) => id === s.delivery.id));
    assert.equal((await env.api('/admin/deliveries/problems', { as: s.customer })).status, 403);
  });
  test('S08 · BE-72 · auto-flag: not delivered at 1h59 after pickup → still fine; at 2h → problem', async () => {
    const s = await env.pickedUp();
    env.advance(2 * HOUR - MINUTE);
    try {
      await env.maintenance();
      assert.equal(await status(s.delivery.id), 'picked_up');
      env.advance(MINUTE);
      await env.maintenance();
      assert.equal(await status(s.delivery.id), 'problem');
      assert.equal((await env.notifications(s.customer.id, 'delivery_problem')).length, 1);
    } finally { env.advance(-2 * HOUR); }
  });
  test('S08 · BE-72 · a courier who never picks up within 3h of Ready → problem for the admin', async () => {
    const s = await env.assigned();
    await env.makeReady(s.outlet, s.order.id);
    env.advance(3 * HOUR);
    try {
      await env.maintenance();
      assert.equal(await status(s.delivery.id), 'problem');
    } finally { env.advance(-3 * HOUR); }
  });
});

describe(`S08 · 7. Races (×${RACE_ROUNDS})`, () => {
  test('S08 · courier cancel vs pickup scan at the same instant → exactly one happens', async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await env.assigned();
      await env.makeReady(s.outlet, s.order.id);
      const code = await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier });
      const [cancelled, scanned] = await Promise.all([courierCancel(s), post(`/outlets/${s.outlet.id}/handoffs/scan`, s.outlet.staff, { code: code.body.code })]);
      assert.equal([cancelled.status, scanned.status].filter((code) => code === 200).length, 1, JSON.stringify([cancelled.body, scanned.body, env.errors]));
      const final = await status(s.delivery.id);
      assert.equal(final, cancelled.status === 200 ? 'courier_cancelled' : 'picked_up');
      assert.equal((await feeRefunds(s)).length, cancelled.status === 200 ? 1 : 0);
    }));
  });
  test('S08 · customer and courier cancel at the same instant → one outcome, money moves once', async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await env.assigned();
      const [byCustomer, byCourier] = await Promise.all([customerCancel(s), courierCancel(s)]);
      assert.equal([byCustomer.status, byCourier.status].filter((code) => code === 200).length, 1);
      const paid = await earnings(s.courier);
      const refunded = (await feeRefunds(s)).length;
      if (byCustomer.status === 200) assert.deepEqual([paid, refunded], [2375, 0]);
      else assert.deepEqual([paid, refunded], [0, 1]);
    }));
  });
});

describe('S08 · 8. Live location (decision 4)', () => {
  test('S08 · the assigned courier sends location; the customer sees the latest point', async () => {
    const s = await env.assigned();
    assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.courier, { lat: 30.02, lng: 31.5 })).status, 201);
    env.advance(15_000);
    try {
      assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.courier, { lat: 30.021, lng: 31.501 })).status, 201);
    } finally { env.advance(-15_000); }
    const r = await env.api(`/deliveries/${s.delivery.id}/location`, { as: s.customer });
    assert.deepEqual([r.body.location.lat, r.body.location.lng], [30.021, 31.501]);
  });
  test('S08 · nobody else can send or read it (403)', async () => {
    const s = await env.assigned();
    assert.equal((await post(`/deliveries/${s.delivery.id}/location`, await env.courier(), { lat: 30, lng: 31 })).status, 403);
    assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.customer, { lat: 30, lng: 31 })).status, 403);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/location`, { as: await env.customer() })).status, 403);
  });
  test('S08 · the courier cannot see the customer location outside a no-show meeting (403)', async () => {
    const s = await env.assigned();
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/location`, { as: s.courier })).status, 403);
  });
  for (const [name, body] of [['latitude above 90', { lat: 91, lng: 31 }], ['longitude below -180', { lat: 30, lng: -181 }], ['text coordinates', { lat: '30', lng: '31' }], ['missing coordinates', {}], ['NaN-like values', { lat: null, lng: 31 }]]) {
    test(`S08 · invalid location (${name}) → 400`, async () => {
      const s = await env.assigned();
      assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.courier, body)).status, 400);
    });
  }
  test('S08 · sending and reading stop once the delivery ends (409)', async () => {
    const s = await env.assigned();
    await customerCancel(s);
    assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.courier, { lat: 30, lng: 31 })).status, 409);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/location`, { as: s.customer })).status, 409);
  });
  test('S08 · location data is deleted after 30 days, except for deliveries under dispute', async () => {
    const plain = await env.pickedUp();
    await post(`/deliveries/${plain.delivery.id}/location`, plain.courier, { lat: 30, lng: 31 });
    await deliver(plain);
    const disputed = await env.pickedUp();
    await post(`/deliveries/${disputed.delivery.id}/location`, disputed.courier, { lat: 30, lng: 31 });
    await post(`/deliveries/${disputed.delivery.id}/problem`, disputed.customer, { reason: 'Never came' });
    const count = async (id) => (await env.one('SELECT count(*)::int AS n FROM delivery_locations WHERE delivery_id=$1', [id])).n;
    env.advance(29 * DAY);
    try {
      await env.maintenance();
      assert.equal(await count(plain.delivery.id), 1, 'kept before 30 days');
      env.advance(DAY + MINUTE);
      await env.maintenance();
      assert.equal(await count(plain.delivery.id), 0, 'deleted after 30 days');
      assert.equal(await count(disputed.delivery.id), 1, 'kept while the dispute is open');
    } finally { env.advance(-(30 * DAY + MINUTE)); }
  });
});
