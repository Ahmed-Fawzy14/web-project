/** S11: customer ratings and evidence-based courier reliability. */
import { Router } from 'express';
import { requireRole } from './accounts.js';
import { ApiError, requiredText, transaction } from './platform.js';
import { requestNotification } from './notify.js';

export const RELIABILITY_POLICY = Object.freeze({
  version: 'provisional-v1', minCompleted: 5,
  ratingWeight: 0.5, completionWeight: 0.35, pickupWeight: 0.15,
  unratedNeutral: 3,
});
export const MIN_RELIABILITY_HISTORY = RELIABILITY_POLICY.minCompleted;

/** A deliberately transparent provisional formula; policy can change without rewriting history. */
export function reliabilityScore({ completed, cancellations, missedPickups, rating, ratingCount = 0,
  exemptCancellations = 0, exemptMissedPickups = 0 }) {
  const attempts = completed + cancellations;
  const completionRate = attempts ? Math.round(100 * completed / attempts) : 100;
  const pickupRate = attempts ? Math.round(100 * Math.max(0, attempts - missedPickups) / attempts) : 100;
  const score = completed < RELIABILITY_POLICY.minCompleted ? null :
    Math.round(RELIABILITY_POLICY.ratingWeight * (rating ?? RELIABILITY_POLICY.unratedNeutral) / 5 * 100 +
      RELIABILITY_POLICY.completionWeight * completionRate +
      RELIABILITY_POLICY.pickupWeight * pickupRate);
  return { completed, completionRate, pickupRate, cancellations, missedPickups, rating,
    ratingCount, sampleCount: attempts, exemptCancellations, exemptMissedPickups,
    minCompleted: RELIABILITY_POLICY.minCompleted, formulaVersion: RELIABILITY_POLICY.version,
    isNewCourier: score === null, score,
    label: score === null ? 'New courier' : `${score}% reliable` };
}

export async function courierReliability(db, courierId) {
  const { rows: [row] } = await db.query(`
    SELECT
      (SELECT count(*)::int FROM deliveries WHERE courier_id=$1 AND status='delivered') completed,
      (SELECT count(*)::int FROM delivery_cancellations c
        WHERE c.actor_id=$1 AND c.actor_role='courier' AND NOT EXISTS
          (SELECT 1 FROM courier_reliability_exceptions e WHERE e.delivery_id=c.delivery_id AND e.kind='cancellation')) cancellations,
      (SELECT count(*)::int FROM delivery_cancellations c JOIN courier_reliability_exceptions e
        ON e.delivery_id=c.delivery_id AND e.kind='cancellation'
        WHERE c.actor_id=$1 AND c.actor_role='courier') exempt_cancellations,
      (SELECT count(*)::int FROM courier_incidents i WHERE i.courier_id=$1 AND i.kind='missed_pickup'
        AND NOT EXISTS (SELECT 1 FROM courier_reliability_exceptions e
          WHERE e.delivery_id=i.delivery_id AND e.kind='missed_pickup')) missed_pickups,
      (SELECT count(*)::int FROM courier_incidents i JOIN courier_reliability_exceptions e
        ON e.delivery_id=i.delivery_id AND e.kind='missed_pickup' WHERE i.courier_id=$1) exempt_missed_pickups,
      (SELECT round(avg(rating)::numeric, 1)::float FROM delivery_ratings WHERE courier_id=$1) rating,
      (SELECT count(*)::int FROM delivery_ratings WHERE courier_id=$1) rating_count
  `, [courierId]);
  return reliabilityScore({
    completed: row.completed, cancellations: row.cancellations,
    missedPickups: row.missed_pickups, rating: row.rating, ratingCount: row.rating_count,
    exemptCancellations: row.exempt_cancellations, exemptMissedPickups: row.exempt_missed_pickups,
  });
}

