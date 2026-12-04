/** S06 · Order editing and food cancellation. Every ClickUp task (BE-37 … BE-42) is named in its tests. */
import { after, before, describe, test } from 'node:test';
import { assert, randomUUID, RACE_ROUNDS, setup } from './helpers.js';

let env;
before(async () => { env = await setup('s06'); });
after(async () => { await env?.close(); });

const edit = (s, lines, extra = {}, as = s.customer) => env.api(`/orders/${s.order.id}/edit`, {
  method: 'POST', as, body: { lines, paymentMethod: 'card', idempotencyKey: randomUUID(), ...extra },
});
const cancel = (s, extra = {}, as = s.customer) => env.api(`/orders/${s.order.id}/cancel`, { method: 'POST', as, body: { ...extra } });
const total = async (orderId) => (await env.one('SELECT total FROM orders WHERE id=$1', [orderId])).total;
const lines = async (orderId) => (await env.query('SELECT snapshot FROM order_items WHERE order_id=$1 ORDER BY line_number', [orderId])).map(({ snapshot }) => snapshot);
const refundSum = async (orderId) => (await env.refundsForOrder(orderId)).reduce((sum, r) => sum + r.amount, 0);
const ADD_FRIES = [{ itemId: 'burger', qty: 2 }, { itemId: 'fries', qty: 1 }];
const ONE_BURGER = [{ itemId: 'burger', qty: 1 }];

describe('S06 · 1. When editing and cancelling are allowed (BE-37)', () => {
  test('BE-37 · edit allowed with exactly 3 orders ahead', async () => {
    const s = await env.scenario({ ahead: 3 });
    const r = await edit(s, ADD_FRIES);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.edit.state, 'applied');
  });
  test('BE-37 · edit allowed with many orders ahead (6)', async () => {
    const s = await env.scenario({ ahead: 6 });
    assert.equal((await edit(s, ADD_FRIES)).status, 200);
  });
  for (const ahead of [2, 1]) {
    test(`BE-37 · edit refused with exactly ${ahead} order(s) ahead`, async () => {
      const s = await env.scenario({ ahead });
      const r = await edit(s, ADD_FRIES);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'EDIT_LOCKED');
      assert.equal(await total(s.order.id), 30000);
    });
  }
  test('BE-37 · edit refused with 0 ahead (the order is being prepared)', async () => {
    const s = await env.scenario({ ahead: 0 });
    assert.equal(s.order.status, 'preparing');
    assert.equal((await edit(s, ADD_FRIES)).status, 409);
  });
  test('BE-37 · edit refused once the order is Ready', async () => {
    const s = await env.scenario({ ahead: 3 });
    await env.makeReady(s.outlet, s.order.id);
    assert.equal((await edit(s, ADD_FRIES)).status, 409);
  });
  test('BE-37 · edit refused once the order is collected', async () => {
    const s = await env.scenario({ ahead: 0 });
    await env.makeReady(s.outlet, s.order.id);
    const code = await env.api(`/orders/${s.order.id}/pickup-code`, { as: s.customer });
    assert.equal((await env.api(`/outlets/${s.outlet.id}/handoffs/scan`, { method: 'POST', as: s.outlet.staff, body: { code: code.body.code } })).status, 200);
    assert.equal((await edit(s, ADD_FRIES)).status, 409);
    assert.equal((await cancel(s)).status, 409);
  });
  test('BE-37 · edit refused on a cancelled order', async () => {
    const s = await env.scenario({ ahead: 3 });
    assert.equal((await cancel(s)).status, 200);
    assert.equal((await edit(s, ADD_FRIES)).status, 409);
  });
  test('BE-37 · dropping from 3 ahead to 2 ahead locks the order', async () => {
    const s = await env.scenario({ ahead: 3 });
    await env.readyNext(s.outlet);
    const r = await edit(s, ADD_FRIES);
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /Only 2 orders are ahead/);
  });
  test('BE-37 · walk-in orders ahead count toward the rule', async () => {
    const outlet = await env.outlet();
    const other = await env.customer();
    await env.order(other, outlet, [{ itemId: 'soda', qty: 1 }]);
    await env.walkIns(outlet, 2);
    const customer = await env.customer();
    const order = await env.order(customer, outlet);
    assert.equal(order.ordersAhead, 3);
    assert.equal((await edit({ customer, order }, ADD_FRIES)).status, 200);
  });
  test('BE-37 · the edit-rule endpoint reports allowed and the reason', async () => {
    const open = await env.scenario({ ahead: 3 });
    const locked = await env.scenario({ ahead: 2 });
    assert.deepEqual((await env.api(`/orders/${open.order.id}/edit-rule`, { as: open.customer })).body, { allowed: true, reason: null });
    const r = await env.api(`/orders/${locked.order.id}/edit-rule`, { as: locked.customer });
    assert.equal(r.body.allowed, false);
    assert.match(r.body.reason, /Only 2 orders/);
  });
  test('BE-37 · food cancellation follows the same rule (2 ahead refused, 3 ahead allowed)', async () => {
    const locked = await env.scenario({ ahead: 2 });
    assert.equal((await cancel(locked)).status, 409);
    assert.equal((await env.one('SELECT status FROM orders WHERE id=$1', [locked.order.id])).status, 'queued');
    const open = await env.scenario({ ahead: 3 });
    assert.equal((await cancel(open)).status, 200);
  });
});

