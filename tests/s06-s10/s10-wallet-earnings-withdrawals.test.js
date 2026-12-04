/** S10 · Wallet ledger, courier earnings, refunds to wallet and withdrawals. */
import { after, before, describe, test } from 'node:test';
import { splitFee } from '../../server/wallet.js';
import { assert, HOUR, randomUUID, RACE_ROUNDS, setup } from './helpers.js';

let env;
before(async () => { env = await setup('s10'); });
after(async () => { await env?.close(); });

const post = (path, as, body = {}) => env.api(path, { method: 'POST', as, body });
const ledgerSum = async (id) => (await env.one('SELECT COALESCE(sum(amount),0)::int AS total FROM wallet_entries WHERE account_id=$1', [id])).total;
const withdraw = (user, amountPiastres, idempotencyKey = randomUUID()) => post('/wallet/withdrawals', user, { amountPiastres, idempotencyKey });
const deliver = async (s) => {
  const code = await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.customer });
  return post(`/deliveries/${s.delivery.id}/dropoff`, s.courier, { code: code.body.code });
};
/** A courier who has earned `deliveries` × 95% of `fee`. */
const earner = async ({ fee = 10000, deliveries = 1 } = {}) => {
  const courier = await env.courier();
  for (let i = 0; i < deliveries; i += 1) {
    const scenario = await env.scenario({ ahead: 0 });
    const s = await env.pickedUp({ scenario, fee });
    s.courier = courier;
    await env.db.query('UPDATE deliveries SET courier_id=$2 WHERE id=$1', [s.delivery.id, courier.id]);
    assert.equal((await deliver(s)).status, 200);
  }
  return courier;
};
/** A customer with `amount` of spend-only refund credit. */
const creditedCustomer = async () => {
  const s = await env.scenario({ ahead: 3 });
  assert.equal((await post(`/orders/${s.order.id}/cancel`, s.customer, { refundDestination: 'wallet' })).status, 200);
  return s.customer;
};

describe('S10 · 1. Balance is the sum of the ledger (BE-74, BE-75)', () => {
  test('BE-74 · the shown balance always equals the sum of the ledger lines', async () => {
    const courier = await earner({ deliveries: 2 });
    await withdraw(courier, 5000);
    const wallet = await env.wallet(courier);
    assert.equal(wallet.balance.totalPiastres, await ledgerSum(courier.id));
    assert.equal(wallet.balance.totalPiastres, 2 * 9500 - 5000);
    assert.equal(wallet.entries.reduce((sum, e) => sum + e.amountPiastres, 0), wallet.balance.totalPiastres);
  });
  test('BE-75 · the 95/5 split never loses a piastre (every fee from 10 to 500 EGP)', () => {
    for (let fee = 1000; fee <= 50000; fee += 1) {
      const { courier, commission } = splitFee(fee);
      assert.ok(Number.isInteger(courier) && Number.isInteger(commission));
      assert.equal(courier + commission, fee);
      assert.ok(commission >= 0.05 * fee - 1 && commission <= 0.05 * fee + 1);
    }
  });
  test('BE-75 · a 25.50 EGP fee pays the courier 24.22 and the app 1.28 exactly', async () => {
    const courier = await earner({ fee: 2550 });
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 2422);
    const [commission] = await env.query("SELECT amount FROM wallet_entries WHERE kind='commission' AND delivery_id IN (SELECT id FROM deliveries WHERE courier_id=$1)", [courier.id]);
    assert.equal(commission.amount, 128);
  });
  test('BE-74 · a new user has a zero balance and no lines', async () => {
    const wallet = await env.wallet(await env.customer());
    assert.deepEqual(wallet.balance, { totalPiastres: 0, withdrawablePiastres: 0, creditPiastres: 0, pendingPiastres: 0 });
    assert.deepEqual(wallet.entries, []);
  });
  test('BE-74 · no balance is ever negative across all accounts', async () => {
    const rows = await env.query("SELECT account_id, bucket, sum(amount)::int AS total FROM wallet_entries WHERE account_id IS NOT NULL GROUP BY account_id, bucket HAVING sum(amount) < 0");
    assert.deepEqual(rows, []);
  });
});

