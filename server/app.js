/** Compose the Milestone 2 Express API and its deployment boundaries. */
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { accountsRouter, identifyAccount, readAccount } from './accounts.js';
import { catalogRouter, listOutlets } from './catalog.js';
import { ApiError, errorResponse, requestLog, transaction } from './platform.js';
import { queueRouter, readQueueView } from './queue.js';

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
  const transactions = [];
  const result = {
    user: account ?? null, users, orders: queue.orders, transactions,
    outlets: outlets.map((outlet) => ({
      ...outlet, waitMinutes: queue.waits[outlet.id] ?? 0, queueCount: queue.counts[outlet.id] ?? 0,
    })),
  };
  return result;
}

/** Wire domain handlers and operation-level rate limits to the server's configuration. */
export function createApp(db, {
  origin, secureCookies = false, trustProxy = false,
  staticDirectory, log = (event) => console.log(JSON.stringify(event)),
}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use('/api', requestLog(log));
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use('/api', rateLimit({
    windowMs: 60000, limit: 240, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: () => { throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Wait before trying again.'); },
  }));
  app.use('/api', browserOrigin(origin));
  app.use('/api', express.json({ limit: '128kb' }));
  app.get('/api/health', async (_req, res) => {
    try {
      await db.query('SELECT name FROM schema_migrations LIMIT 0');
    } catch {
      throw new ApiError(503, 'DATABASE_UNAVAILABLE', 'The database is unavailable.');
    }
    res.json({ status: 'ready' });
  });
  app.use('/api', identifyAccount(db));
  const authLimit = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: () => { throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Wait before trying again.'); },
  });
  app.use('/api', accountsRouter(db, { secureCookies, authLimit }));
  app.use('/api', catalogRouter(db), queueRouter(db));
  app.get('/api/workspace', async (req, res) => {
    const view = await transaction(db, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return readWorkspace(client, req.account);
    });
    res.json(view);
  });
  app.use('/api', () => { throw new ApiError(404, 'NOT_FOUND', 'API route not found.'); });
  if (staticDirectory) app.use(express.static(staticDirectory));
  app.use(errorResponse(log));
  return app;
}