describe('S06 · 2. Who can edit or cancel', () => {
  test('BE-37 · not signed in → 401', async () => {
    const s = await env.scenario();
    assert.equal((await env.api(`/orders/${s.order.id}/edit`, { method: 'POST', body: { lines: ADD_FRIES, idempotencyKey: 'x' } })).status, 401);
    assert.equal((await env.api(`/orders/${s.order.id}/cancel`, { method: 'POST', body: {} })).status, 401);
  });
  test('BE-37 · another customer → 403 and nothing changes', async () => {
    const s = await env.scenario();
    const other = await env.customer();
    assert.equal((await edit(s, ADD_FRIES, {}, other)).status, 403);
    assert.equal((await cancel(s, {}, other)).status, 403);
    assert.equal(await total(s.order.id), 30000);
  });
  test('BE-37 · restaurant staff → 403', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ADD_FRIES, {}, s.outlet.staff)).status, 403);
    assert.equal((await cancel(s, {}, s.outlet.staff)).status, 403);
  });
  test('BE-37 · courier-only account → 403', async () => {
    const s = await env.scenario();
    const courier = await env.user({ customer: false, courier: true });
    assert.equal((await edit(s, ADD_FRIES, {}, courier)).status, 403);
  });
  test('BE-37 · unknown order → 404', async () => {
    const customer = await env.customer();
    assert.equal((await env.api('/orders/ord-404/edit', { method: 'POST', as: customer, body: { lines: ADD_FRIES, idempotencyKey: 'k' } })).status, 404);
    assert.equal((await env.api('/orders/ord-404/cancel', { method: 'POST', as: customer, body: {} })).status, 404);
  });
});

