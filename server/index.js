/** Start Express or run a migration or fictional seed command. */
import { resolve } from 'node:path';
import pg from 'pg';
import { createApp } from './app.js';
import { migrate } from './platform.js';

const { DATABASE_URL, PORT = '3001', APP_ORIGIN = 'http://localhost:5173', TRUST_PROXY_HOPS, SERVE_FRONTEND } = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before running the backend.');
const db = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
const log = (value) => console.log(JSON.stringify(value));
db.on('error', (error) => log({ event: 'database_pool_error', type: error.name, code: error.code ?? null }));

if (process.argv[2] === 'migrate') {
  try {
    await migrate(db);
  } finally {
    await db.end();
  }
} else {
  const app = createApp(db, {
    origin: APP_ORIGIN,
    trustProxy: TRUST_PROXY_HOPS ? Number(TRUST_PROXY_HOPS) : false, log,
    staticDirectory: SERVE_FRONTEND === 'true' ? resolve('dist') : undefined,
  });
  const server = app.listen(Number(PORT), () => log({ event: 'api_ready', port: Number(PORT) }));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close(() => db.end());
    });
  }
}
