/** S10: append-only wallet ledger, courier earnings, refunds to wallet and withdrawals. All money is integer piastres. */
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { hasRole, requireRole } from './accounts.js';
import { ApiError, requiredText, transaction } from './platform.js';

export const COURIER_SHARE_PERCENT = 95;
export const MINIMUM_WITHDRAWAL = 5000;
export const WITHDRAWAL_TARGET_HOURS = 48;

/** Split a fee into the courier's share and the app's commission with no rounding loss. */
export function splitFee(fee) {
  const courier = Math.floor((fee * COURIER_SHARE_PERCENT) / 100);
  return { courier, commission: fee - courier };
}

/** Serialize all balance changes for one account. */
export async function lockAccount(client, accountId) {
  const { rows: [row] } = await client.query('SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE', [accountId]);
  if (!row) throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'Account not found.');
}

/** Read both buckets from the ledger. */
export async function balances(client, accountId) {
  const { rows } = await client.query(
    'SELECT bucket, COALESCE(sum(amount),0)::int AS total FROM wallet_entries WHERE account_id=$1 GROUP BY bucket',
    [accountId],
  );
  const result = { earnings: 0, credit: 0 };
  for (const { bucket, total } of rows) result[bucket] = total;
  return result;
}

/** Append one ledger line. A repeated idempotency key is a no-op and returns false. */
export async function addEntry(client, entry) {
  const { rowCount } = await client.query(
    `INSERT INTO wallet_entries(account_id,kind,bucket,amount,order_id,delivery_id,checkout_id,withdrawal_id,idempotency_key,note,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11, now())) ON CONFLICT (idempotency_key) DO NOTHING`,
    [entry.accountId ?? null, entry.kind, entry.bucket, entry.amount, entry.orderId ?? null, entry.deliveryId ?? null,
      entry.checkoutId ?? null, entry.withdrawalId ?? null, entry.key, entry.note, entry.at ?? null],
  );
  return rowCount === 1;
}

/** Pay the courier their share and record the app's commission, exactly once per delivery. */
export async function payCourier(client, { courierId, fee, kind, orderId, deliveryId, at }) {
  const { courier, commission } = splitFee(fee);
  await lockAccount(client, courierId);
  const paid = await addEntry(client, {
    accountId: courierId, kind, bucket: 'earnings', amount: courier, orderId, deliveryId,
    key: `courier-pay:${deliveryId}`, note: `${COURIER_SHARE_PERCENT}% of delivery fee`, at,
  });
  if (paid && commission > 0) {
    await addEntry(client, {
      accountId: null, kind: 'commission', bucket: 'platform', amount: commission, orderId, deliveryId,
      key: `commission:${deliveryId}`, note: 'App commission', at,
    });
  }
  return paid ? courier : 0;
}

/** Credit spend-only refund money to a customer's wallet. */
export async function creditRefund(client, { accountId, amount, orderId, checkoutId, key, note, at, bucket = 'credit' }) {
  if (amount <= 0) return false;
  await lockAccount(client, accountId);
  return addEntry(client, { accountId, kind: 'refund_credit', bucket, amount, orderId, checkoutId, key, note, at });
}

/**
 * The wallet adapter used by checkout (S04). Spends credit first, then earnings, and never goes below zero.
 * @returns {Promise<boolean>} whether the debit was made.
 */
export function ledgerWallet() {
  return {
    async debit(client, accountId, amount, checkoutId) {
      await lockAccount(client, accountId);
      const { rows: [done] } = await client.query(
        "SELECT 1 FROM wallet_entries WHERE checkout_id=$1 AND kind='payment' LIMIT 1", [checkoutId],
      );
      if (done) return true;
      const { earnings, credit } = await balances(client, accountId);
      if (earnings + credit < amount) return false;
      const fromCredit = Math.min(credit, amount);
      const fromEarnings = amount - fromCredit;
      if (fromCredit > 0) {
        await addEntry(client, { accountId, kind: 'payment', bucket: 'credit', amount: -fromCredit, checkoutId,
          key: `payment:${checkoutId}:credit`, note: 'Wallet payment' });
      }
      if (fromEarnings > 0) {
        await addEntry(client, { accountId, kind: 'payment', bucket: 'earnings', amount: -fromEarnings, checkoutId,
          key: `payment:${checkoutId}:earnings`, note: 'Wallet payment' });
      }
      return true;
    },
  };
}