describe('S06 · 3. Bad edit input (BE-38)', () => {
  const cases = [
    ['empty list (that is a cancel, not an edit)', [], 'EMPTY_EDIT'],
    ['not a list', 'burger', 'EMPTY_EDIT'],
    ['quantity 0', [{ itemId: 'burger', qty: 0 }]],
    ['negative quantity', [{ itemId: 'burger', qty: -1 }]],
    ['quantity above 10', [{ itemId: 'burger', qty: 11 }]],
    ['decimal quantity', [{ itemId: 'burger', qty: 1.5 }]],
    ['quantity as text', [{ itemId: 'burger', qty: '2' }]],
    ['unknown item', [{ itemId: 'pizza', qty: 1 }]],
    ['sold-out item added', [{ itemId: 'burger', qty: 2 }, { itemId: 'cake', qty: 1 }], 'ITEM_UNAVAILABLE'],
    ['invalid option value', [{ itemId: 'burger', qty: 2, choices: { size: 'giant' } }], 'INVALID_OPTIONS'],
    ['invalid option group', [{ itemId: 'burger', qty: 2, choices: { sauce: 'bbq' } }], 'INVALID_OPTIONS'],
    ['options not an object', [{ itemId: 'burger', qty: 2, choices: ['large'] }], 'INVALID_OPTIONS'],
    ['same item split over lines above 10', [{ itemId: 'fries', qty: 6 }, { itemId: 'fries', qty: 5 }]],
  ];
  for (const [name, value, code] of cases) {
    test(`BE-38 · refuses ${name}`, async () => {
      const s = await env.scenario();
      const r = await edit(s, value);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      if (code) assert.equal(r.body.error.code, code);
      assert.equal(await total(s.order.id), 30000);
    });
  }
  test('BE-38 · refuses an item from another outlet', async () => {
    const s = await env.scenario();
    const r = await edit(s, [{ itemId: 'burger', qty: 2 }, { itemId: 'latte', qty: 1 }]);
    assert.equal(r.status, 400);
  });
  test('BE-38 · more than 50 lines refused', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, Array.from({ length: 51 }, () => ({ itemId: 'soda', qty: 1 })))).status, 400);
  });
  test('BE-38 · missing idempotency key → 400', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ADD_FRIES, { idempotencyKey: undefined })).status, 400);
  });
  test('BE-38 · unknown refund destination → 400', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ONE_BURGER, { refundDestination: 'bank' })).status, 400);
    assert.equal((await cancel(s, { refundDestination: 'bank' })).status, 400);
  });
  test('BE-38 · price increase without a payment method → 400', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ADD_FRIES, { paymentMethod: undefined })).status, 400);
  });
  test('BE-38 · an edit with no real change moves no money', async () => {
    const s = await env.scenario();
    const r = await edit(s, [{ itemId: 'burger', qty: 1 }, { itemId: 'burger', qty: 1, choices: { size: 'regular' } }]);
    assert.equal(r.status, 200);
    assert.equal(r.body.edit.state, 'unchanged');
    assert.equal((await env.query("SELECT * FROM checkouts WHERE target_order_id=$1", [s.order.id])).length, 0);
    assert.equal((await env.refundsForOrder(s.order.id)).length, 0);
  });
  test('BE-38 · choosing an option counts as a change (regular → large costs 20 EGP each)', async () => {
    const s = await env.scenario();
    const r = await edit(s, [{ itemId: 'burger', qty: 2, choices: { size: 'large' } }]);
    assert.equal(r.status, 200);
    assert.equal(r.body.edit.differencePiastres, 34000 - 30000);
  });
});

