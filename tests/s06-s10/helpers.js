/** Shared setup for the S06–S10 tests: a fresh database per file, a real HTTP server, a movable clock and test users. */
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { createApp } from '../../server/app.js';
import { toGeo } from '../../server/campus-geo.js';
import { runDeliveryMaintenance } from '../../server/delivery.js';
import { digest, migrate } from '../../server/platform.js';
import { seed } from '../../server/seed.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const repeat = (times, run) => Promise.all(Array.from({ length: times }, (_, index) => run(index)));
export const RACE_ROUNDS = 20;

/** Default test menu. Prices are EGP like the real catalog; the API reports piastres for S06–S10 money. */
const MENU = [
  { id: 'burger', name: 'Burger', price: 150, prepMinutes: 5, available: true, category: 'Mains',
    options: [{ id: 'size', name: 'Size', choices: [
      { id: 'regular', name: 'Regular', priceDelta: 0, prepDelta: 0 },
      { id: 'large', name: 'Large', priceDelta: 20, prepDelta: 1 }] }] },
  { id: 'fries', name: 'Fries', price: 40, prepMinutes: 2, available: true, category: 'Sides', options: [] },
  { id: 'soda', name: 'Soda', price: 25, prepMinutes: 1, available: true, category: 'Drinks', options: [] },
  { id: 'tea', name: 'Tea', price: 25, prepMinutes: 1, available: true, category: 'Drinks', options: [] },
  { id: 'juice', name: 'Juice', price: 25.5, prepMinutes: 1, available: true, category: 'Drinks', options: [] },
  { id: 'cake', name: 'Cake', price: 60, prepMinutes: 1, available: false, category: 'Desserts', options: [] },
];

