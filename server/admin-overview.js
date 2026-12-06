/** S12: read-only, bounded admin drill-downs without identity files or payment credentials. */
import { Router } from 'express';
import { requireRole } from './accounts.js';
import { ApiError } from './platform.js';

const views = {
  users: { table: 'accounts', columns: 'id,name,affiliation,email_verified', order: 'id', status: false },
  verification: { table: 'verification_reviews',
    columns: 'id,account_id,kind,status,submitted_at,reviewed_at,reviewer_id,reason',
    order: 'submitted_at', status: true },
  orders: { table: 'orders', columns: 'id,customer_id,outlet_id,status,total,created_at',
    order: 'created_at', status: true },
  deliveries: { table: 'deliveries',
    columns: 'id,order_id,customer_id,courier_id,status,fee,fee_state,created_at,closed_at',
    order: 'created_at', status: true },
  payments: { table: 'checkouts',
    columns: 'id,account_id,purpose,method,total,state,created_at,target_order_id',
    order: 'created_at', status: true, statusColumn: 'state' },
  withdrawals: { table: 'withdrawals',
    columns: 'id,account_id,amount,state,created_at,decided_at,decided_by',
    order: 'created_at', status: true, statusColumn: 'state' },
  cases: { table: 'support_cases',
    columns: 'id,user_id,order_id,delivery_id,status,summary,assigned_to,created_at,updated_at',
    order: 'created_at', status: true },
};

export function adminOverviewRouter(db) {
  const router = Router();
  router.get('/admin/overview', async (req, res) => {
    requireRole(req.account, 'admin');
    const { rows: [counts] } = await db.query(`SELECT
      (SELECT count(*)::int FROM accounts) AS users,
      (SELECT count(*)::int FROM verification_reviews WHERE status='pending') AS pending_verification,
      (SELECT count(*)::int FROM orders WHERE status IN ('queued','preparing','ready')) AS active_orders,
      (SELECT count(*)::int FROM deliveries WHERE status IN ('open','assigned','picked_up','meeting','problem')) AS active_deliveries,
      (SELECT count(*)::int FROM checkouts WHERE state='pending') AS pending_payments,
      (SELECT count(*)::int FROM withdrawals WHERE state='requested') AS pending_withdrawals,
      (SELECT count(*)::int FROM support_cases WHERE status='open') AS open_cases`);
    res.json({ counts });
  });
  router.get('/admin/records/:kind', async (req, res) => {
    requireRole(req.account, 'admin');
    const view = views[req.params.kind];
    if (!view) throw new ApiError(404, 'RECORD_KIND_NOT_FOUND', 'Unknown admin record type.');
    const limit = req.query.limit === undefined ? 25 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isInteger(offset) || offset < 0 || offset > 100000) {
      throw new ApiError(400, 'INVALID_PAGE', 'Choose a valid page.');
    }
    const status = req.query.status ?? null;
    if (status !== null && (!view.status || typeof status !== 'string' ||
        !/^[a-z_]{1,30}$/.test(status))) {
      throw new ApiError(400, 'INVALID_FILTER', 'Choose a valid status filter.');
    }
    const where = status === null ? '' : ` WHERE ${view.statusColumn ?? 'status'}=$1`;
    const params = status === null ? [] : [status];
    const { rows: [total] } = await db.query(`SELECT count(*)::int AS count FROM ${view.table}${where}`, params);
    const { rows } = await db.query(
      `SELECT ${view.columns} FROM ${view.table}${where} ORDER BY ${view.order} DESC,id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]);
    res.json({ kind: req.params.kind, records: rows, total: total.count,
      limit, offset, nextOffset: offset + rows.length < total.count ? offset + rows.length : null });
  });
  return router;
}
