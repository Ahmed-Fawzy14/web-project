/** Compose the Milestone 2 Express API and its deployment boundaries. */
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { accountsRouter, identifyAccount, readAccount } from './accounts.js';
import { catalogRouter, listOutlets } from './catalog.js';
import { deliveryRouter } from './delivery.js';
import { orderEditsRouter } from './order-edits.js';
import { configurePurposes, paymentRouter, simulatedPayments, stripeWebhookHandler, webhookHandler } from './payments.js';
import { ApiError, errorResponse, realClock, requestLog, transaction } from './platform.js';
import { queueRouter, readQueueView } from './queue.js';
import { ledgerWallet, walletRouter } from './wallet.js';
import { courierReliability, reliabilityRouter } from './reliability.js';
import { supportRouter, readSupportCases } from './support.js';
import { notificationsRouter, readNotifications } from './notifications.js';
import { readOperationalWorkspace } from './workspace-operations.js';
import { adminOverviewRouter } from './admin-overview.js';
import { assistantRouter } from './assistant.js';
import { auditSensitiveFailures } from './audit.js';

/** Permit the intended browser origin and reject untrusted origin writes. */
function browserOrigin(origin) {
  return (req, res, next) => {
    const source = req.get('Origin');
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    res.vary('Origin');
    if (source && source !== origin && (req.method === 'OPTIONS' || !['GET', 'HEAD'].includes(req.method))) {
      throw new ApiError(403, 'ORIGIN_FORBIDDEN', 'This request origin is not allowed.');
    }
    if (unsafe && !source && req.get('Sec-Fetch-Site') === 'cross-site') {
      throw new ApiError(403, 'ORIGIN_FORBIDDEN', 'This request origin is not allowed.');
    }
    if (source === origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  };
}

/** Load the current UI's authorized view without handing it the demo's global records. */
async function readWorkspace(client, account) {
  const outlets = await listOutlets(client);
  const queue = await readQueueView(client, account);
  const users = account ? [account] : [];
  if (account?.roles.includes('admin')) {
    const { rows } = await client.query(
      "SELECT DISTINCT account_id FROM verification_reviews WHERE status='pending' ORDER BY account_id LIMIT 100",
    );
    for (const { account_id: id } of rows) users.push(await readAccount(client, id));
  }
  const transactions = queue.orders.filter(({ customerId, payment }) => account && customerId === account.id && payment)
    .map((order) => ({
      id: order.id, ownerId: account.id, orderId: order.id, type: 'payment', method: order.payment.method,
      amount: order.total, walletDelta: 0, at: order.placedAt,
      state: order.payment.provider === 'stripe_sandbox' ? 'sandbox' : 'simulated', note: 'Food order',
    }));
  const operations = await readOperationalWorkspace(client, account, queue.orders);
  for (const person of operations.users) {
    const existing = users.find(({ id }) => id === person.id);
    if (existing) Object.assign(existing, person);
    else users.push(person);
  }
  if (account?.roles.includes('courier')) {
    users[0].courierStats = await courierReliability(client, account.id);
  }
  const result = {
    user: account ?? null, users, orders: operations.orders,
    transactions: [...transactions, ...operations.transactions],
    outlets: outlets.map((outlet) => ({
      ...outlet, waitMinutes: queue.waits[outlet.id] ?? 0, queueCount: queue.counts[outlet.id] ?? 0,
    })),
  };
  result.supportCases = await readSupportCases(client, account);
  result.notifications = await readNotifications(client, account);
  return result;
}

/** Wire domain handlers and operation-level rate limits to the server's configuration. */
export function createApp(db, {
  origin, paymentSecret, secureCookies = false, trustProxy = false, provider = simulatedPayments(), wallet = ledgerWallet(),
  supportAI = null,
  staticDirectory, log = (event) => console.log(JSON.stringify(event)), clock = realClock,
  limits = { perMinute: 240, authPer15Minutes: 30 }, handoffLimit = { max: 10, windowMs: 10 * 60 * 1000 },
}) {
  if (!provider.verifyWebhook && !paymentSecret) throw new Error('A payment webhook secret is required.');
  const app = express();
  const services = { db, provider, wallet, clock, handoffLimit, supportAI };
  configurePurposes(services);
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use('/api', requestLog(log));
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use('/api', rateLimit({
    windowMs: 60000, limit: limits.perMinute, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: () => { throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Wait before trying again.'); },
  }));
  if (provider.verifyWebhook) {
    app.post('/api/payments/stripe/webhook', express.raw({ type: 'application/json', limit: '256kb' }), stripeWebhookHandler(db, provider));
  } else {
    app.post('/api/payments/webhook', express.raw({ type: 'application/json', limit: '32kb' }), webhookHandler(db, paymentSecret));
  }
  app.use('/api', browserOrigin(origin));
  app.use('/api', express.json({ limit: '128kb' }));
  app.get('/api/health', async (_req, res) => {
    try {
      await db.query('SELECT provider FROM checkouts LIMIT 0');
    } catch {
      throw new ApiError(503, 'DATABASE_UNAVAILABLE', 'The database is unavailable.');
    }
    res.json({ status: 'ready' });
  });
  app.use('/api', identifyAccount(db));
  const authLimit = rateLimit({
    windowMs: 15 * 60 * 1000, limit: limits.authPer15Minutes, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: () => { throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Wait before trying again.'); },
  });
  app.use('/api', accountsRouter(db, { secureCookies, authLimit }));
  app.use('/api', catalogRouter(db), queueRouter(db), paymentRouter(db, services));
  app.use('/api', orderEditsRouter(db, services), deliveryRouter(db, services), walletRouter(db, services));
  app.use('/api', reliabilityRouter(db, services), supportRouter(db, services), adminOverviewRouter(db),
    assistantRouter(db, { clock, readWorkspace }), notificationsRouter(db));
  app.get('/api/workspace', async (req, res) => {
    const view = await transaction(db, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return readWorkspace(client, req.account);
    });
    res.json({ ...view, paymentProvider: provider.name });
  });
  app.use('/api', () => { throw new ApiError(404, 'NOT_FOUND', 'API route not found.'); });
  if (staticDirectory) app.use(express.static(staticDirectory));
  app.use(auditSensitiveFailures(db));
  app.use(errorResponse(log));
  return app;
}
