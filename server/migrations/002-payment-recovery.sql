ALTER TABLE checkouts ADD COLUMN last_retry_at timestamptz;
CREATE INDEX pending_checkout_retries ON checkouts(last_retry_at, created_at) WHERE state='pending';
ALTER TABLE refunds ADD COLUMN provider_reference text;