describe('S10 · 2. Courier earnings (BE-76)', () => {
  test('BE-76 · a delivery pays the courier exactly once even if triggered twice', async () => {
    const s = await env.pickedUp({ fee: 3000 });
    const code = (await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.customer })).body.code;
    await Promise.all([post(`/deliveries/${s.delivery.id}/dropoff`, s.courier, { code }), post(`/deliveries/${s.delivery.id}/dropoff`, s.courier, { code })]);
    const { payCourier } = await import('../../server/wallet.js');
    const client = await env.db.connect();
    try {
      assert.equal(await payCourier(client, { courierId: s.courier.id, fee: 3000, kind: 'earning', orderId: s.order.id, deliveryId: s.delivery.id }), 0);
    } finally { client.release(); }
    assert.equal((await env.wallet(s.courier)).balance.withdrawablePiastres, 2850);
    assert.equal((await env.query("SELECT * FROM wallet_entries WHERE delivery_id=$1 AND account_id=$2", [s.delivery.id, s.courier.id])).length, 1);
  });
  test('BE-76 · a confirmed no-show pays once', async () => {
    const s = await env.pickedUp({ fee: 2000 });
    await post(`/deliveries/${s.delivery.id}/arrived`, s.courier, await env.destinationPoint(s.delivery.id));
    env.advance(10 * 60_000);
    try {
      await post(`/deliveries/${s.delivery.id}/no-show`, s.courier, await env.destinationPoint(s.delivery.id));
      await post(`/deliveries/${s.delivery.id}/no-show/respond`, s.customer, { present: false });
      await env.maintenance();
    } finally { env.clock.offset = 0; }
    const wallet = await env.wallet(s.courier);
    assert.equal(wallet.balance.withdrawablePiastres, 1900);
    assert.equal(wallet.entries[0].kind, 'no_show_pay');
  });
  test('BE-76 · a customer cancel after assignment pays the courier once', async () => {
    const s = await env.assigned({ fee: 2000 });
    await Promise.all([1, 2].map(() => post(`/deliveries/${s.delivery.id}/cancel`, s.customer, { reason: 'x', confirmFee: true })));
    const wallet = await env.wallet(s.courier);
    assert.equal(wallet.balance.withdrawablePiastres, 1900);
    assert.equal(wallet.entries[0].kind, 'cancellation_pay');
  });
  test('BE-76 · a courier cancel pays nothing', async () => {
    const s = await env.assigned();
    await post(`/deliveries/${s.delivery.id}/courier-cancel`, s.courier, { reason: 'x' });
    assert.equal((await env.wallet(s.courier)).balance.totalPiastres, 0);
  });
  test('BE-76 · disputed money shows as pending, then lands after the admin decides', async () => {
    const s = await env.pickedUp({ fee: 2000 });
    await post(`/deliveries/${s.delivery.id}/problem`, s.courier, { reason: 'Customer unreachable' });
    let wallet = await env.wallet(s.courier);
    assert.deepEqual([wallet.balance.pendingPiastres, wallet.balance.withdrawablePiastres], [1900, 0]);
    assert.equal((await withdraw(s.courier, 5000)).status, 409, 'frozen money cannot be withdrawn');
    await post(`/admin/deliveries/${s.delivery.id}/resolve`, await env.admin(), { outcome: 'pay_courier' });
    wallet = await env.wallet(s.courier);
    assert.deepEqual([wallet.balance.pendingPiastres, wallet.balance.withdrawablePiastres], [0, 1900]);
  });
});