describe('S06 · 4. Money (BE-39 price up, BE-40 price down and cancel)', () => {
  test('BE-39 · price up charges exactly the difference, then applies the edit', async () => {
    const s = await env.scenario();
    const r = await edit(s, ADD_FRIES);
    assert.equal(r.status, 200);
    assert.equal(r.body.edit.differencePiastres, 4000);
    const [extra] = await env.query("SELECT * FROM checkouts WHERE purpose='order_edit' AND target_order_id=$1", [s.order.id]);
    assert.equal(extra.total, 4000);
    assert.equal(extra.state, 'paid');
    assert.equal(await total(s.order.id), 34000);
    assert.equal(r.body.order.total, 340);
  });
  test('BE-39 · exact piastres: adding a 25.50 EGP juice charges 2550', async () => {
    const s = await env.scenario();
    const r = await edit(s, [...ADD_FRIES.slice(0, 1), { itemId: 'juice', qty: 1 }]);
    assert.equal(r.body.edit.differencePiastres, 2550);
    assert.equal(await total(s.order.id), 32550);
  });
  test('BE-39 · declined payment → 402 and the order is unchanged', async () => {
    const s = await env.scenario();
    env.payments.mode = 'failed';
    try {
      const r = await edit(s, ADD_FRIES);
      assert.equal(r.status, 402);
      assert.equal(r.body.edit.state, 'failed');
    } finally { env.payments.mode = 'paid'; }
    assert.equal(await total(s.order.id), 30000);
    assert.equal((await lines(s.order.id)).length, 1);
  });
  test('BE-39 · payment left pending → 202, order unchanged; abandoned (provider says failed) → still unchanged', async () => {
    const s = await env.scenario();
    env.payments.mode = 'pending';
    let r;
    try { r = await edit(s, ADD_FRIES); } finally { env.payments.mode = 'paid'; }
    assert.equal(r.status, 202);
    assert.equal(r.body.edit.state, 'pending_payment');
    assert.equal(await total(s.order.id), 30000);
    assert.equal((await env.webhook(r.body.payment.id, 'failed', 4000)).status, 204);
    assert.equal((await env.one('SELECT state FROM order_edits WHERE id=$1', [r.body.edit.id])).state, 'failed');
    assert.equal(await total(s.order.id), 30000);
  });
  test('BE-39 · pending payment confirmed later by the provider → edit applied', async () => {
    const s = await env.scenario();
    env.payments.mode = 'pending';
    let r;
    try { r = await edit(s, ADD_FRIES); } finally { env.payments.mode = 'paid'; }
    assert.equal((await env.webhook(r.body.payment.id, 'paid', 4000)).status, 204);
    assert.equal((await env.one('SELECT state FROM order_edits WHERE id=$1', [r.body.edit.id])).state, 'applied');
    assert.equal(await total(s.order.id), 34000);
  });
  test('BE-39 · a second edit while one waits for payment → 409 EDIT_PENDING', async () => {
    const s = await env.scenario();
    env.payments.mode = 'pending';
    try {
      assert.equal((await edit(s, ADD_FRIES)).status, 202);
      const second = await edit(s, ONE_BURGER);
      assert.equal(second.status, 409);
      assert.equal(second.body.error.code, 'EDIT_PENDING');
    } finally { env.payments.mode = 'paid'; }
  });
  test('BE-39 · paying the difference from the wallet: enough credit ✅, not enough ❌ with nothing charged', async () => {
    const s = await env.scenario();
    const poor = await edit(s, ADD_FRIES, { paymentMethod: 'wallet' });
    assert.equal(poor.status, 402);
    assert.equal((await env.query('SELECT * FROM wallet_entries WHERE account_id=$1', [s.customer.id])).length, 0);
    assert.equal((await edit(s, ONE_BURGER, { refundDestination: 'wallet' })).status, 200);
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 15000);
    const rich = await edit(s, [{ itemId: 'burger', qty: 1 }, { itemId: 'fries', qty: 1 }], { paymentMethod: 'wallet' });
    assert.equal(rich.status, 200);
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 11000);
  });
  test('BE-40 · price down refunds exactly the difference to the card', async () => {
    const s = await env.scenario();
    const r = await edit(s, ONE_BURGER);
    assert.equal(r.status, 200);
    assert.equal(r.body.edit.differencePiastres, -15000);
    const refunds = await env.refundsForOrder(s.order.id);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount, 15000);
    assert.equal(refunds[0].destination, 'original');
    assert.equal(refunds[0].state, 'paid');
    assert.equal(await total(s.order.id), 15000);
  });
  test('BE-40 · price down refunded to the wallet when chosen, instantly spendable', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ONE_BURGER, { refundDestination: 'wallet' })).status, 200);
    const wallet = await env.wallet(s.customer);
    assert.equal(wallet.balance.creditPiastres, 15000);
    assert.equal((await env.refundsForOrder(s.order.id))[0].destination, 'wallet');
  });
  test('BE-40 · same total with different items moves no money', async () => {
    const s = await env.scenario({ lines: [{ itemId: 'soda', qty: 2 }] });
    const r = await edit(s, [{ itemId: 'tea', qty: 2 }]);
    assert.equal(r.status, 200);
    assert.equal(r.body.edit.differencePiastres, 0);
    assert.equal((await env.refundsForOrder(s.order.id)).length, 0);
    assert.equal((await env.query('SELECT * FROM checkouts WHERE target_order_id=$1', [s.order.id])).length, 0);
    assert.equal((await lines(s.order.id))[0].itemId, 'tea');
  });
  test('BE-40 · cancel refunds the full amount and removes the order from the queue', async () => {
    const s = await env.scenario();
    const r = await cancel(s);
    assert.equal(r.status, 200);
    assert.equal(r.body.order.status, 'cancelled');
    assert.equal(await refundSum(s.order.id), 30000);
    assert.ok(!(await env.queue(s.outlet)).some(({ id, status }) => id === s.order.id && ['queued', 'preparing'].includes(status)));
  });
  test('BE-40 · cancel after a price-up edit refunds food + the extra payment', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ADD_FRIES)).status, 200);
    assert.equal((await cancel(s)).status, 200);
    assert.equal(await refundSum(s.order.id), 34000);
  });
  test('BE-40 · cancel after a price-down edit refunds only what is left (never more than paid)', async () => {
    const s = await env.scenario();
    assert.equal((await edit(s, ONE_BURGER)).status, 200);
    assert.equal((await cancel(s)).status, 200);
    assert.equal(await refundSum(s.order.id), 30000);
  });
  test('BE-40 · cancel refunded to the wallet when chosen', async () => {
    const s = await env.scenario();
    assert.equal((await cancel(s, { refundDestination: 'wallet' })).status, 200);
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 30000);
  });
  test('BE-40 · an order paid with the wallet is refunded to the wallet', async () => {
    const s = await env.scenario();
    await cancel(s, { refundDestination: 'wallet' });
    const outlet = await env.outlet();
    await env.walkIns(outlet, 3);
    const order = await env.order(s.customer, outlet, [{ itemId: 'burger', qty: 1 }], 'wallet');
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 15000);
    assert.equal((await cancel({ order, customer: s.customer })).status, 200);
    assert.equal((await env.wallet(s.customer)).balance.creditPiastres, 30000);
  });
  test('BE-40 · cancel requests a customer notification', async () => {
    const s = await env.scenario();
    await cancel(s);
    assert.equal((await env.notifications(s.customer.id, 'order_cancelled')).length, 1);
  });
});

