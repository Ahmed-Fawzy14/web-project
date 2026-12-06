/** Start Express or run a migration or fictional seed command. */
import { resolve } from 'node:path';
import pg from 'pg';
import { createApp } from './app.js';
import { runDeliveryMaintenance } from './delivery.js';
import { createMailer, deliverAccountMail } from './mail.js';
import { recoverPayments, simulatedPayments } from './payments.js';
import { migrate, realClock } from './platform.js';
import { seed } from './seed.js';
import { stripeSandboxPayments } from './stripe-checkout.js';
import { createSupportAI } from './support-ai.js';

const { DATABASE_URL, PORT = '3001', APP_ORIGIN = 'http://localhost:5173', PAYMENT_WEBHOOK_SECRET,
  SIMULATED_PAYMENT_OUTCOME = 'paid', NODE_ENV, TRUST_PROXY_HOPS, SERVE_FRONTEND, SMTP_URL, SMTP_FROM,
  PAYMENT_PROVIDER = 'simulated', STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
  SUPPORT_AI_API_KEY, SUPPORT_AI_MODEL } = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before running the backend.');
const db = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
const log = (value) => console.log(JSON.stringify(value));
db.on('error', (error) => log({ event: 'database_pool_error', type: error.name, code: error.code ?? null }));

if (['migrate', 'seed'].includes(process.argv[2])) {
  try {
    await migrate(db);
    if (process.argv[2] === 'seed') await seed(db);
  } finally {
    await db.end();
  }
} else {
  if (!['paid', 'failed', 'pending'].includes(SIMULATED_PAYMENT_OUTCOME)) {
    throw new Error('Invalid SIMULATED_PAYMENT_OUTCOME.');
  }
  if (!['simulated', 'stripe_sandbox'].includes(PAYMENT_PROVIDER)) throw new Error('Unknown payment provider.');
  const provider = PAYMENT_PROVIDER === 'stripe_sandbox'
    ? stripeSandboxPayments({ secretKey: STRIPE_SECRET_KEY, webhookSecret: STRIPE_WEBHOOK_SECRET, origin: APP_ORIGIN })
    : simulatedPayments(SIMULATED_PAYMENT_OUTCOME);
  const sendMail = createMailer({ smtpUrl: SMTP_URL, from: SMTP_FROM, origin: APP_ORIGIN });
  const app = createApp(db, {
    origin: APP_ORIGIN, paymentSecret: PAYMENT_WEBHOOK_SECRET, secureCookies: NODE_ENV === 'production',
    trustProxy: TRUST_PROXY_HOPS ? Number(TRUST_PROXY_HOPS) : false, provider, log,
    supportAI: createSupportAI({ apiKey: SUPPORT_AI_API_KEY, model: SUPPORT_AI_MODEL }),
    staticDirectory: SERVE_FRONTEND === 'true' ? resolve('dist') : undefined,
  });
  const server = app.listen(Number(PORT), () => log({ event: 'api_ready', port: Number(PORT) }));
  let recovering = false;
  const timer = setInterval(async () => {
    if (recovering) return;
    recovering = true;
    try {
      await recoverPayments(db, { provider }, log);
      await db.query('DELETE FROM sessions WHERE expires_at<=now()');
      await db.query('DELETE FROM account_tokens WHERE expires_at<=now()');
      await db.query("DELETE FROM email_outbox WHERE created_at<=now()-interval '30 minutes'");
      await deliverAccountMail(db, sendMail, log);
      await runDeliveryMaintenance(db, { clock: realClock });
    } catch (error) {
      log({ event: 'maintenance_failed', type: error.name, code: error.code ?? null });
    } finally {
      recovering = false;
    }
  }, 30000);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      clearInterval(timer);
      server.close(() => db.end());
    });
  }
}