describe('S10 · 3. Paying with the wallet', () => {
  test('S10 · enough credit → the order is paid from the wallet', async () => {
    const customer = await creditedCustomer();
    const outlet = await env.outlet();
    await env.order(customer, outlet, [{ itemId: 'burger', qty: 1 }], 'wallet');
    assert.equal((await env.wallet(customer)).balance.creditPiastres, 30000 - 15000);
  });
  test('S10 · not enough → 402 and nothing is charged', async () => {
    const customer = await creditedCustomer();
    const outlet = await env.outlet();
    const r = await post('/orders', customer, { outletId: outlet.id, lines: [{ itemId: 'burger', qty: 3 }], paymentMethod: 'wallet', idempotencyKey: randomUUID() });
    assert.equal(r.status, 402);
    assert.equal((await env.wallet(customer)).balance.creditPiastres, 30000);
  });
  test('S10 · exactly the whole balance can be spent', async () => {
    const customer = await creditedCustomer();
    const outlet = await env.outlet();
    await env.order(customer, outlet, [{ itemId: 'burger', qty: 2 }], 'wallet');
    assert.equal((await env.wallet(customer)).balance.totalPiastres, 0);
  });
  test(`S10 · ${RACE_ROUNDS} payments at once with money for one → exactly one succeeds, never negative`, async () => {
    const customer = await creditedCustomer();
    const outlets = await Promise.all(Array.from({ length: RACE_ROUNDS }, () => env.outlet()));
    const results = await Promise.all(outlets.map((outlet) => post('/orders', customer, {
      outletId: outlet.id, lines: [{ itemId: 'burger', qty: 2 }], paymentMethod: 'wallet', idempotencyKey: randomUUID() })));
    assert.equal(results.filter(({ status }) => status === 201).length, 1, JSON.stringify(results.map(({ status }) => status)));
    assert.equal((await env.wallet(customer)).balance.totalPiastres, 0);
  });
  test('S10 · a courier spends credit first, then earnings', async () => {
    const courier = await earner({ fee: 20000 });
    const outlet = await env.outlet();
    await env.walkIns(outlet, 3);
    const order = await env.order(courier, outlet, [{ itemId: 'fries', qty: 1 }]);
    await post(`/orders/${order.id}/cancel`, courier, { refundDestination: 'wallet' });
    assert.deepEqual([(await env.wallet(courier)).balance.creditPiastres, (await env.wallet(courier)).balance.withdrawablePiastres], [4000, 19000]);
    await env.order(courier, await env.outlet(), [{ itemId: 'burger', qty: 1 }], 'wallet');
    const after = (await env.wallet(courier)).balance;
    assert.deepEqual([after.creditPiastres, after.withdrawablePiastres], [0, 19000 - (15000 - 4000)]);
  });
  test('S10 · an order paid partly from earnings and refunded returns those piastres to earnings', async () => {
    const courier = await earner({ fee: 20000 });
    const outlet = await env.outlet();
    await env.walkIns(outlet, 3);
    const order = await env.order(courier, outlet, [{ itemId: 'burger', qty: 1 }], 'wallet');
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 19000 - 15000);
    await post(`/orders/${order.id}/cancel`, courier, {});
    const balance = (await env.wallet(courier)).balance;
    assert.deepEqual([balance.withdrawablePiastres, balance.creditPiastres], [19000, 0]);
  });
});

describe('S10 · 4. Refunds to the wallet (decision 3)', () => {
  test('S10 · refunded to wallet → instantly spendable', async () => {
    const customer = await creditedCustomer();
    assert.equal((await env.wallet(customer)).balance.creditPiastres, 30000);
    await env.order(customer, await env.outlet(), [{ itemId: 'fries', qty: 1 }], 'wallet');
  });
  test('S10 · refunded to card → the wallet does not change', async () => {
    const s = await env.scenario({ ahead: 3 });
    await post(`/orders/${s.order.id}/cancel`, s.customer, { refundDestination: 'original' });
    assert.equal((await env.wallet(s.customer)).balance.totalPiastres, 0);
  });
  test('S10 · refund credit can never be withdrawn', async () => {
    const both = await env.user({ courier: true });
    const outlet = await env.outlet();
    await env.walkIns(outlet, 3);
    const order = await env.order(both, outlet);
    await post(`/orders/${order.id}/cancel`, both, { refundDestination: 'wallet' });
    assert.equal((await env.wallet(both)).balance.creditPiastres, 30000);
    const r = await withdraw(both, 5000);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'INSUFFICIENT_EARNINGS');
  });
});