/** How much of a wallet-paid checkout came from earnings and has not been returned there yet. */
export async function earningsToReturn(client, checkoutId) {
  const { rows: [row] } = await client.query(
    `SELECT COALESCE(sum(amount) FILTER (WHERE kind='payment' AND bucket='earnings'),0)::int AS spent,
            COALESCE(sum(amount) FILTER (WHERE kind='refund_credit' AND bucket='earnings'),0)::int AS returned
     FROM wallet_entries WHERE checkout_id=$1`, [checkoutId],
  );
  return Math.max(0, -row.spent - row.returned);
}

/** Money of this courier's deliveries that is frozen by an open dispute. */
async function pendingFor(client, accountId) {
  const { rows } = await client.query(
    `SELECT d.fee FROM deliveries d WHERE d.courier_id=$1 AND d.fee_state='frozen'`, [accountId],
  );
  return rows.reduce((sum, { fee }) => sum + splitFee(fee).courier, 0);
}

function money(body, field = 'amountPiastres') {
  const amount = body?.[field];
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100_000_000) {
    throw new ApiError(400, 'INVALID_AMOUNT', 'Enter a positive whole amount in piastres.');
  }
  return amount;
}

function formatWithdrawal(row, now) {
  return {
    id: row.id, accountId: row.account_id, amountPiastres: row.amount, state: row.state,
    createdAt: row.created_at.getTime(), decidedAt: row.decided_at?.getTime() ?? null, reason: row.reason,
    reference: row.reference,
    overdue: row.state === 'requested' && now - row.created_at.getTime() > WITHDRAWAL_TARGET_HOURS * 3600_000,
  };
}

/** Lock and move a withdrawal out of "requested" exactly once. */
async function decideWithdrawal(client, admin, id, decision, body, clock) {
  const { rows: [row] } = await client.query('SELECT * FROM withdrawals WHERE id=$1 FOR NO KEY UPDATE', [id]);
  if (!row) throw new ApiError(404, 'WITHDRAWAL_NOT_FOUND', 'Withdrawal not found.');
  if (row.state !== 'requested') throw new ApiError(409, 'ALREADY_DECIDED', 'This withdrawal was already decided.');
  const now = clock.now();
  if (decision === 'rejected') {
    const reason = requiredText(body?.reason, 'reason', 300);
    await lockAccount(client, row.account_id);
    await addEntry(client, { accountId: row.account_id, kind: 'withdrawal_release', bucket: 'earnings', amount: row.amount,
      withdrawalId: row.id, key: `withdrawal-release:${row.id}`, note: 'Withdrawal rejected, amount returned', at: now });
    await client.query("UPDATE withdrawals SET state='rejected', reason=$2, decided_at=$3, decided_by=$4 WHERE id=$1",
      [id, reason, now, admin.id]);
  } else {
    const reference = requiredText(body?.reference ?? 'manual transfer', 'transfer reference', 120);
    await client.query("UPDATE withdrawals SET state='paid', reference=$2, decided_at=$3, decided_by=$4 WHERE id=$1",
      [id, reference, now, admin.id]);
  }
  const { rows: [updated] } = await client.query('SELECT * FROM withdrawals WHERE id=$1', [id]);
  await client.query(
    `INSERT INTO admin_action_audit(actor_id,action,target_id,details,actor_role,reason,outcome)
     VALUES($1,'decide_withdrawal',$2,$3,'admin',$4,$5)`,
    [admin.id, id, JSON.stringify({ before: 'requested', after: updated.state, reference: updated.reference }),
      updated.reason ?? 'External transfer recorded', decision]);
  return updated;
}

