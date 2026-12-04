/** Exercise the Milestone 2 HTTP contract against a disposable PostgreSQL database. */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';
import Stripe from 'stripe';
import { createApp } from './app.js';
import { deliverAccountMail } from './mail.js';
import { migrate } from './platform.js';
import { seed } from './seed.js';
import { simulatedPayments } from './payments.js';
import { stripeSandboxPayments } from './stripe-checkout.js';
import { snapshotCart } from './catalog.js';

test('separate cart variants retain their prices and preparation times when option IDs contain punctuation', () => {
  const option = (id, choices) => ({ id, name: id, choices });
  const choice = (id, priceDelta, prepDelta) => ({ id, name: id, priceDelta, prepDelta });
  const outlet = {
    id: 'outlet', open: true,
    menu: [{ id: 'item', name: 'Item', price: 10, prepMinutes: 2, available: true, options: [
      option('a', [choice('x,b:y', 5, 1), choice('x', 0, 0)]),
      option('b', [choice('z', 0, 0), choice('y,b:z', 10, 2)]),
    ] }],
  };
  const lines = snapshotCart(outlet, [
    { itemId: 'item', qty: 1, choices: { a: 'x,b:y', b: 'z' } },
    { itemId: 'item', qty: 1, choices: { a: 'x', b: 'y,b:z' } },
  ]);
  assert.deepEqual(lines.map(({ qty, unitPrice, prepMinutes }) => [qty, unitPrice, prepMinutes]), [[1, 15, 3], [1, 20, 4]]);
});