/** Create the environment for one test file. */
export async function setup(name) {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL (for example postgres://you@127.0.0.1:5432/otlobauc_test) in .env');
  const url = new URL(process.env.TEST_DATABASE_URL);
  const dbName = `${url.pathname.slice(1) || 'otlobauc_test'}_${name}`;
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();
  url.pathname = `/${dbName}`;
  const db = new pg.Pool({ connectionString: url.toString(), max: 40 });
  await migrate(db);
  await seed(db);

  const clock = { offset: 0, now() { return new Date(Date.now() + this.offset); } };
  const payments = { mode: 'paid', refundMode: 'paid', charges: 0, chargedCheckouts: [], refunds: [] };
  const errors = [];
  const provider = {
    name: 'simulated',
    async charge(checkout) {
      payments.charges += 1;
      payments.chargedCheckouts.push(checkout.id);
      if (payments.mode === 'pending') return null;
      return { id: `simulated:${checkout.id}`, checkoutId: checkout.id, amount: checkout.total, outcome: payments.mode };
    },
    async lookup() { return null; },
    async refund(refund) {
      payments.refunds.push(refund.id);
      return { reference: `simulated:${refund.id}`, state: payments.refundMode };
    },
  };
  const secret = 'otlobauc-s06-s10-test-secret';
  const app = createApp(db, {
    origin: 'http://localhost:5173', paymentSecret: secret, provider, clock, log: (event) => { if (event.event === 'request_failed') errors.push(event); },
    limits: { perMinute: 1e7, authPer15Minutes: 1e7 }, handoffLimit: { max: 10, windowMs: 10 * MINUTE },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;

  const env = {
    db, clock, payments, errors,
    async api(path, { method = 'GET', body, as, headers = {}, raw } = {}) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(as && { Cookie: as.cookie }), ...headers },
        body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : {} };
    },
    query: (sql, params) => db.query(sql, params).then(({ rows }) => rows),
    one: (sql, params) => db.query(sql, params).then(({ rows }) => rows[0]),
    advance(ms) { clock.offset += ms; },
    maintenance: () => runDeliveryMaintenance(db, { clock }),

    /** Create a signed-in user. */
    async user({ customer = true, courier = false, admin = false, staffOf = null, name = 'Test User' } = {}) {
      const id = randomUUID();
      const phone = `010${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
      await db.query(
        `INSERT INTO accounts(id,email,name,phone,affiliation,password_hash,email_verified) VALUES ($1,$2,$3,$4,'student','unused:unused',true)`,
        [id, `${id}@aucegypt.edu`, name, phone],
      );
      const roles = [];
      if (customer) roles.push('customer');
      if (courier) roles.push('courier');
      if (admin) roles.push('admin');
      if (staffOf) roles.push('restaurant');
      for (const role of roles) await db.query('INSERT INTO account_roles VALUES ($1,$2)', [id, role]);
      for (const kind of ['customer', 'courier'].filter((k) => roles.includes(k))) {
        await db.query("INSERT INTO verification_reviews(id,account_id,kind,status) VALUES ($1,$2,$3,'approved')", [randomUUID(), id, kind]);
      }
      if (staffOf) await db.query('INSERT INTO outlet_staff VALUES ($1,$2)', [staffOf, id]);
      const token = randomBytes(32).toString('hex');
      await db.query('INSERT INTO sessions VALUES ($1,$2,$3)', [digest(token), id, new Date(Date.now() + 100 * DAY)]);
      return { id, phone, cookie: `otlobauc_session=${token}` };
    },
    customer: () => env.user(),
    courier: () => env.user({ courier: true, name: 'Test Courier' }),
    admin: () => env.user({ customer: false, admin: true }),

    /** A fresh outlet with its own queue and staff member. */
    async outlet({ menu = MENU, buildingId = 'campus-center', open = true } = {}) {
      const id = `t-${randomUUID().slice(0, 8)}`;
      await db.query('INSERT INTO outlets(id,details) VALUES ($1,$2)', [id, { name: `Outlet ${id}`, open, buildingId, emoji: '🍔', code: id }]);
      for (const item of menu) await db.query('INSERT INTO menu_items(outlet_id,id,details) VALUES ($1,$2,$3)', [id, item.id, item]);
      const staff = await env.user({ customer: false, staffOf: id, name: 'Staff' });
      return { id, staff };
    },

    async walkIns(outlet, count) {
      for (let i = 0; i < count; i += 1) {
        const r = await env.api(`/outlets/${outlet.id}/walk-ins`, { method: 'POST', as: outlet.staff, body: { lines: [{ itemId: 'soda', qty: 1 }] } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
      }
    },

    /** Place and pay a food order. Returns the order view (total in EGP, as the existing API does). */
    async order(customer, outlet, lines = [{ itemId: 'burger', qty: 2 }], method = 'card') {
      const r = await env.api('/orders', { method: 'POST', as: customer, body: { outletId: outlet.id, lines, paymentMethod: method, idempotencyKey: randomUUID() } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body.order;
    },

    /** An outlet whose queue has `ahead` orders before the customer's paid order. */
    async scenario({ ahead = 3, lines, method } = {}) {
      const outlet = await env.outlet();
      const customer = await env.customer();
      await env.walkIns(outlet, ahead);
      const order = await env.order(customer, outlet, lines, method);
      return { outlet, customer, order };
    },

    async queue(outlet) {
      const r = await env.api(`/outlets/${outlet.id}/queue`, { as: outlet.staff });
      return r.body.orders;
    },

    /** Mark the order being prepared as Ready (the next one starts automatically). */
    async readyNext(outlet) {
      const preparing = (await env.queue(outlet)).find(({ status }) => status === 'preparing');
      if (!preparing) return null;
      const r = await env.api(`/outlets/${outlet.id}/queue/${preparing.id}/ready`, { method: 'POST', as: outlet.staff, body: {} });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return preparing.id;
    },

    /** Advance the kitchen until this order is Ready. */
    async makeReady(outlet, orderId) {
      for (let i = 0; i < 100; i += 1) {
        const { status } = await env.one('SELECT status FROM orders WHERE id=$1', [orderId]);
        if (status === 'ready') return;
        if (status !== 'queued' && status !== 'preparing') throw new Error(`order is ${status}`);
        await env.readyNext(outlet);
      }
      throw new Error('order never became ready');
    },

    /** Send a signed simulated provider callback. */
    async webhook(checkoutId, outcome, amount) {
      const raw = JSON.stringify({ id: randomUUID(), checkoutId, outcome, amount });
      const signature = createHmac('sha256', secret).update(raw).digest('hex');
      return env.api('/payments/webhook', { method: 'POST', raw, headers: { 'X-Payment-Signature': signature } });
    },

    geo: (x, y) => toGeo({ x, y }),
    async destinationPoint(deliveryId) {
      const d = await env.one('SELECT pin_x, pin_y FROM deliveries WHERE id=$1', [deliveryId]);
      return toGeo({ x: Number(d.pin_x), y: Number(d.pin_y) });
    },

    address: (overrides = {}) => ({ buildingId: 'library', floor: '2', room: '204', notes: 'Near the stairs', feePiastres: 2500, ...overrides }),

    async requestDelivery(customer, order, overrides) {
      const r = await env.api(`/orders/${order.id}/delivery`, { method: 'POST', as: customer, body: env.address(overrides) });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body.delivery;
    },

    /** Request a delivery, have a courier accept it and the customer pay → assigned. */
    async assigned({ ahead = 0, fee = 2500, method = 'card', scenario } = {}) {
      const s = scenario ?? await env.scenario({ ahead });
      const courier = await env.courier();
      const delivery = await env.requestDelivery(s.customer, s.order, { feePiastres: fee });
      const offer = await env.api(`/deliveries/${delivery.id}/accept`, { method: 'POST', as: courier, body: {} });
      assert.equal(offer.status, 201, JSON.stringify(offer.body));
      const paid = await env.api(`/deliveries/${delivery.id}/offers/${offer.body.offer.id}/accept`, {
        method: 'POST', as: s.customer, body: { paymentMethod: method, idempotencyKey: randomUUID() } });
      assert.equal(paid.status, 200, JSON.stringify(paid.body));
      assert.equal(paid.body.delivery.status, 'assigned');
      return { ...s, courier, delivery: paid.body.delivery };
    },

    /** Assigned delivery whose food was picked up by the courier at the outlet. */
    async pickedUp(options) {
      const s = await env.assigned(options);
      await env.makeReady(s.outlet, s.order.id);
      const code = await env.api(`/deliveries/${s.delivery.id}/pickup-code`, { as: s.courier });
      assert.equal(code.status, 200, JSON.stringify(code.body));
      const scan = await env.api(`/outlets/${s.outlet.id}/handoffs/scan`, { method: 'POST', as: s.outlet.staff, body: { code: code.body.code } });
      assert.equal(scan.status, 200, JSON.stringify(scan.body));
      return s;
    },

    async wallet(user) {
      const r = await env.api('/wallet', { as: user });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    },

    /** Refund rows for an order's payments (food and edits). */
    refundsForOrder: (orderId) => env.query(
      `SELECT r.* FROM refunds r JOIN checkouts c ON c.id=r.checkout_id
       WHERE (c.purpose='order' AND c.order_id=$1) OR (c.purpose='order_edit' AND c.target_order_id=$1) ORDER BY r.updated_at`, [orderId]),
    refundsForCheckout: (checkoutId) => env.query('SELECT * FROM refunds WHERE checkout_id=$1', [checkoutId]),
    notifications: (recipientId, kind) => env.query('SELECT * FROM notification_requests WHERE recipient_id=$1 AND kind=$2', [recipientId, kind]),
    async courierShare(fee) { return Math.floor((fee * 95) / 100); },

    async close() {
      await new Promise((resolve) => server.close(resolve));
      await db.end();
    },
  };
  return env;
}

export { assert, randomUUID };
