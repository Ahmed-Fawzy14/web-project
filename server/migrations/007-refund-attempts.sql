CREATE TABLE refund_attempts (
  refund_id text NOT NULL REFERENCES refunds,
  attempt integer NOT NULL CHECK (attempt > 0),
  state text NOT NULL CHECK (state IN ('started','pending','paid','failed','unknown')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  provider_reference text,
  PRIMARY KEY (refund_id, attempt)
);