describe('S10 · 5. Withdrawals (decision 4, BE-80)', () => {
  test('BE-80 · minimum is 50 EGP: 49.99 refused, 50.00 accepted', async () => {
    const courier = await earner();
    assert.equal((await withdraw(courier, 4999)).status, 400);
    const r = await withdraw(courier, 5000);
    assert.equal(r.status, 201);
    assert.equal(r.body.withdrawal.state, 'requested');
  });
  for (const [name, amount] of [['zero', 0], ['negative', -5000], ['decimal', 5000.5], ['text', '5000'], ['missing', undefined]]) {
    test(`BE-80 · a ${name} amount is refused (400)`, async () => {
      assert.equal((await withdraw(await earner(), amount)).status, 400);
    });
  }
  test('BE-80 · the amount is held immediately and cannot be spent or withdrawn twice', async () => {
    const courier = await earner();
    await withdraw(courier, 9500);
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 0);
    assert.equal((await withdraw(courier, 5000)).status, 409);
  });
  test('BE-80 · more than the available earnings → 409', async () => {
    const courier = await earner();
    assert.equal((await withdraw(courier, 9501)).status, 409);
  });
  test('BE-80 · customers (non-couriers) cannot withdraw (403); signed-out → 401', async () => {
    assert.equal((await withdraw(await env.customer(), 5000)).status, 403);
    assert.equal((await env.api('/wallet/withdrawals', { method: 'POST', body: { amountPiastres: 5000, idempotencyKey: 'x' } })).status, 401);
  });
  test(`BE-80 · ${RACE_ROUNDS} withdrawal requests at once for the full balance → exactly one`, async () => {
    const courier = await earner();
    const results = await Promise.all(Array.from({ length: RACE_ROUNDS }, () => withdraw(courier, 9500)));
    assert.equal(results.filter(({ status }) => status === 201).length, 1);
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 0);
  });
  test('BE-80 · the same request key twice → one withdrawal; same key with another amount → 409', async () => {
    const courier = await earner({ deliveries: 2 });
    const key = randomUUID();
    const [a, b] = await Promise.all([withdraw(courier, 5000, key), withdraw(courier, 5000, key)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.withdrawal.id, b.body.withdrawal.id);
    assert.equal((await withdraw(courier, 6000, key)).status, 409);
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 19000 - 5000);
  });
  test('BE-80 · admin marks it paid → stays deducted; paying twice → 409', async () => {
    const courier = await earner();
    const admin = await env.admin();
    const { id } = (await withdraw(courier, 9500)).body.withdrawal;
    const paid = await post(`/admin/withdrawals/${id}/paid`, admin, { reference: 'InstaPay 123' });
    assert.equal(paid.body.withdrawal.state, 'paid');
    assert.equal(paid.body.withdrawal.reference, 'InstaPay 123');
    assert.equal((await post(`/admin/withdrawals/${id}/paid`, admin, {})).status, 409);
    assert.equal((await post(`/admin/withdrawals/${id}/reject`, admin, { reason: 'x' })).status, 409);
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 0);
  });
  test('BE-80 · admin rejects it → the amount returns exactly once', async () => {
    const courier = await earner();
    const admin = await env.admin();
    const { id } = (await withdraw(courier, 9500)).body.withdrawal;
    const results = await Promise.all([1, 2].map(() => post(`/admin/withdrawals/${id}/reject`, admin, { reason: 'Wrong InstaPay number' })));
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 9500);
  });
  test('BE-80 · rejecting needs a reason (400); unknown withdrawal → 404', async () => {
    const courier = await earner();
    const admin = await env.admin();
    const { id } = (await withdraw(courier, 5000)).body.withdrawal;
    assert.equal((await post(`/admin/withdrawals/${id}/reject`, admin, {})).status, 400);
    assert.equal((await post('/admin/withdrawals/nope/paid', admin, {})).status, 404);
  });
  test('BE-80 · only admins decide (403)', async () => {
    const courier = await earner();
    const { id } = (await withdraw(courier, 5000)).body.withdrawal;
    assert.equal((await post(`/admin/withdrawals/${id}/paid`, courier, {})).status, 403);
    assert.equal((await post(`/admin/withdrawals/${id}/reject`, await env.customer(), { reason: 'x' })).status, 403);
    assert.equal((await env.api('/admin/withdrawals', { as: courier })).status, 403);
  });
  test('BE-80 · requests waiting more than 48 hours are marked overdue for the admin', async () => {
    const courier = await earner();
    const admin = await env.admin();
    const { id } = (await withdraw(courier, 5000)).body.withdrawal;
    let row = (await env.api('/admin/withdrawals', { as: admin })).body.withdrawals.find((w) => w.id === id);
    assert.equal(row.overdue, false);
    env.advance(48 * HOUR + 60_000);
    try {
      row = (await env.api('/admin/withdrawals', { as: admin })).body.withdrawals.find((w) => w.id === id);
      assert.equal(row.overdue, true);
    } finally { env.advance(-(48 * HOUR + 60_000)); }
  });
  test('BE-80 · a courier sees their own withdrawal history', async () => {
    const courier = await earner();
    await withdraw(courier, 5000);
    const list = (await env.api('/wallet/withdrawals', { as: courier })).body.withdrawals;
    assert.equal(list.length, 1);
    assert.equal(list[0].amountPiastres, 5000);
  });
});