describe('S06 · 5. Kept items keep their paid price (decision 3)', () => {
  test('BE-38 · menu price rose: kept burgers stay at 150, added fries at today\'s price', async () => {
    const s = await env.scenario();
    assert.equal((await env.api(`/outlets/${s.outlet.id}/menu/burger`, { method: 'PATCH', as: s.outlet.staff, body: { price: 170 } })).status, 200);
    const r = await edit(s, ADD_FRIES);
    assert.equal(r.body.edit.newTotalPiastres, 34000);
  });
  test('BE-38 · an added unit of a kept item uses today\'s price as its own line', async () => {
    const s = await env.scenario();
    await env.api(`/outlets/${s.outlet.id}/menu/burger`, { method: 'PATCH', as: s.outlet.staff, body: { price: 170 } });
    const r = await edit(s, [{ itemId: 'burger', qty: 3 }]);
    assert.equal(r.body.edit.newTotalPiastres, 47000);
    const saved = await lines(s.order.id);
    assert.deepEqual(saved.map(({ qty, unitPrice }) => [qty, unitPrice]), [[2, 150], [1, 170]]);
  });
  test('BE-38 · reducing a kept item keeps its paid price', async () => {
    const s = await env.scenario();
    await env.api(`/outlets/${s.outlet.id}/menu/burger`, { method: 'PATCH', as: s.outlet.staff, body: { price: 100 } });
    const r = await edit(s, ONE_BURGER);
    assert.equal(r.body.edit.newTotalPiastres, 15000);
  });
  test('BE-38 · an item that became sold out can be kept but not increased', async () => {
    const s = await env.scenario();
    await env.api(`/outlets/${s.outlet.id}/menu/burger`, { method: 'PATCH', as: s.outlet.staff, body: { available: false } });
    assert.equal((await edit(s, ADD_FRIES)).status, 200);
    const more = await edit(s, [{ itemId: 'burger', qty: 3 }, { itemId: 'fries', qty: 1 }]);
    assert.equal(more.status, 400);
    assert.equal(more.body.error.code, 'ITEM_UNAVAILABLE');
  });
  test('BE-38 · an item removed from the menu can still be kept', async () => {
    const s = await env.scenario();
    assert.equal((await env.api(`/outlets/${s.outlet.id}/menu/burger`, { method: 'DELETE', as: s.outlet.staff })).status, 204);
    const r = await edit(s, [{ itemId: 'burger', qty: 1 }, { itemId: 'fries', qty: 1 }]);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.edit.newTotalPiastres, 19000);
  });
});

