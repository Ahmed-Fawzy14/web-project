/** S09 · Pickup and delivery QR handoffs, code expiry and the drop-off no-show flow. */
import { after, before, describe, test } from 'node:test';
import { assert, DAY, HOUR, MINUTE, RACE_ROUNDS, setup } from './helpers.js';

let env;
before(async () => { env = await setup('s09'); });
after(async () => { await env?.close(); });

const post = (path, as, body = {}) => env.api(path, { method: 'POST', as, body });
const scan = (outlet, code, as = outlet.staff) => post(`/outlets/${outlet.id}/handoffs/scan`, as, { code });
const pickupCode = async (s) => (await env.api(`/orders/${s.order.id}/pickup-code`, { as: s.customer })).body;
const courierCode = async (s) => (await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier })).body;
const dropoffCode = async (s) => (await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.customer })).body;
const dropoff = (s, code, as = s.courier) => post(`/deliveries/${s.delivery.id}/dropoff`, as, { code });
const status = async (id) => (await env.one('SELECT status FROM deliveries WHERE id=$1', [id])).status;
const orderStatus = async (id) => (await env.one('SELECT status FROM orders WHERE id=$1', [id])).status;
const earnings = async (user) => (await env.wallet(user)).balance.withdrawablePiastres;
const readyScenario = async () => {
  const s = await env.scenario({ ahead: 0 });
  await env.makeReady(s.outlet, s.order.id);
  return s;
};
const far = () => env.geo(14, 84);

describe('S09 · 1. The three handoffs work (BE-63, BE-64, BE-65)', () => {
  test('BE-63 · self-pickup: staff scan the customer\'s code → order collected, handoff recorded', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    const r = await scan(s.outlet, code.code);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.handoff.stage, 'customer_pickup');
    assert.equal(await orderStatus(s.order.id), 'collected');
    const [record] = await env.query('SELECT * FROM handoff_records WHERE order_id=$1', [s.order.id]);
    assert.deepEqual([record.holder_id, record.scanner_id, record.method], [s.customer.id, s.outlet.staff.id, 'qr']);
    assert.equal((await env.notifications(s.customer.id, 'order_collected')).length, 1);
  });
  test('BE-64 · courier pickup: staff scan the courier\'s code → picked up and order collected', async () => {
    const s = await env.assigned();
    await env.makeReady(s.outlet, s.order.id);
    const r = await scan(s.outlet, (await courierCode(s)).code);
    assert.equal(r.status, 200);
    assert.equal(await status(s.delivery.id), 'picked_up');
    assert.equal(await orderStatus(s.order.id), 'collected');
  });
  test('BE-65 · drop-off: the courier scans the customer\'s code → delivered and courier paid', async () => {
    const s = await env.pickedUp({ fee: 2500 });
    const r = await dropoff(s, (await dropoffCode(s)).code);
    assert.equal(r.status, 200);
    assert.equal(r.body.earnedPiastres, 2375);
    assert.equal(await status(s.delivery.id), 'delivered');
    assert.equal(await earnings(s.courier), 2375);
    assert.equal((await env.notifications(s.customer.id, 'delivered')).length, 1);
  });
  test('BE-63 · self-pickup closes an open delivery request that nobody took', async () => {
    const s = await readyScenario();
    const d = await env.requestDelivery(s.customer, s.order);
    assert.equal((await scan(s.outlet, (await pickupCode(s)).code)).status, 200);
    assert.equal(await status(d.id), 'closed');
  });
});

describe('S09 · 2. Wrong codes', () => {
  test('BE-66 · random text → 400', async () => {
    const s = await readyScenario();
    for (const code of ['hello', '', '123', 'x'.repeat(200), 'ZZZ-ZZZ', 'a'.repeat(64)]) {
      const r = await scan(s.outlet, code);
      assert.equal(r.status, 400, code);
    }
    assert.equal((await scan(s.outlet, undefined)).status, 400);
    await env.db.query('DELETE FROM handoff_failures');
  });
  test('BE-66 · a delivery code scanned at the restaurant → 409 WRONG_STAGE', async () => {
    const s = await env.assigned();
    await env.makeReady(s.outlet, s.order.id);
    const r = await scan(s.outlet, (await dropoffCode(s)).code);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'WRONG_STAGE');
  });
  test('BE-66 · a pickup code used at drop-off → 409 WRONG_STAGE', async () => {
    const s = await env.pickedUp();
    const other = await env.scenario({ ahead: 0 });
    const code = await pickupCode(other);
    const wrong = await dropoff(s, code.code);
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.code, 'WRONG_STAGE');
  });
  test('BE-66 · another order\'s delivery code at drop-off → 409 WRONG_ORDER', async () => {
    const a = await env.pickedUp();
    const b = await env.pickedUp();
    const r = await dropoff(a, (await dropoffCode(b)).code);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'WRONG_ORDER');
    assert.equal(await status(a.delivery.id), 'picked_up');
  });
});