export function reliabilityRouter(db, { clock }) {
  const router = Router();
  router.get('/couriers/:id/reliability', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    const { rows: [courier] } = await db.query(
      "SELECT 1 FROM account_roles WHERE account_id=$1 AND role='courier'", [req.params.id]);
    if (!courier) throw new ApiError(404, 'COURIER_NOT_FOUND', 'Courier not found.');
    res.json({ courierId: req.params.id, reliability: await courierReliability(db, req.params.id) });
  });

  router.get('/couriers/:id/reliability/history', async (req, res) => {
    if (!req.account) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
    if (req.account.id !== req.params.id && !req.account.roles.includes('admin')) {
      throw new ApiError(403, 'FORBIDDEN', 'Reliability history belongs to that courier.');
    }
    const { rows } = await db.query(`
      SELECT d.id AS delivery_id,d.status,d.delivered_at,d.closed_at,
        r.rating, c.reason AS cancellation_reason, i.note AS incident_note,
        ec.reason AS cancellation_exception, ei.reason AS pickup_exception
      FROM deliveries d
      LEFT JOIN delivery_ratings r ON r.delivery_id=d.id
      LEFT JOIN delivery_cancellations c ON c.delivery_id=d.id AND c.actor_role='courier'
      LEFT JOIN courier_incidents i ON i.delivery_id=d.id
      LEFT JOIN courier_reliability_exceptions ec ON ec.delivery_id=d.id AND ec.kind='cancellation'
      LEFT JOIN courier_reliability_exceptions ei ON ei.delivery_id=d.id AND ei.kind='missed_pickup'
      WHERE d.courier_id=$1 ORDER BY d.created_at DESC LIMIT 100`, [req.params.id]);
    res.json({ events: rows.map((row) => ({ deliveryId: row.delivery_id, status: row.status,
      rating: row.rating, cancelled: Boolean(row.cancellation_reason), missedPickup: Boolean(row.incident_note),
      cancellationException: row.cancellation_exception, pickupException: row.pickup_exception,
      at: (row.delivered_at ?? row.closed_at)?.getTime() ?? null })) });
  });

  router.post('/deliveries/:id/rating', async (req, res) => {
    requireRole(req.account, 'customer');
    const rating = req.body?.rating;
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new ApiError(400, 'INVALID_RATING', 'Choose a rating from 1 to 5.');
    }
    const result = await transaction(db, async (client) => {
      const { rows: [delivery] } = await client.query(
        'SELECT * FROM deliveries WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!delivery) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
      if (delivery.customer_id !== req.account.id) throw new ApiError(403, 'FORBIDDEN', 'This delivery is not yours.');
      if (delivery.status !== 'delivered' || !delivery.courier_id) {
        throw new ApiError(409, 'NOT_DELIVERED', 'Rate a delivery after it is completed.');
      }
      const { rows: [existing] } = await client.query(
        'SELECT rating FROM delivery_ratings WHERE delivery_id=$1', [delivery.id]);
      if (existing) {
        if (existing.rating !== rating) throw new ApiError(409, 'ALREADY_RATED', 'This delivery has already been rated.');
        return { rating, created: false, courierId: delivery.courier_id };
      }
      await client.query(
        'INSERT INTO delivery_ratings(delivery_id,customer_id,courier_id,rating,created_at) VALUES($1,$2,$3,$4,$5)',
        [delivery.id, req.account.id, delivery.courier_id, rating, clock.now()]);
      await requestNotification(client, { recipientId: delivery.courier_id, kind: 'courier_rating',
        message: `A customer rated your delivery ${rating} out of 5.`, orderId: delivery.order_id,
        deliveryId: delivery.id, eventKey: `rating:${delivery.id}`, at: clock.now() });
      return { rating, created: true, courierId: delivery.courier_id };
    });
    res.status(result.created ? 201 : 200).json({
      rating: result.rating, reliability: await courierReliability(db, result.courierId),
    });
  });

  router.post('/admin/deliveries/:id/missed-pickup', async (req, res) => {
    requireRole(req.account, 'admin');
    const note = requiredText(req.body?.note, 'incident note', 500);
    const incident = await transaction(db, async (client) => {
      const { rows: [delivery] } = await client.query('SELECT * FROM deliveries WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!delivery) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
      if (!delivery.courier_id || delivery.picked_up_at || !['courier_cancelled', 'closed', 'resolved'].includes(delivery.status)) {
        throw new ApiError(409, 'INVALID_INCIDENT', 'A missed pickup needs a closed, assigned delivery that was never picked up.');
      }
      const { rows: [existing] } = await client.query('SELECT * FROM courier_incidents WHERE delivery_id=$1', [delivery.id]);
      if (existing) {
        if (existing.note !== note) throw new ApiError(409, 'INCIDENT_EXISTS', 'This incident already has a different note.');
        return existing;
      }
      const { rows: [created] } = await client.query(
        "INSERT INTO courier_incidents(delivery_id,courier_id,kind,note,recorded_by,created_at) VALUES($1,$2,'missed_pickup',$3,$4,$5) RETURNING *",
        [delivery.id, delivery.courier_id, note, req.account.id, clock.now()]);
      await client.query(
        "INSERT INTO admin_action_audit(actor_id,action,target_id,details) VALUES($1,'record_missed_pickup',$2,$3)",
        [req.account.id, delivery.id, JSON.stringify({ courierId: delivery.courier_id, note })]);
      return created;
    });
    res.json({ incident: { deliveryId: incident.delivery_id, courierId: incident.courier_id,
      kind: incident.kind, note: incident.note } });
  });

  router.post('/admin/deliveries/:id/reliability-exception', async (req, res) => {
    requireRole(req.account, 'admin');
    const kind = req.body?.kind;
    if (!['cancellation', 'missed_pickup'].includes(kind)) {
      throw new ApiError(400, 'INVALID_EXCEPTION', 'Choose cancellation or missed pickup.');
    }
    const reason = requiredText(req.body?.reason, 'verified exception reason', 500);
    const result = await transaction(db, async (client) => {
      const { rows: [delivery] } = await client.query('SELECT * FROM deliveries WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!delivery?.courier_id) throw new ApiError(404, 'DELIVERY_NOT_FOUND', 'Assigned delivery not found.');
      const source = kind === 'cancellation'
        ? await client.query("SELECT 1 FROM delivery_cancellations WHERE delivery_id=$1 AND actor_role='courier'", [delivery.id])
        : await client.query('SELECT 1 FROM courier_incidents WHERE delivery_id=$1', [delivery.id]);
      if (!source.rowCount) throw new ApiError(409, 'NO_RELIABILITY_EVENT', 'Record the underlying event first.');
      const { rows: [existing] } = await client.query(
        'SELECT * FROM courier_reliability_exceptions WHERE delivery_id=$1 AND kind=$2', [delivery.id, kind]);
      if (existing) {
        if (existing.reason !== reason) throw new ApiError(409, 'EXCEPTION_EXISTS', 'This exception has another reason.');
        return { delivery, exception: existing };
      }
      const { rows: [exception] } = await client.query(
        'INSERT INTO courier_reliability_exceptions(delivery_id,kind,reason,verified_by) VALUES($1,$2,$3,$4) RETURNING *',
        [delivery.id, kind, reason, req.account.id]);
      await client.query(
        `INSERT INTO admin_action_audit(actor_id,action,target_id,details,actor_role,reason,outcome)
         VALUES($1,'verify_reliability_exception',$2,$3,'admin',$4,'accepted')`,
        [req.account.id, delivery.id, JSON.stringify({ kind, courierId: delivery.courier_id }), reason]);
      return { delivery, exception };
    });
    res.json({ exception: { deliveryId: result.delivery.id, kind, reason },
      reliability: await courierReliability(db, result.delivery.courier_id) });
  });
  return router;
}
