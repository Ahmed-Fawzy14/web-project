ALTER TABLE refunds ADD COLUMN last_attempt_at timestamptz;
CREATE INDEX refunds_recovery ON refunds(last_attempt_at, updated_at) WHERE state<>'paid';
