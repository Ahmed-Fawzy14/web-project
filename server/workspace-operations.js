/** Project S15 data bridge for the existing role-based React views. */
import { hasRole } from './accounts.js';
import { formatDelivery } from './delivery.js';
import { courierReliability } from './reliability.js';
import { toSchematic } from './campus-geo.js';

const activeStages = new Set(['assigned', 'picked_up', 'no_show_pending', 'meeting']);

export async function readOperationalWorkspace(db, account, orders) {
  if (!account) return { orders, users: [], transactions: [] };
  const ids = orders.map(({ id }) => id);
  if (!ids.length) return { orders, users: [], transactions: await walletTransactions(db, account.id) };
  const { rows: deliveries } = await db.query(`
    SELECT DISTINCT ON (d.order_id) d.*, r.rating
    FROM deliveries d LEFT JOIN delivery_ratings r ON r.delivery_id=d.id
    WHERE d.order_id=ANY($1::text[])
      AND (d.customer_id=$2 OR d.courier_id=$2 OR
        ($3::boolean AND d.status='open'))
    ORDER BY d.order_id,d.created_at DESC,d.id DESC`,
    [ids, account.id, hasRole(account, 'courier')]);
  const deliveryIds = deliveries.map(({ id }) => id);
  const customerDeliveryIds = deliveries.filter(({ customer_id }) => customer_id === account.id).map(({ id }) => id);
  const { rows: offers } = customerDeliveryIds.length ? await db.query(`
    SELECT id,delivery_id,courier_id,amount,kind,state,created_at FROM delivery_offers
    WHERE delivery_id=ANY($1::text[]) AND state='pending' ORDER BY amount,created_at`,
    [customerDeliveryIds]) : { rows: [] };
  const { rows: locations } = customerDeliveryIds.length ? await db.query(`
    SELECT DISTINCT ON (delivery_id) delivery_id,lat,lng,recorded_at
    FROM delivery_locations WHERE delivery_id=ANY($1::text[]) AND role='courier'
    ORDER BY delivery_id,recorded_at DESC,id DESC`, [customerDeliveryIds]) : { rows: [] };
  const locationByDelivery = new Map(locations.map((location) => [location.delivery_id, location]));
  const personIds = [...new Set([...deliveries.flatMap((d) => [d.customer_id, d.courier_id]), ...offers.map((o) => o.courier_id)]
    .filter(Boolean))];
  const { rows: people } = personIds.length ? await db.query(
    'SELECT id,name,phone FROM accounts WHERE id=ANY($1::text[])', [personIds]) : { rows: [] };
  const connected = new Set([account.id, ...deliveries.filter((d) => activeStages.has(d.status) &&
    [d.customer_id, d.courier_id].includes(account.id))
    .flatMap((d) => [d.customer_id, d.courier_id])]);
  const users = await Promise.all(people.map(async (person) => ({
    id: person.id, name: person.name, phone: connected.has(person.id) ? person.phone : null,
    courierStats: await courierReliability(db, person.id),
  })));
  const byOrder = new Map(deliveries.map((d) => [d.order_id, d]));
  const mappedOrders = orders.map((order) => {
    const d = byOrder.get(order.id);
    if (!d) return order;
    const view = formatDelivery(d);
    const location = locationByDelivery.get(d.id);
    return {
      ...order, wantsDelivery: true,
      delivery: {
        ...view, fee: view.feePiastres / 100, suggestedFee: view.suggestedFeePiastres / 100,
        feePaid: ['held', 'released', 'settled', 'frozen'].includes(view.feeState),
        address: { ...view.address, directions: view.address.notes },
        postedAt: view.createdAt, rating: d.rating,
        courierPoint: location && activeStages.has(d.status) ? toSchematic(location) : null,
        locationAt: location?.recorded_at.getTime() ?? null,
        bids: offers.filter((o) => o.delivery_id === d.id).map((o) => ({
          id: o.id, courierId: o.courier_id, amount: o.amount / 100,
          state: o.state, at: o.created_at.getTime(),
        })),
      },
    };
  });
  return { orders: mappedOrders, users, transactions: await walletTransactions(db, account.id),
    deliveryIds };
}

async function walletTransactions(db, accountId) {
  const { rows } = await db.query(`
    SELECT id,kind,amount,order_id,note,created_at FROM wallet_entries
    WHERE account_id=$1 ORDER BY id DESC LIMIT 200`, [accountId]);
  return rows.map((row) => ({
    id: `wallet-${row.id}`, ownerId: accountId,
    type: ['earning', 'cancellation_pay', 'no_show_pay', 'dispute_pay'].includes(row.kind)
      ? 'earning' : row.kind === 'refund_credit' ? 'refund' : row.kind,
    amount: Math.abs(row.amount) / 100, walletDelta: row.amount / 100,
    orderId: row.order_id, method: 'wallet', note: row.note,
    state: 'recorded', at: row.created_at.getTime(),
  }));
}
