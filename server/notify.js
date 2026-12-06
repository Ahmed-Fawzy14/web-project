/** S06–S10 only request notifications. S14 (live updates and notifications) delivers them. */
export async function requestNotification(client, { recipientId, kind, message, orderId = null, deliveryId = null, eventKey = null, at }) {
  if (!recipientId) return;
  await client.query(
    `INSERT INTO notification_requests(recipient_id,kind,message,order_id,delivery_id,event_key,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [recipientId, kind, message, orderId, deliveryId, eventKey, at],
  );
}