test('T08–T11: orders persist, invalid input fails, and reads require ownership', async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Set TEST_DATABASE_URL to a disposable database.');
  const db = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const log = () => {};
  const config = { origin: 'http://localhost:5173', paymentSecret: 'local-integration-test-secret', log };
  let server;
  const start = async (provider) => {
    server = createApp(db, { ...config, provider }).listen(0, '127.0.0.1');
    await once(server, 'listening');
  };
  const request = async (path, { method = 'GET', body, cookie, headers, rawBody } = {}) => {
    const multipart = body instanceof FormData;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { ...(!multipart && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }), ...headers },
      body: rawBody ?? (multipart || body === undefined ? body : JSON.stringify(body)),
    });
    const data = response.status === 204 ? {} : await response.json();
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], body: data };
  };
  const login = async (email, password = 'demo1234') => request('/auth/login', { method: 'POST', body: { email, password } });
  try {
    await migrate(db);
    await seed(db);
    await start();
    assert.equal((await login('salma.demo@aucegypt.edu', 'incorrect')).status, 401);
    const owner = await login('salma.demo@aucegypt.edu');
    const other = await login('karim.demo@aucegypt.edu');
    assert.equal(owner.status, 200);
    assert.equal((await request('/orders/missing', { cookie: owner.cookie })).status, 404);
    const body = { outletId: 'outlet-a', lines: [], paymentMethod: 'card', idempotencyKey: crypto.randomUUID() };
    const post = (values) => request('/orders', { method: 'POST', body: values, cookie: owner.cookie });
    assert.equal((await post(body)).status, 400);
    body.lines = [{ itemId: 'latte', qty: 2, choices: { size: 'large' } }];
    const results = await Promise.all([post(body), post(body)]);
    const order = results.find((result) => result.status === 201)?.body.order;
    assert.ok(order);
    assert.ok(results.every((result) => result.body.order.id === order.id));
    assert.equal(order.total, 190);
    await new Promise((resolve) => server.close(resolve));
    await start();
    const reloaded = await request(`/orders/${order.id}`, { cookie: owner.cookie });
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.body.order.seq, order.seq);
    assert.deepEqual(reloaded.body.order.lines, order.lines);
    assert.equal((await request(`/orders/${order.id}`, { cookie: other.cookie })).status, 403);

    const staff = await login('lina.staff@aucegypt.edu');
    const prefix = '/outlets/outlet-a';
    const change = (path, method, body, cookie = staff.cookie) => request(path, { method, body, cookie });
    assert.equal((await change('/outlets/outlet-b/menu', 'POST', {})).status, 403);
    const creation = await change(`${prefix}/menu`, 'POST', { name: 'Integration Coffee', price: 20, prepMinutes: 2 });
    assert.equal(creation.status, 201);
    const itemId = creation.body.item.id;
    const itemPath = `${prefix}/menu/${itemId}`;
    assert.equal((await change(itemPath, 'PATCH', { price: 25 })).body.item.price, 25);
    const staffOrder = () => change(`${prefix}/walk-ins`, 'POST', { lines: [{ itemId, qty: 1 }] });
    const admissions = await Promise.all([staffOrder(), staffOrder()]);
    assert.ok(admissions.every(({ status }) => status === 201));
    assert.equal((await change(itemPath, 'DELETE')).status, 204);
    const catalog = await request(`${prefix}/menu`);
    assert.ok(!catalog.body.outlet.menu.some(({ id }) => id === itemId));
    const queue = (await request(`${prefix}/queue`, { cookie: staff.cookie })).body.orders;
    const active = queue.find(({ status }) => status === 'preparing');
    const next = queue.filter(({ status }) => status === 'queued').sort((a, b) => a.seq - b.seq)[0];
    const ready = () => change(`${prefix}/queue/${active.id}/ready`, 'POST', {});
    const transitions = await Promise.all([ready(), ready()]);
    assert.deepEqual(transitions.map(({ status }) => status).sort(), [200, 409]);
    const progressed = (await request(`${prefix}/queue`, { cookie: staff.cookie })).body.orders;
    assert.deepEqual(progressed.filter(({ status }) => status === 'preparing').map(({ id }) => id), [next.id]);
    for (const admission of admissions) {
      const walkIn = progressed.find(({ id }) => id === admission.body.orderId);
      assert.equal(walkIn.lines[0].unitPrice, 25);
    }

    await new Promise((resolve) => server.close(resolve));
    await start(simulatedPayments('pending'));
    const pending = await post({ ...body, paymentMethod: 'apple_pay', idempotencyKey: randomUUID() });
    assert.equal(pending.status, 202);
    const event = {
      id: randomUUID(), checkoutId: pending.body.payment.id, outcome: 'paid', amount: 19000,
    };
    const rawBody = JSON.stringify(event);
    const signature = createHmac('sha256', config.paymentSecret).update(rawBody).digest('hex');
    const callback = (signed) => request('/payments/webhook', {
      method: 'POST', headers: { 'X-Payment-Signature': signed }, rawBody,
    });
    assert.equal((await callback('0'.repeat(64))).status, 401);
    assert.deepEqual((await Promise.all([callback(signature), callback(signature)])).map(({ status }) => status), [204, 204]);
    const settledPath = `/checkouts/${event.checkoutId}`;
    assert.equal((await request(settledPath, { cookie: other.cookie })).status, 404);
    const settled = await request(settledPath, { cookie: owner.cookie });
    assert.equal(settled.body.payment.state, 'paid');
    assert.notEqual(settled.body.order.id, order.id);

    const signup = new FormData();
    const email = `alumni-${randomUUID()}@example.com`;
    for (const [key, value] of Object.entries({
      email, name: 'Fictional Alumni', phone: '01005550121', affiliation: 'alumni',
      password: 'fictional-password', confirm: 'fictional-password', noAucEmail: true,
    })) signup.set(key, value);
    signup.set('idFile', new Blob(['%PDF-fictional'], { type: 'application/pdf' }), 'demo.pdf');
    const registered = await request('/auth/register', { method: 'POST', body: signup });
    assert.equal(registered.status, 201);
    const review = `/admin/applications/${registered.body.user.id}/customer`;
    const applicationId = registered.body.user.verification.applicationIds.customer;
    const approval = { decision: 'approved', applicationId };
    assert.equal((await request(`${review}/${applicationId}/document`, { cookie: owner.cookie })).status, 403);
    assert.equal((await change(`${review}/review`, 'POST', approval, registered.cookie)).status, 403);
    const admin = await login('yara.admin@aucegypt.edu');
    assert.equal((await change(`${review}/review`, 'POST', approval, admin.cookie)).status, 200);
    assert.equal((await request('/orders', { method: 'POST', body, cookie: registered.cookie })).status, 403);
    const sent = [];
    await deliverAccountMail(db, async (message) => sent.push(message), log);
    const verification = sent.find((message) => message.recipient === email && message.kind === 'verify');
    assert.ok(verification);
    const verify = () => request('/auth/verify', { method: 'POST', body: { token: verification.token } });
    assert.equal((await verify()).status, 200);
    assert.equal((await verify()).status, 400);
    assert.equal((await request('/workspace', { cookie: registered.cookie })).body.user.emailVerified, true);
    assert.equal((await request('/auth/recover/request', { method: 'POST', body: { email } })).status, 202);
    await deliverAccountMail(db, async (message) => sent.push(message), log);
    const recovery = sent.find((message) => message.recipient === email && message.kind === 'recover');
    assert.ok(recovery);
    const reset = await request('/auth/recover', { method: 'POST', body: { token: recovery.token, password: 'changed-password' } });
    assert.equal(reset.status, 200);
    assert.equal((await request('/workspace', { cookie: registered.cookie })).body.user, null);
    assert.equal((await login(email, 'fictional-password')).status, 401);
    assert.equal((await login(email, 'changed-password')).status, 200);
    const refundInput = { amountPiastres: 1000, idempotencyKey: randomUUID() };
    const createRefund = () => change(`/admin/checkouts/${event.checkoutId}/refunds`, 'POST', refundInput, admin.cookie);
    const refunds = await Promise.all([createRefund(), createRefund()]);
    assert.ok(refunds.every(({ status }) => status === 200));
    const refundStatus = await request(`/checkouts/${event.checkoutId}/refunds`, { cookie: owner.cookie });
    assert.equal(refundStatus.body.refunds.length, 1);
    assert.equal(refundStatus.body.refunds[0].attempts, 1);
    assert.equal(refundStatus.body.refunds[0].state, 'failed');
    assert.equal(refundStatus.body.refunds[0].amount, 10);

    await new Promise((resolve) => server.close(resolve));
    const secretKey = 'sk_test_local_fixture';
    const webhookSecret = 'whsec_local_stripe_fixture';
    const webhooks = new Stripe(secretKey).webhooks;
    let session;
    let creates = 0;
    let rejectCreate = false;
    let refundOutcome = 'succeeded';
    const stripe = {
      webhooks,
      checkout: { sessions: {
        async create(params, options) {
          creates += 1;
          if (rejectCreate) throw Object.assign(new Error('Stripe declined to open checkout'), { type: 'StripeInvalidRequestError' });
          assert.equal(options.idempotencyKey, `otlobauc-checkout-v2:${params.client_reference_id}`);
          assert.equal(params.line_items[0].price_data.unit_amount, 19000);
          assert.equal(params.line_items[0].price_data.currency, 'egp');
          assert.deepEqual(params.allowed_payment_method_types, ['card']);
          assert.match(params.success_url, /#\/checkout\?checkout=/);
          session = {
            id: `cs_test_${randomUUID()}`, livemode: false, mode: 'payment',
            currency: 'egp', amount_total: 19000, metadata: params.metadata, client_reference_id: params.client_reference_id,
            status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/c/pay/test',
          };
          return session;
        },
        async retrieve(id) {
          assert.equal(id, session.id);
          return session;
        },
        async expire(id) {
          assert.equal(id, session.id);
          session = { ...session, status: 'expired', url: null };
          return session;
        },
      } },
      refunds: { async create(params) {
        assert.equal(params.payment_intent, 'pi_stripe_fixture');
        assert.ok([1000, 18000].includes(params.amount));
        return { id: `re_${randomUUID()}`, status: refundOutcome };
      } },
    };
    await start(stripeSandboxPayments({ secretKey, webhookSecret, origin: config.origin, stripe }));
    const stripeInput = { ...body, idempotencyKey: randomUUID(), paymentMethod: 'card' };
    const hosted = await post(stripeInput);
    assert.equal(hosted.status, 202);
    assert.equal(hosted.body.payment.checkoutUrl, session.url);
    assert.equal(hosted.body.order, undefined);
    assert.equal((await post(stripeInput)).body.payment.id, hosted.body.payment.id);
    assert.equal((await post({ ...stripeInput, idempotencyKey: randomUUID() })).body.payment.id, hosted.body.payment.id);
    const differentCart = await post({ ...stripeInput, idempotencyKey: randomUUID(), lines: [{ itemId: 'latte', qty: 1 }] });
    assert.equal(differentCart.status, 409);
    assert.equal(differentCart.body.payment.id, hosted.body.payment.id);
    assert.equal(creates, 1);
    const hostedPath = `/checkouts/${hosted.body.payment.id}`;
    assert.equal((await request(hostedPath, { cookie: other.cookie })).status, 404);
    assert.equal((await request(hostedPath, { cookie: owner.cookie })).body.payment.state, 'pending');
    session = { ...session, status: 'complete', payment_status: 'paid', payment_intent: 'pi_stripe_fixture' };
    const stripeEvent = JSON.stringify({
      id: 'evt_fixture', type: 'checkout.session.completed', livemode: false, data: { object: session },
    });
    const sendStripe = (secret) => request('/payments/stripe/webhook', {
      method: 'POST', rawBody: stripeEvent,
      headers: { 'Stripe-Signature': webhooks.generateTestHeaderString({ payload: stripeEvent, secret }) },
    });
    assert.equal((await sendStripe('wrong-secret')).status, 401);
    const [callbackResult, pollResult] = await Promise.all([
      sendStripe(webhookSecret), request(hostedPath, { cookie: owner.cookie }),
    ]);
    assert.equal(callbackResult.status, 204);
    assert.equal((await sendStripe(webhookSecret)).status, 204);
    const confirmed = await request(hostedPath, { cookie: owner.cookie });
    assert.equal(confirmed.body.payment.state, 'paid');
    assert.equal(confirmed.body.order.payment.provider, 'stripe_sandbox');
    assert.equal(confirmed.body.order.id, pollResult.body.order.id);
    const stripeRefund = await change(`${hostedPath.replace('/checkouts', '/admin/checkouts')}/refunds`, 'POST',
      { ...refundInput, idempotencyKey: randomUUID() }, admin.cookie);
    assert.equal(stripeRefund.body.refund.state, 'paid');
    const refundPath = `/admin/checkouts/${hosted.body.payment.id}/refunds`;
    refundOutcome = 'failed';
    const failedRefund = await change(refundPath, 'POST', { amountPiastres: 18000, idempotencyKey: randomUUID() }, admin.cookie);
    assert.equal(failedRefund.body.refund.state, 'failed');
    refundOutcome = 'succeeded';
    const replacement = await change(refundPath, 'POST', { amountPiastres: 18000, idempotencyKey: randomUUID() }, admin.cookie);
    assert.equal(replacement.body.refund.state, 'paid');
    const abandoned = await post({ ...stripeInput, idempotencyKey: randomUUID() });
    assert.equal(abandoned.status, 202);
    const canceled = await change(`/checkouts/${abandoned.body.payment.id}/cancel`, 'POST', {}, owner.cookie);
    assert.equal(canceled.body.payment.state, 'failed');
    assert.equal(canceled.body.order, undefined);
    assert.equal((await post({ ...stripeInput, paymentMethod: 'apple_pay', idempotencyKey: randomUUID() })).status, 400);
    rejectCreate = true;
    const unavailable = await post({ ...stripeInput, idempotencyKey: randomUUID() });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error.code, 'PAYMENT_PENDING');
    const unopened = await change(`/checkouts/${unavailable.body.payment.id}/cancel`, 'POST', {}, owner.cookie);
    assert.equal(unopened.body.payment.state, 'failed');
    assert.equal(unopened.body.order, undefined);
    rejectCreate = false;
    const replacementCheckout = await post({ ...stripeInput, idempotencyKey: randomUUID() });
    assert.equal(replacementCheckout.status, 202);
    const cleanup = await change(`/checkouts/${replacementCheckout.body.payment.id}/cancel`, 'POST', {}, owner.cookie);
    assert.equal(cleanup.body.payment.state, 'failed');
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await db.end();
  }
});