describe('S06 · 6. Duplicates and timing (BE-42)', () => {
  test('BE-42 · the same save sent twice → one edit, charged once', async () => {
    const s = await env.scenario();
    const key = randomUUID();
    const a = await edit(s, ADD_FRIES, { idempotencyKey: key });
    const b = await edit(s, ADD_FRIES, { idempotencyKey: key });
    assert.equal(a.body.edit.id, b.body.edit.id);
    assert.equal((await env.query("SELECT * FROM checkouts WHERE target_order_id=$1", [s.order.id])).length, 1);
    assert.equal(await total(s.order.id), 34000);
  });
  test('BE-42 · the same save sent twice at the same instant → one edit, charged once', async () => {
    const s = await env.scenario();
    const key = randomUUID();
    const results = await Promise.all([edit(s, ADD_FRIES, { idempotencyKey: key }), edit(s, ADD_FRIES, { idempotencyKey: key })]);
    assert.ok(results.every(({ status }) => status === 200), JSON.stringify(results.map(({ body }) => body)));
    assert.equal((await env.query("SELECT * FROM checkouts WHERE target_order_id=$1", [s.order.id])).length, 1);
    assert.equal(await total(s.order.id), 34000);
  });
  test('BE-42 · the same key reused for a different edit → 409', async () => {
    const s = await env.scenario();
    const key = randomUUID();
    await edit(s, ADD_FRIES, { idempotencyKey: key });
    assert.equal((await edit(s, ONE_BURGER, { idempotencyKey: key })).status, 409);
  });
  test('BE-42 · a price-down save sent twice refunds once', async () => {
    const s = await env.scenario();
    const key = randomUUID();
    await Promise.all([edit(s, ONE_BURGER, { idempotencyKey: key }), edit(s, ONE_BURGER, { idempotencyKey: key })]);
    assert.equal(await refundSum(s.order.id), 15000);
  });
  test('BE-42 · cancel pressed twice at the same instant → refunded once', async () => {
    const s = await env.scenario();
    const results = await Promise.all([cancel(s), cancel(s)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    assert.equal(await refundSum(s.order.id), 30000);
  });
  test(`BE-42 · edit vs "next order starts" at the same instant (×${RACE_ROUNDS}) → one clean winner`, async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await env.scenario({ ahead: 3 });
      const [r] = await Promise.all([edit(s, ADD_FRIES), env.readyNext(s.outlet)]);
      const events = await env.query("SELECT kind, id FROM queue_events WHERE order_id=$1 OR (outlet_id=$2 AND kind='ready') ORDER BY id", [s.order.id, s.outlet.id]);
      const edited = events.find(({ kind }) => kind === 'edited');
      const ready = events.find(({ kind }) => kind === 'ready');
      if (r.status === 200) {
        assert.ok(Number(edited.id) < Number(ready.id), 'an applied edit happened before the queue moved');
        assert.equal(await total(s.order.id), 34000);
      } else {
        assert.equal(r.status, 409);
        assert.ok(!edited);
        assert.equal(await total(s.order.id), 30000);
        if (r.body.edit) assert.equal(await refundSum(s.order.id), 4000, 'a rejected paid edit is refunded');
      }
    }));
  });
  test('BE-42 · the queue moves to 2 ahead while the customer is paying → refunded, edit not applied', async () => {
    const s = await env.scenario({ ahead: 3 });
    env.payments.mode = 'pending';
    let r;
    try { r = await edit(s, ADD_FRIES); } finally { env.payments.mode = 'paid'; }
    await env.readyNext(s.outlet);
    assert.equal((await env.webhook(r.body.payment.id, 'paid', 4000)).status, 204);
    const saved = await env.one('SELECT * FROM order_edits WHERE id=$1', [r.body.edit.id]);
    assert.equal(saved.state, 'rejected');
    assert.equal(await total(s.order.id), 30000);
    const refunds = await env.refundsForCheckout(r.body.payment.id);
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].amount, 4000);
    assert.equal((await env.notifications(s.customer.id, 'edit_rejected')).length, 1);
  });
  test('BE-42 · order cancelled while an edit payment is pending → the late payment is refunded', async () => {
    const s = await env.scenario({ ahead: 3 });
    env.payments.mode = 'pending';
    let r;
    try { r = await edit(s, ADD_FRIES); } finally { env.payments.mode = 'paid'; }
    assert.equal((await cancel(s)).status, 200);
    assert.equal((await env.one('SELECT state FROM order_edits WHERE id=$1', [r.body.edit.id])).state, 'cancelled');
    await env.webhook(r.body.payment.id, 'paid', 4000);
    assert.equal((await env.refundsForCheckout(r.body.payment.id))[0].amount, 4000);
    assert.equal(await refundSum(s.order.id), 34000);
  });
  test('BE-42 · a duplicate provider callback applies the edit only once', async () => {
    const s = await env.scenario();
    env.payments.mode = 'pending';
    let r;
    try { r = await edit(s, ADD_FRIES); } finally { env.payments.mode = 'paid'; }
    await Promise.all([env.webhook(r.body.payment.id, 'paid', 4000), env.webhook(r.body.payment.id, 'paid', 4000)]);
    assert.equal(await total(s.order.id), 34000);
    assert.equal((await env.query("SELECT * FROM queue_events WHERE order_id=$1 AND kind='edited'", [s.order.id])).length, 1);
  });
});