/** Wallet reads, courier withdrawals and admin withdrawal decisions. */
export function walletRouter(db, { clock }) {
  const router = Router();
  router.get('/wallet', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const id = req.account.id;
    const view = await transaction(db, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { earnings, credit } = await balances(client, id);
      const pending = await pendingFor(client, id);
      const { rows } = await client.query(
        `SELECT id, kind, bucket, amount, order_id, delivery_id, withdrawal_id, note, created_at
         FROM wallet_entries WHERE account_id=$1 ORDER BY id DESC LIMIT 200`, [id],
      );
      return { earnings, credit, pending, entries: rows };
    });
    res.json({
      balance: {
        totalPiastres: view.earnings + view.credit, withdrawablePiastres: view.earnings,
        creditPiastres: view.credit, pendingPiastres: view.pending,
      },
      entries: view.entries.map((row) => ({
        id: Number(row.id), kind: row.kind, bucket: row.bucket, amountPiastres: row.amount, orderId: row.order_id,
        deliveryId: row.delivery_id, withdrawalId: row.withdrawal_id, note: row.note, at: row.created_at.getTime(),
      })),
    });
  });
  router.post('/wallet/withdrawals', async (req, res) => {
    requireRole(req.account, 'courier');
    const amount = money(req.body);
    const key = requiredText(req.body?.idempotencyKey, 'idempotency key', 128);
    if (amount < MINIMUM_WITHDRAWAL) {
      throw new ApiError(400, 'BELOW_MINIMUM', `The minimum withdrawal is ${MINIMUM_WITHDRAWAL / 100} EGP.`);
    }
    const result = await transaction(db, async (client) => {
      await lockAccount(client, req.account.id);
      const { rows: [existing] } = await client.query(
        'SELECT * FROM withdrawals WHERE account_id=$1 AND idempotency_key=$2', [req.account.id, key],
      );
      if (existing) {
        if (existing.amount !== amount) throw new ApiError(409, 'WITHDRAWAL_CONFLICT', 'This key was used with a different amount.');
        return { row: existing, created: false };
      }
      const { earnings } = await balances(client, req.account.id);
      if (amount > earnings) throw new ApiError(409, 'INSUFFICIENT_EARNINGS', 'You cannot withdraw more than your available earnings.');
      const id = randomUUID();
      const now = clock.now();
      await client.query(
        `INSERT INTO withdrawals(id,account_id,amount,state,idempotency_key,created_at) VALUES($1,$2,$3,'requested',$4,$5)`,
        [id, req.account.id, amount, key, now],
      );
      await addEntry(client, { accountId: req.account.id, kind: 'withdrawal_hold', bucket: 'earnings', amount: -amount,
        withdrawalId: id, key: `withdrawal-hold:${id}`, note: 'Withdrawal requested', at: now });
      const { rows: [row] } = await client.query('SELECT * FROM withdrawals WHERE id=$1', [id]);
      return { row, created: true };
    });
    res.status(result.created ? 201 : 200).json({ withdrawal: formatWithdrawal(result.row, clock.now().getTime()) });
  });
  router.get('/wallet/withdrawals', async (req, res) => {
    requireRole(req.account, 'courier');
    const { rows } = await db.query('SELECT * FROM withdrawals WHERE account_id=$1 ORDER BY created_at DESC', [req.account.id]);
    res.json({ withdrawals: rows.map((row) => formatWithdrawal(row, clock.now().getTime())) });
  });
  router.get('/admin/withdrawals', async (req, res) => {
    requireRole(req.account, 'admin');
    const state = req.query.state ?? 'requested';
    if (!['requested', 'paid', 'rejected'].includes(state)) throw new ApiError(400, 'INVALID_INPUT', 'Unknown state.');
    const { rows } = await db.query('SELECT * FROM withdrawals WHERE state=$1 ORDER BY created_at LIMIT 200', [state]);
    res.json({ withdrawals: rows.map((row) => formatWithdrawal(row, clock.now().getTime())) });
  });
  for (const [path, decision] of [['paid', 'paid'], ['reject', 'rejected']]) {
    router.post(`/admin/withdrawals/:id/${path}`, async (req, res) => {
      requireRole(req.account, 'admin');
      const row = await transaction(db, (client) => decideWithdrawal(client, req.account, req.params.id, decision, req.body, clock));
      res.json({ withdrawal: formatWithdrawal(row, clock.now().getTime()) });
    });
  }
  return router;
}

/** Courier counts exposed for S11 (ratings and reliability). */
export async function courierCounts(client, courierId) {
  const { rows: [row] } = await client.query(
    `SELECT (SELECT count(*) FROM deliveries WHERE courier_id=$1 AND status IN ('delivered','no_show'))::int AS completed,
            (SELECT count(*) FROM delivery_cancellations WHERE actor_id=$1 AND actor_role='courier')::int AS cancellations`,
    [courierId],
  );
  return { completedDeliveries: row.completed, cancellations: row.cancellations };
}

export { hasRole };