describe('S10 · 6. Who can see a wallet', () => {
  test('BE-74 · signed-out → 401', async () => {
    assert.equal((await env.api('/wallet')).status, 401);
  });
  test('BE-74 · each person sees only their own lines', async () => {
    const a = await earner();
    const b = await env.courier();
    assert.equal((await env.wallet(b)).entries.length, 0);
    assert.ok((await env.wallet(a)).entries.length > 0);
  });
});

describe('S10 · 7. Ledger safety (BE-74)', () => {
  test('BE-74 · ledger lines cannot be edited or deleted, even directly in the database', async () => {
    const courier = await earner();
    await assert.rejects(env.db.query('UPDATE wallet_entries SET amount=999999 WHERE account_id=$1', [courier.id]), /append-only/);
    await assert.rejects(env.db.query('DELETE FROM wallet_entries WHERE account_id=$1', [courier.id]), /append-only/);
    assert.equal((await env.wallet(courier)).balance.withdrawablePiastres, 9500);
  });
  test('BE-74 · there is no API to change ledger lines', async () => {
    const courier = await earner();
    const [entry] = (await env.wallet(courier)).entries;
    for (const method of ['PATCH', 'DELETE', 'PUT']) {
      assert.equal((await env.api(`/wallet/entries/${entry.id}`, { method, as: courier, body: {} })).status, 404);
    }
    assert.equal((await env.api('/wallet', { method: 'POST', as: courier, body: { amountPiastres: 100 } })).status, 404);
  });
  test('BE-74 · every line points to a real order, payment or withdrawal, and keys never repeat', async () => {
    const orphan = await env.one(`SELECT count(*)::int AS n FROM wallet_entries e WHERE
      (e.order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=e.order_id)) OR
      (e.withdrawal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM withdrawals w WHERE w.id=e.withdrawal_id)) OR
      (e.order_id IS NULL AND e.withdrawal_id IS NULL AND e.checkout_id IS NULL)`);
    assert.equal(orphan.n, 0);
    const dupes = await env.query('SELECT idempotency_key FROM wallet_entries GROUP BY idempotency_key HAVING count(*) > 1');
    assert.deepEqual(dupes, []);
  });
  test('S10 · the app\'s commissions plus couriers\' shares equal the delivery fees they came from', async () => {
    const rows = await env.query(`SELECT d.id, d.fee, COALESCE(sum(e.amount),0)::int AS paid FROM deliveries d
      JOIN wallet_entries e ON e.delivery_id=d.id AND e.kind IN ('earning','no_show_pay','cancellation_pay','commission')
      WHERE d.status IN ('delivered','no_show','cancelled') GROUP BY d.id, d.fee`);
    assert.ok(rows.length > 0);
    for (const row of rows) assert.equal(row.paid, row.fee, `delivery ${row.id}`);
  });
});
