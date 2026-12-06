/** Trace rejected sensitive operations without storing request bodies or identity files. */
export function auditSensitiveFailures(db) {
  return async (error, req, _res, next) => {
    const sensitive = req.method !== 'GET' && req.path.startsWith('/api/admin/');
    if (sensitive && req.account && error.status >= 400 && error.status < 500) {
      const pieces = req.path.split('/').filter(Boolean);
      const targetId = pieces.find((part, index) =>
        ['applications','cases','deliveries','withdrawals','checkouts'].includes(pieces[index - 1])) ?? 'admin-operation';
      try {
        await db.query(`INSERT INTO admin_action_audit
          (actor_id,action,target_id,details,actor_role,reason,outcome)
          VALUES($1,'denied_sensitive_action',$2,$3,$4,$5,'denied')`,
        [req.account.id, targetId.slice(0, 100),
          JSON.stringify({ requestId: req.requestId, status: error.status }),
          req.account.roles.includes('admin') ? 'admin' : 'other', error.code ?? 'DENIED']);
      } catch {
        // Auditing must not conceal the original authorization or validation error.
      }
    }
    next(error);
  };
}
