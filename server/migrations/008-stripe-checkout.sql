ALTER TABLE checkouts ADD COLUMN provider text NOT NULL DEFAULT 'simulated'
  CHECK (provider IN ('simulated', 'stripe_sandbox'));
ALTER TABLE checkouts ADD COLUMN provider_session_id text UNIQUE;
ALTER TABLE checkouts ADD COLUMN provider_payment_id text UNIQUE;
