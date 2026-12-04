/** S06–S10 only request notifications. S14 (live updates and notifications) delivers them. */
export async function requestNotification(client, { recipientId, kind, message, orderId = null, deliveryId = null, at }) {
  if (!recipientId) return;
  await client.query(
    `INSERT INTO notification_requests(recipient_id,kind,message,order_id,delivery_id,created_at)
     VALUES ($1,$2,$3,$4,$5,$6)`, [recipientId, kind, message, orderId, deliveryId, at],
  );
}