describe('S06 · 7. Queue effects (BE-41)', () => {
  test('BE-41 · same queue position and order number after an edit', async () => {
    const s = await env.scenario();
    const r = await edit(s, ADD_FRIES);
    assert.equal(r.body.order.id, s.order.id);
    assert.equal(r.body.order.seq, s.order.seq);
    assert.equal(r.body.order.ordersAhead, 3);
  });
  test('BE-41 · the wait estimate updates for this order and the orders behind it', async () => {
    const s = await env.scenario();
    const behind = await env.customer();
    const later = await env.order(behind, s.outlet, [{ itemId: 'soda', qty: 1 }]);
    const before = (await env.api(`/orders/${later.id}`, { as: behind })).body.order.estimateMinutes;
    const r = await edit(s, [{ itemId: 'burger', qty: 4 }]);
    assert.equal(r.status, 200);
    assert.ok(r.body.order.estimateMinutes > s.order.estimateMinutes);
    const afterEdit = (await env.api(`/orders/${later.id}`, { as: behind })).body.order.estimateMinutes;
    assert.equal(afterEdit, before + 10);
  });
  test('BE-41 · after a cancel the orders behind move up and their estimate drops', async () => {
    const s = await env.scenario();
    const behind = await env.customer();
    const later = await env.order(behind, s.outlet, [{ itemId: 'soda', qty: 1 }]);
    const before = (await env.api(`/orders/${later.id}`, { as: behind })).body.order;
    await cancel(s);
    const after = (await env.api(`/orders/${later.id}`, { as: behind })).body.order;
    assert.equal(after.ordersAhead, before.ordersAhead - 1);
    assert.equal(after.estimateMinutes, before.estimateMinutes - 10);
  });
  test('BE-41 · the restaurant queue shows the new items', async () => {
    const s = await env.scenario();
    await edit(s, ADD_FRIES);
    const row = (await env.queue(s.outlet)).find(({ id }) => id === s.order.id);
    assert.deepEqual(row.lines.map(({ itemId, qty }) => [itemId, qty]), [['burger', 2], ['fries', 1]]);
  });
  test('BE-41 · an edit requests a customer notification', async () => {
    const s = await env.scenario();
    await edit(s, ADD_FRIES);
    assert.equal((await env.notifications(s.customer.id, 'order_edited')).length, 1);
  });
});

describe('S06 · 8. Delivery link', () => {
  test('BE-40 · cancelling food with a courier assigned is refused here (S08 handles it)', async () => {
    const s = await env.assigned({ ahead: 3 });
    const r = await cancel(s);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'COURIER_ASSIGNED');
    assert.equal(await refundSum(s.order.id), 0);
  });
  test('BE-40 · cancelling food closes an open delivery request and its offers', async () => {
    const s = await env.scenario();
    const delivery = await env.requestDelivery(s.customer, s.order);
    const courier = await env.courier();
    await env.api(`/deliveries/${delivery.id}/counteroffers`, { method: 'POST', as: courier, body: { amountPiastres: 3000 } });
    assert.equal((await cancel(s)).status, 200);
    assert.equal((await env.one('SELECT status FROM deliveries WHERE id=$1', [delivery.id])).status, 'closed');
    assert.equal((await env.one("SELECT count(*)::int AS n FROM delivery_offers WHERE delivery_id=$1 AND state='pending'", [delivery.id])).n, 0);
  });
  test('BE-38 · editing is allowed while a delivery request is open', async () => {
    const s = await env.scenario();
    await env.requestDelivery(s.customer, s.order);
    assert.equal((await edit(s, ADD_FRIES)).status, 200);
  });
});
