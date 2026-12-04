/** Install fictional catalog, staff memberships, and a representative mixed queue. */
import { createSeed, DEMO_PASSWORD } from '../src/data/seed.js';
import { linesTotal } from '../src/domain/orders.js';
import { hashPassword } from './accounts.js';
import { transaction } from './platform.js';

/** Seed a database once, preserving later staff changes and customer records. */
export async function seed(db) {
  const data = createSeed(Date.now());
  const password = await hashPassword(DEMO_PASSWORD);
  await transaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(552052)');
    await client.query('CREATE TABLE IF NOT EXISTS seed_runs (name text PRIMARY KEY)');
    const result = await client.query("INSERT INTO seed_runs VALUES ('milestone2-demo') ON CONFLICT DO NOTHING");
    if (!result.rowCount) return;
    for (const { id, menu, ...details } of data.outlets) {
      await client.query('INSERT INTO outlets(id,details) VALUES($1,$2)', [id, details]);
      for (const item of menu) {
        await client.query('INSERT INTO menu_items(outlet_id,id,details) VALUES($1,$2,$3)', [id, item.id, item]);
      }
    }
    for (const user of data.users) {
      await client.query(
        'INSERT INTO accounts(id,email,name,phone,affiliation,password_hash,email_verified) VALUES($1,$2,$3,$4,$5,$6,true)',
        [user.id, user.email, user.name, user.phone, user.affiliation, password],
      );
      for (const role of user.roles) await client.query('INSERT INTO account_roles VALUES ($1,$2)', [user.id, role]);
      if (user.outletId) await client.query('INSERT INTO outlet_staff VALUES ($1,$2)', [user.outletId, user.id]);
      for (const kind of ['customer', 'courier']) {
        const status = user.verification[kind];
        if (status === 'none') continue;
        await client.query(
          'INSERT INTO verification_reviews(id,account_id,kind,status,file_name) VALUES($1,$2,$3,$4,$5)',
          [`${user.id}:${kind}`, user.id, kind, status, user.verification.idFileName],
        );
      }
    }
    for (const order of data.orders.filter(({ status }) => ['queued', 'preparing'].includes(status))) {
      const source = order.customerId ? 'app' : 'walk-in';
      await client.query(
        `INSERT INTO orders(id,outlet_id,customer_id,seq,source,status,total,payment_method,created_at,started_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [order.id, order.outletId, order.customerId, order.seq, source, order.status,
          Math.round(linesTotal(order.lines) * 100), order.payment?.method ?? 'walk-in',
          new Date(order.placedAt), order.prepStartedAt ? new Date(order.prepStartedAt) : null],
      );
      for (const [index, line] of order.lines.entries()) {
        await client.query('INSERT INTO order_items VALUES($1,$2,$3)', [order.id, index, line]);
      }
      await client.query('UPDATE outlets SET last_sequence=GREATEST(last_sequence,$1) WHERE id=$2', [order.seq, order.outletId]);
    }
  });
}
