import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../../server/app.js';
import { seed } from '../../server/seed.js';
import { reliabilityScore } from '../../server/reliability.js';

assert.equal(reliabilityScore({ completed: 4, cancellations: 0, missedPickups: 0, rating: 5 }).label, 'New courier');
assert.equal(reliabilityScore({ completed: 5, cancellations: 0, missedPickups: 0, rating: 5 }).score, 100);
assert.ok(reliabilityScore({ completed: 5, cancellations: 1, missedPickups: 1, rating: 4 }).score < 100);

const raw = new PGlite();
const db = {
  query: (...args) => raw.query(...args),
  connect: async () => ({ query: (...args) => raw.query(...args), release() {} }),
};
for (const file of (await readdir('./server/migrations')).filter((name) => name.endsWith('.sql')).sort()) {
  await raw.exec(await readFile('./server/migrations/' + file, 'utf8'));
}
await seed(db);
const app = createApp(db, { origin: 'http://localhost:5173', paymentSecret: 'test-secret', log: () => {} });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api`;
async function call(path, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(base + path, {
    method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0],
    body: await response.json() };
}
async function login(email) {
  const response = await call('/auth/login', { method: 'POST', body: { email, password: 'demo1234' } });
  assert.equal(response.status, 200);
  return response.cookie;
}
async function readWithin(reader, ms) {
  let timer;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Live refresh timed out')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
try {
  const customer = await login('omar.demo@aucegypt.edu');
  const courier = await login('karim.demo@aucegypt.edu');
  const admin = await login('yara.admin@aucegypt.edu');
  const initial = await call('/workspace', { cookie: customer });
  assert.equal(initial.status, 200);
  assert.ok(Array.isArray(initial.body.notifications));
  assert.ok(Array.isArray(initial.body.supportCases));
  assert.equal((await call('/admin/overview', { cookie: customer })).status, 403);
  assert.equal((await call('/admin/overview', { cookie: admin })).status, 200);
  assert.equal((await call('/admin/records/orders?limit=1', { cookie: admin })).body.records.length, 1);
  assert.equal((await call('/assistant/interpret', { method: 'POST', cookie: customer,
    body: { text: 'where is my order', confidence: 0.2 } })).body.kind, 'clarify');
  assert.equal((await call('/assistant/interpret', { method: 'POST', cookie: customer,
    body: { text: 'where is my order' } })).body.kind, 'text');
  const supportFallback = await call('/support/answer', { method: 'POST', cookie: customer,
    body: { question: 'Can someone help me?' } });
  assert.equal(supportFallback.body.mode, 'unavailable');

  const submitted = await call('/support/cases', { method: 'POST', cookie: customer,
    body: { reason: 'Please review my delivery', orderId: 'ord-2002',
      transcript: [{ from: 'user', text: 'Please help' }] } });
  assert.equal(submitted.status, 201);
  const caseId = submitted.body.case.id;
  assert.equal((await call('/admin/support/cases', { cookie: customer })).status, 403);
  assert.equal((await call(`/admin/support/cases/${caseId}/resolve`, {
    method: 'POST', cookie: customer, body: { outcome: 'no_action', note: 'Unauthorized' },
  })).status, 403);
  assert.ok((await raw.query("SELECT 1 FROM admin_action_audit WHERE outcome='denied' AND actor_id='u-omar'")).rowCount);
  assert.equal((await call('/admin/support/cases', { cookie: admin })).body.cases[0].id, caseId);
  const resolved = await call(`/admin/support/cases/${caseId}/resolve`, {
    method: 'POST', cookie: admin, body: { outcome: 'no_action', note: 'Reviewed' },
  });
  assert.equal(resolved.status, 200);
  assert.equal((await call('/support/cases', { cookie: customer })).body.cases[0].status, 'resolved');
  assert.equal((await call('/admin/actions', { cookie: admin })).body.actions[0].action, 'resolve_support_case');
  const notifications = await call('/notifications', { cookie: customer });
  assert.ok(notifications.body.notifications.some((note) => note.kind === 'support_resolved'));
  await call('/notifications/read', { method: 'POST', cookie: customer, body: {} });
  assert.ok((await call('/notifications', { cookie: customer })).body.notifications.every((note) => note.read));
  assert.equal((await call('/notifications?limit=1', { cookie: customer })).body.notifications.length, 1);
  assert.equal((await call('/notifications/read', { method: 'POST', cookie: courier,
    body: { id: notifications.body.notifications[0].id } })).status, 404);

  const retryCase = { reason: 'Please review a second issue', orderId: 'ord-2002',
    transcript: [{ from: 'user', text: 'Issue details' }], idempotencyKey: 'case-retry-1' };
  const firstCase = await call('/support/cases', { method: 'POST', cookie: customer, body: retryCase });
  assert.equal(firstCase.status, 201);
  const replayCase = await call('/support/cases', { method: 'POST', cookie: customer, body: retryCase });
  assert.equal(replayCase.status, 200);
  assert.equal(replayCase.body.case.id, firstCase.body.case.id);
  assert.equal((await call('/support/cases', { method: 'POST', cookie: customer,
    body: { ...retryCase, reason: 'Different issue' } })).status, 409);
  const messageBody = { message: 'More information', idempotencyKey: 'message-1' };
  assert.equal((await call(`/support/cases/${firstCase.body.case.id}/messages`, {
    method: 'POST', cookie: customer, body: messageBody })).status, 200);
  assert.equal((await call(`/support/cases/${firstCase.body.case.id}/messages`, {
    method: 'POST', cookie: customer, body: messageBody })).body.case.transcript.length, 2);
  assert.equal((await call(`/admin/support/cases/${firstCase.body.case.id}/assign`, {
    method: 'POST', cookie: admin, body: { reason: 'Review this case' } })).body.case.assignedTo, 'u-admin');

  const refundCase = await call('/support/cases', { method: 'POST', cookie: customer,
    body: { reason: 'Missing item', orderId: 'ord-2002', transcript: [] } });
  assert.equal(refundCase.status, 201);
  const refunded = await call(`/admin/support/cases/${refundCase.body.case.id}/resolve`, {
    method: 'POST', cookie: admin,
    body: { outcome: 'refund', note: 'Item confirmed missing', refundAmountPiastres: 100 },
  });
  assert.equal(refunded.status, 200);
  assert.equal(refunded.body.case.resolution.amount, 1);
  assert.equal((await call(`/admin/support/cases/${refundCase.body.case.id}/resolve`, {
    method: 'POST', cookie: admin,
    body: { outcome: 'refund', note: 'Item confirmed missing', refundAmountPiastres: 100 },
  })).status, 200);

  const requested = await call('/orders/ord-2011/delivery', { method: 'POST', cookie: customer,
    body: { buildingId: 'sse', floor: '1', room: 'Room 1140', notes: 'At the entrance',
      feePiastres: 2000 } });
  assert.equal(requested.status, 201);
  const deliveryId = requested.body.delivery.id;
  const streamController = new AbortController();
  const stream = await fetch(base + '/events', {
    headers: { Cookie: customer }, signal: streamController.signal,
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  await reader.read();
  const offered = await call(`/deliveries/${deliveryId}/accept`, { method: 'POST', cookie: courier, body: {} });
  assert.equal(offered.status, 201);
  let events = '';
  const streamDeadline = Date.now() + 8000;
  while (!events.includes('event: refresh') && Date.now() < streamDeadline) {
    const chunk = await readWithin(reader, 8000);
    events += new TextDecoder().decode(chunk.value);
  }
  assert.match(events, /event: refresh/);
  streamController.abort();
  const bid = (await call('/workspace', { cookie: customer })).body.orders
    .find((order) => order.id === 'ord-2011').delivery.bids[0];
  assert.equal(bid.courierId, 'u-karim');
  const proposal = await call('/assistant/proposals', { method: 'POST', cookie: customer,
    body: { intent: 'offer_accept', parameters: { deliveryId, offerId: bid.id, paymentMethod: 'card' } } });
  assert.equal(proposal.status, 201);
  const staleProposal = await call('/assistant/proposals', { method: 'POST', cookie: customer,
    body: { intent: 'offer_accept', parameters: { deliveryId, offerId: bid.id, paymentMethod: 'card' } } });
  assert.equal(staleProposal.status, 201);
  assert.equal((await call(`/assistant/proposals/${proposal.body.proposal.id}/confirm`, {
    method: 'POST', cookie: courier, body: {} })).status, 404);
  const confirmation = await call(`/assistant/proposals/${proposal.body.proposal.id}/confirm`, {
    method: 'POST', cookie: customer, body: {} });
  assert.equal(confirmation.status, 200);
  assert.equal((await call(`/assistant/proposals/${proposal.body.proposal.id}/confirm`, {
    method: 'POST', cookie: customer, body: {} })).body.command.body.idempotencyKey,
  confirmation.body.command.body.idempotencyKey);
  const assigned = await call(confirmation.body.command.path, {
    method: confirmation.body.command.method, cookie: customer, body: confirmation.body.command.body,
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.delivery.status, 'assigned');
  assert.equal((await call(`/assistant/proposals/${staleProposal.body.proposal.id}/confirm`, {
    method: 'POST', cookie: customer, body: {},
  })).status, 409);
  const feeReturn = await call(`/checkouts/${assigned.body.payment.id}`, { cookie: customer });
  assert.equal(feeReturn.status, 200);
  assert.equal(feeReturn.body.purpose, 'delivery_fee');
  assert.equal(feeReturn.body.orderId, 'ord-2011');
  assert.equal(feeReturn.body.payment.state, 'paid');
  assert.equal((await call('/workspace', { cookie: courier })).body.orders
    .find((order) => order.id === 'ord-2011').delivery.courierId, 'u-karim');
  assert.equal((await call('/orders/ord-2011/pickup-code', { cookie: customer })).status, 409);
  assert.equal((await call(`/deliveries/${deliveryId}/pickup-code`, { cookie: courier })).status, 200);

  await raw.query(`
    INSERT INTO deliveries(id,order_id,customer_id,outlet_id,status,building_id,floor,room,notes,
      pin_x,pin_y,walk_minutes,suggested_fee,fee,courier_id,created_at,delivered_at)
    VALUES('delivery-rating-test','ord-2002','u-omar','outlet-a','delivered','huss','1','Room 1','',
      20,20,5,1000,1000,'u-karim',now(),now())`);
  assert.equal((await call('/deliveries/delivery-rating-test/rating', {
    method: 'POST', cookie: courier, body: { rating: 5 },
  })).status, 403);
  const rated = await call('/deliveries/delivery-rating-test/rating', {
    method: 'POST', cookie: customer, body: { rating: 5 },
  });
  assert.equal(rated.status, 201);
  assert.equal(rated.body.reliability.rating, 5);
  assert.equal((await call('/deliveries/delivery-rating-test/rating', {
    method: 'POST', cookie: customer, body: { rating: 5 },
  })).status, 200);
  assert.equal((await call('/deliveries/delivery-rating-test/rating', {
    method: 'POST', cookie: customer, body: { rating: 4 },
  })).status, 409);
  const workspace = await call('/workspace', { cookie: customer });
  assert.equal(workspace.body.orders.find((order) => order.id === 'ord-2002').delivery.rating, 5);
  assert.equal((await call('/couriers/u-karim/reliability', { cookie: customer })).body.reliability.label, 'New courier');
  console.log('S11–S15 API smoke checks passed');
} finally {
  await new Promise((resolve) => server.close(resolve));
  await raw.close();
}
