/** Deliver verification and recovery messages without logging tokens or recipient details. */
import nodemailer from 'nodemailer';

/** Turn the configured SMTP transport into a scoped account-mail sender. */
export function createMailer({ smtpUrl, from, origin }) {
  if (!smtpUrl) return null;
  if (!from) throw new Error('Set SMTP_FROM to enable account emails.');
  const transport = nodemailer.createTransport(smtpUrl, { connectionTimeout: 5000, socketTimeout: 10000 });
  return async ({ recipient, kind, token, id }) => {
    const subject = kind === 'verify' ? 'Verify your OtlobAUC email' : 'Reset your OtlobAUC password';
    const link = new URL(origin);
    link.hash = `/login?${new URLSearchParams({ accountAction: kind, token })}`;
    await transport.sendMail({
      from, to: recipient, subject, messageId: `<${id}@otlobauc>`,
      text: `${subject}\n\n${link.href}\n\nThis link expires 30 minutes after you request it.`,
    });
  };
}

/** Lease messages before sending so concurrent workers do not send the same pending message. */
export async function deliverAccountMail(db, send, log) {
  if (!send) return;
  const { rows } = await db.query(
    `WITH pending AS (SELECT id FROM email_outbox
       WHERE created_at>now()-interval '30 minutes'
       AND (last_attempt_at IS NULL OR last_attempt_at<now()-interval '1 minute')
       ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 10)
     UPDATE email_outbox SET last_attempt_at=now() FROM pending WHERE email_outbox.id=pending.id
     RETURNING email_outbox.*`,
  );
  for (const message of rows) {
    try {
      await send(message);
      await db.query('DELETE FROM email_outbox WHERE id=$1', [message.id]);
    } catch (error) {
      log({ event: 'account_mail_failed', messageId: message.id, type: error.name });
    }
  }
}