describe('S09 · 3. Wrong person (BE-66)', () => {
  test('BE-66 · staff of another outlet cannot scan (403)', async () => {
    const s = await readyScenario();
    const other = await env.outlet();
    assert.equal((await post(`/outlets/${s.outlet.id}/handoffs/scan`, other.staff, { code: (await pickupCode(s)).code })).status, 403);
    assert.equal((await scan(other, (await pickupCode(s)).code)).status, 403, 'a code from another outlet is rejected');
    assert.equal(await orderStatus(s.order.id), 'ready');
  });
  test('BE-66 · a customer cannot scan their own code at the outlet (403)', async () => {
    const s = await readyScenario();
    assert.equal((await scan(s.outlet, (await pickupCode(s)).code, s.customer)).status, 403);
  });
  test('BE-66 · only the assigned courier can complete drop-off (403)', async () => {
    const s = await env.pickedUp();
    const code = (await dropoffCode(s)).code;
    assert.equal((await dropoff(s, code, await env.courier())).status, 403);
    assert.equal((await dropoff(s, code, s.customer)).status, 403);
    assert.equal((await dropoff(s, code)).status, 200);
  });
  test('BE-66 · only the owner can view a code (403)', async () => {
    const s = await env.assigned();
    assert.equal((await env.api(`/orders/${s.order.id}/pickup-code`, { as: await env.customer() })).status, 403);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: await env.courier() })).status, 403);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.customer })).status, 403);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: s.courier })).status, 403);
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/dropoff-code`, { as: await env.customer() })).status, 403);
  });
});

describe('S09 · 4. Wrong time (BE-66)', () => {
  test('BE-66 · food not Ready → 409 NOT_READY', async () => {
    const s = await env.scenario({ ahead: 1 });
    const r = await scan(s.outlet, (await pickupCode(s)).code);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'NOT_READY');
  });
  test('BE-66 · no self-pickup code while a courier is assigned; an older one is refused', async () => {
    const s = await env.scenario({ ahead: 0 });
    const old = await pickupCode(s);
    const assigned = await env.assigned({ scenario: s });
    assert.equal((await env.api(`/orders/${s.order.id}/pickup-code`, { as: s.customer })).status, 409);
    await env.makeReady(s.outlet, s.order.id);
    const r = await scan(s.outlet, old.code);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'WRONG_PERSON');
    assert.equal(await status(assigned.delivery.id), 'assigned');
  });
  test('BE-66 · codes stop working after the order is cancelled', async () => {
    const s = await env.scenario({ ahead: 3 });
    const code = await pickupCode(s);
    await post(`/orders/${s.order.id}/cancel`, s.customer);
    assert.equal((await scan(s.outlet, code.code)).status, 400);
    assert.equal((await env.api(`/orders/${s.order.id}/pickup-code`, { as: s.customer })).status, 409);
  });
  test('BE-66 · the courier pickup code is only issued before pickup', async () => {
    const s = await env.pickedUp();
    assert.equal((await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier })).status, 409);
  });
});

describe('S09 · 5. One use only (BE-67)', () => {
  test('BE-67 · a used code cannot be used again', async () => {
    const s = await readyScenario();
    const code = (await pickupCode(s)).code;
    assert.equal((await scan(s.outlet, code)).status, 200);
    assert.equal((await scan(s.outlet, code)).status, 400);
  });
  test(`BE-67 · the same code scanned twice at the same instant (×${RACE_ROUNDS}) → exactly one succeeds`, async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await readyScenario();
      const code = (await pickupCode(s)).code;
      const results = await Promise.all([scan(s.outlet, code), scan(s.outlet, code), scan(s.outlet, code)]);
      assert.equal(results.filter(({ status: code2 }) => code2 === 200).length, 1, JSON.stringify(results.map(({ body }) => body)));
      assert.equal((await env.query('SELECT * FROM handoff_records WHERE order_id=$1', [s.order.id])).length, 1);
    }));
    await env.db.query('DELETE FROM handoff_failures');
  });
  test(`BE-67 · drop-off scanned twice at the same instant (×${RACE_ROUNDS}) → delivered and paid once`, async () => {
    await Promise.all(Array.from({ length: RACE_ROUNDS }, async () => {
      const s = await env.pickedUp();
      const code = (await dropoffCode(s)).code;
      const results = await Promise.all([dropoff(s, code), dropoff(s, code)]);
      assert.equal(results.filter(({ status: code2 }) => code2 === 200).length, 1);
      assert.equal(await earnings(s.courier), 2375);
    }));
    await env.db.query('DELETE FROM handoff_failures');
  });
  test('BE-67 · showing the code again replaces the earlier one', async () => {
    const s = await readyScenario();
    const first = await pickupCode(s);
    const second = await pickupCode(s);
    assert.notEqual(first.code, second.code);
    assert.equal((await scan(s.outlet, first.code)).status, 400);
    assert.equal((await scan(s.outlet, second.code)).status, 200);
  });
});

describe('S09 · 6. Dead codes after a courier change (BE-62)', () => {
  test('BE-62 · after a courier cancels, both old codes are rejected and the new courier\'s codes work', async () => {
    const s = await env.assigned();
    const oldPickup = await courierCode(s);
    const oldDropoff = await dropoffCode(s);
    await post(`/deliveries/${s.delivery.id}/courier-cancel`, s.courier, { reason: 'Exam' });
    const again = await env.assigned({ scenario: s });
    await env.makeReady(s.outlet, s.order.id);
    assert.equal((await scan(s.outlet, oldPickup.code)).status, 400);
    assert.equal((await scan(s.outlet, (await courierCode(again)).code)).status, 200);
    assert.equal((await dropoff(again, oldDropoff.code)).status, 400);
    assert.equal((await dropoff(again, (await dropoffCode(again)).code)).status, 200);
  });
});

describe('S09 · 7. Expiry (decision 2)', () => {
  test('BE-62 · a self-pickup code works at 2h59 after Ready', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    env.advance(3 * HOUR - MINUTE);
    try { assert.equal((await scan(s.outlet, code.code)).status, 200); } finally { env.advance(-(3 * HOUR - MINUTE)); }
  });
  test('BE-62 · at 3h after Ready the code is refused and the order becomes "not collected" with no refund', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    env.advance(3 * HOUR);
    try {
      const r = await scan(s.outlet, code.code);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'CODE_EXPIRED');
      await env.maintenance();
      assert.equal(await orderStatus(s.order.id), 'not_collected');
      assert.equal((await env.refundsForOrder(s.order.id)).length, 0);
      assert.equal((await env.query('SELECT * FROM handoff_codes WHERE order_id=$1', [s.order.id])).length, 0, 'expired codes are erased');
      assert.ok(!(await env.queue(s.outlet)).some(({ id, status: st }) => id === s.order.id && st === 'ready'));
      assert.equal((await env.notifications(s.customer.id, 'order_not_collected')).length, 1);
    } finally { env.advance(-3 * HOUR); }
    await env.db.query('DELETE FROM handoff_failures');
  });
  test('BE-62 · a courier pickup code is refused at 3h after Ready', async () => {
    const s = await env.assigned();
    await env.makeReady(s.outlet, s.order.id);
    const code = await courierCode(s);
    env.advance(3 * HOUR);
    try {
      const r = await scan(s.outlet, code.code);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'CODE_EXPIRED');
    } finally { env.advance(-3 * HOUR); }
    await env.db.query('DELETE FROM handoff_failures');
  });
  test('BE-62 · a drop-off code is refused at 2h after pickup', async () => {
    const s = await env.pickedUp();
    const code = await dropoffCode(s);
    env.advance(2 * HOUR);
    try {
      const r = await dropoff(s, code.code);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'CODE_EXPIRED');
    } finally { env.advance(-2 * HOUR); }
    await env.db.query('DELETE FROM handoff_failures');
  });
  test('BE-62 · a drop-off code still works at 1h59 after pickup', async () => {
    const s = await env.pickedUp();
    const code = await dropoffCode(s);
    env.advance(2 * HOUR - MINUTE);
    try { assert.equal((await dropoff(s, code.code)).status, 200); } finally { env.advance(-(2 * HOUR - MINUTE)); }
  });
});

describe('S09 · 8. Security (BE-62)', () => {
  test('BE-62 · 1000 issued codes are all different, long and random; short codes avoid look-alike characters', async () => {
    const s = await env.scenario({ ahead: 0 });
    const qr = new Set();
    const short = new Set();
    for (let i = 0; i < 1000; i += 1) {
      const code = await pickupCode(s);
      assert.match(code.code, /^[a-f0-9]{64}$/);
      assert.match(code.shortCode, /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);
      qr.add(code.code);
      short.add(code.shortCode);
    }
    assert.equal(qr.size, 1000);
    assert.ok(short.size >= 998, 'short codes are practically unique');
  });
  test('BE-62 · the database stores only hashes, never the code itself', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    const [row] = await env.query('SELECT * FROM handoff_codes WHERE order_id=$1', [s.order.id]);
    const stored = JSON.stringify(row);
    assert.ok(!stored.includes(code.code));
    assert.ok(!stored.includes(code.shortCode.replace('-', '')));
    assert.ok(!stored.includes(code.shortCode));
  });
  test('BE-62 · 10 wrong tries → slowed down (429) even with a valid code; allowed again after 10 minutes', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    for (let i = 0; i < 10; i += 1) assert.equal((await scan(s.outlet, `WRONG${i}X`)).status, 400);
    const blocked = await scan(s.outlet, code.code);
    assert.equal(blocked.status, 429);
    env.advance(10 * MINUTE);
    try { assert.equal((await scan(s.outlet, code.code)).status, 200); } finally { env.advance(-10 * MINUTE); }
  });
  test('BE-62 · wrong tries are counted per person', async () => {
    const s = await readyScenario();
    const colleague = await env.user({ customer: false, staffOf: s.outlet.id });
    for (let i = 0; i < 10; i += 1) await scan(s.outlet, `BAD${i}ZZ`);
    assert.equal((await scan(s.outlet, (await pickupCode(s)).code, colleague)).status, 200);
  });
});

describe('S09 · 9. Typed fallback code (decision 1)', () => {
  test('BE-63 · the short code works like the QR and is recorded as typed', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    assert.equal((await scan(s.outlet, code.shortCode)).status, 200);
    assert.equal((await env.one('SELECT method FROM handoff_records WHERE order_id=$1', [s.order.id])).method, 'typed');
  });
  test('BE-63 · typed codes ignore case, dashes and spaces', async () => {
    const s = await readyScenario();
    const code = await pickupCode(s);
    assert.equal((await scan(s.outlet, ` ${code.shortCode.replace('-', ' ').toLowerCase()} `)).status, 200);
  });
  test('BE-65 · typed drop-off code works with the same checks', async () => {
    const s = await env.pickedUp();
    const other = await env.pickedUp();
    assert.equal((await dropoff(s, (await dropoffCode(other)).shortCode)).status, 409);
    assert.equal((await dropoff(s, (await dropoffCode(s)).shortCode)).status, 200);
  });
  test('BE-63 · a wrong typed code → 400', async () => {
    const s = await readyScenario();
    assert.equal((await scan(s.outlet, 'AAA-AAA')).status, 400);
    await env.db.query('DELETE FROM handoff_failures');
  });
});

describe('S09 · 10. Customer can\'t be found at drop-off (decision 3)', () => {
  const arrive = async (s) => post(`/deliveries/${s.delivery.id}/arrived`, s.courier, await env.destinationPoint(s.delivery.id));
  const noShow = async (s, point) => post(`/deliveries/${s.delivery.id}/no-show`, s.courier, point ?? await env.destinationPoint(s.delivery.id));
  const respond = (s, body) => post(`/deliveries/${s.delivery.id}/no-show/respond`, s.customer, body);
  const waited = async () => {
    const s = await env.pickedUp({ fee: 2500 });
    assert.equal((await arrive(s)).status, 200);
    env.advance(10 * MINUTE);
    return s;
  };
  const reset = () => { env.clock.offset = 0; };

  test('BE-65 · "Arrived" outside the destination area is refused', async () => {
    const s = await env.pickedUp();
    const r = await post(`/deliveries/${s.delivery.id}/arrived`, s.courier, far());
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'NOT_AT_DESTINATION');
  });
  test('BE-65 · "Arrived" inside the area records the time and notifies the customer', async () => {
    const s = await env.pickedUp();
    const r = await arrive(s);
    assert.equal(r.status, 200);
    assert.ok(r.body.delivery.arrivedAt);
    assert.equal((await env.notifications(s.customer.id, 'courier_arrived')).length, 1);
  });
  test('BE-65 · "Arrived" before pickup is refused', async () => {
    const s = await env.assigned();
    assert.equal((await arrive(s)).status, 409);
  });
  test('BE-65 · no-show before the full 10 minutes is refused', async () => {
    const s = await env.pickedUp();
    await arrive(s);
    env.advance(10 * MINUTE - 1000);
    try {
      const r = await noShow(s);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'WAIT_NOT_OVER');
    } finally { reset(); }
  });
  test('BE-65 · no-show without tapping Arrived is refused', async () => {
    const s = await env.pickedUp();
    assert.equal((await noShow(s)).body.error.code, 'NOT_ARRIVED');
  });
  test('BE-65 · leaving the area resets the wait timer', async () => {
    const s = await env.pickedUp();
    await arrive(s);
    env.advance(5 * MINUTE);
    try {
      assert.equal((await post(`/deliveries/${s.delivery.id}/location`, s.courier, far())).body.insideArea, false);
      env.advance(5 * MINUTE);
      assert.equal((await noShow(s)).body.error.code, 'NOT_ARRIVED');
    } finally { reset(); }
  });
  test('BE-65 · no-show tapped from outside the area is refused', async () => {
    const s = await waited();
    try { assert.equal((await noShow(s, far())).body.error.code, 'NOT_AT_DESTINATION'); } finally { reset(); }
  });
  test('BE-65 · customer answers "not here" → no-show: courier paid once, no refund, told where the food is', async () => {
    const s = await waited();
    try {
      assert.equal((await noShow(s)).status, 200);
      assert.equal((await env.notifications(s.customer.id, 'no_show_check')).length, 1);
      const r = await respond(s, { present: false });
      assert.equal(r.body.delivery.status, 'no_show');
      assert.equal(await earnings(s.courier), 2375);
      assert.equal((await env.refundsForOrder(s.order.id)).length, 0);
      const [note] = await env.notifications(s.customer.id, 'no_show_confirmed');
      assert.match(note.message, /Library front desk/);
      assert.equal((await respond(s, { present: false })).status, 409);
    } finally { reset(); }
  });
  test('BE-65 · no answer within 5 minutes → no-show confirmed (4m59 still waiting)', async () => {
    const s = await waited();
    try {
      await noShow(s);
      env.advance(5 * MINUTE - 1000);
      await env.maintenance();
      assert.equal(await status(s.delivery.id), 'no_show_pending');
      env.advance(1000);
      await env.maintenance();
      assert.equal(await status(s.delivery.id), 'no_show');
      assert.equal(await earnings(s.courier), 2375);
    } finally { reset(); }
  });
  test('BE-65 · customer says "I\'m here" but is far away → no-show confirmed', async () => {
    const s = await waited();
    try {
      await noShow(s);
      const r = await respond(s, { present: true, ...far() });
      assert.equal(r.body.delivery.status, 'no_show');
      assert.equal(await earnings(s.courier), 2375);
    } finally { reset(); }
  });
  test('BE-65 · customer says "I\'m here" inside the area → 5-minute meeting; pins shared; QR finishes it', async () => {
    const s = await waited();
    try {
      await noShow(s);
      const point = await env.destinationPoint(s.delivery.id);
      const r = await respond(s, { present: true, ...point });
      assert.equal(r.body.delivery.status, 'meeting');
      assert.equal(r.body.delivery.meetingUntil - Date.now() - env.clock.offset <= 5 * MINUTE, true);
      const seen = await env.api(`/deliveries/${s.delivery.id}/location`, { as: s.courier });
      assert.deepEqual([seen.body.location.lat, seen.body.location.lng], [point.lat, point.lng]);
      assert.equal((await dropoff(s, (await dropoffCode(s)).code)).status, 200);
      assert.equal(await status(s.delivery.id), 'delivered');
    } finally { reset(); }
  });
  test('BE-65 · meeting ends without a QR → money frozen for the admin and a dispute recorded', async () => {
    const s = await waited();
    try {
      await noShow(s);
      await respond(s, { present: true, ...(await env.destinationPoint(s.delivery.id)) });
      env.advance(5 * MINUTE);
      await env.maintenance();
      const d = await env.one('SELECT status, fee_state FROM deliveries WHERE id=$1', [s.delivery.id]);
      assert.deepEqual([d.status, d.fee_state], ['problem', 'frozen']);
      assert.equal((await env.query('SELECT * FROM no_show_disputes WHERE delivery_id=$1', [s.delivery.id])).length, 1);
      assert.equal(await earnings(s.courier), 0);
    } finally { reset(); }
  });
  test('BE-65 · answering needs true/false (400) and valid coordinates when present (400)', async () => {
    const s = await waited();
    try {
      await noShow(s);
      assert.equal((await respond(s, {})).status, 400);
      assert.equal((await respond(s, { present: 'yes' })).status, 400);
      assert.equal((await respond(s, { present: true })).status, 400);
      assert.equal((await post(`/deliveries/${s.delivery.id}/no-show/respond`, await env.customer(), { present: false })).status, 403);
    } finally { reset(); }
  });
  test('BE-65 · a late QR scan while the no-show question is open still delivers', async () => {
    const s = await waited();
    try {
      await noShow(s);
      assert.equal((await dropoff(s, (await dropoffCode(s)).code)).status, 200);
      assert.equal((await respond(s, { present: false })).status, 409);
      assert.equal(await earnings(s.courier), 2375);
    } finally { reset(); }
  });
  test(`BE-65 · "not here" answer vs late QR at the same instant (×${RACE_ROUNDS}) → one outcome, paid once`, async () => {
    const rounds = [];
    for (let i = 0; i < RACE_ROUNDS; i += 1) rounds.push(await env.pickedUp());
    for (const s of rounds) await arrive(s);
    env.advance(10 * MINUTE);
    try {
      await Promise.all(rounds.map(async (s) => {
        await noShow(s);
        const code = (await dropoffCode(s)).code;
        const [answer, scanned] = await Promise.all([respond(s, { present: false }), dropoff(s, code)]);
        assert.equal([answer.status, scanned.status].filter((c) => c === 200).length, 1);
        assert.equal(await status(s.delivery.id), scanned.status === 200 ? 'delivered' : 'no_show');
        assert.equal(await earnings(s.courier), 2375);
      }));
    } finally { reset(); }
    await env.db.query('DELETE FROM handoff_failures');
  });
  test('BE-65 · 3 disputed no-shows in 30 days flag both people for the admin', async () => {
    const courier = await env.courier();
    const customer = await env.customer();
    const admin = await env.admin();
    for (let i = 0; i < 3; i += 1) {
      const { delivery: { id } } = await env.pickedUp();
      await env.db.query("INSERT INTO no_show_disputes(delivery_id,courier_id,customer_id,created_at) VALUES ($1,$2,$3,now())", [id, courier.id, customer.id]);
    }
    const flags = (await env.api('/admin/delivery-flags', { as: admin })).body.flags;
    assert.ok(flags.some(({ accountId, role }) => accountId === courier.id && role === 'courier'));
    assert.ok(flags.some(({ accountId, role }) => accountId === customer.id && role === 'customer'));
    assert.equal((await env.api('/admin/delivery-flags', { as: customer })).status, 403);
  });
  test('BE-65 · 2 disputes are not enough to flag', async () => {
    const admin = await env.admin();
    const s = await env.pickedUp();
    for (let i = 0; i < 2; i += 1) {
      await env.db.query("INSERT INTO no_show_disputes(delivery_id,courier_id,customer_id,created_at) VALUES ($1,$2,$3,now())", [s.delivery.id, s.courier.id, s.customer.id]);
    }
    const flags = (await env.api('/admin/delivery-flags', { as: admin })).body.flags;
    assert.ok(!flags.some(({ accountId }) => accountId === s.courier.id));
  });
});

void DAY;
