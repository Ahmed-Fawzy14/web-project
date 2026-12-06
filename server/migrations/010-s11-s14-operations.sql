-- S11: one customer rating per completed delivery.
CREATE TABLE delivery_ratings (
  delivery_id text PRIMARY KEY REFERENCES deliveries(id),
  customer_id text NOT NULL REFERENCES accounts(id),
  courier_id text NOT NULL REFERENCES accounts(id),
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_ratings_courier ON delivery_ratings(courier_id);
CREATE TABLE courier_incidents (
  delivery_id text PRIMARY KEY REFERENCES deliveries(id),
  courier_id text NOT NULL REFERENCES accounts(id),
  kind text NOT NULL CHECK (kind='missed_pickup'),
  note text NOT NULL CHECK (length(note) BETWEEN 1 AND 500),
  recorded_by text NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX courier_incidents_courier ON courier_incidents(courier_id);

-- S12: human escalation and an immutable record of decisions.
CREATE TABLE support_cases (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES accounts(id),
  order_id text REFERENCES orders(id),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  transcript jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text REFERENCES accounts,
  resolution_note text,
  outcome text CHECK (outcome IN ('no_action', 'refund')),
  refund_amount integer NOT NULL DEFAULT 0 CHECK (refund_amount >= 0)
);
CREATE INDEX support_cases_user ON support_cases(user_id, created_at DESC);
CREATE INDEX support_cases_open ON support_cases(created_at) WHERE status='open';
CREATE TABLE admin_action_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id text NOT NULL REFERENCES accounts(id),
  action text NOT NULL,
  target_id text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- S14: requests remain append-only; read state belongs to each recipient.
CREATE TABLE notification_reads (
  request_id bigint PRIMARY KEY REFERENCES notification_requests(id) ON DELETE CASCADE,
  recipient_id text NOT NULL REFERENCES accounts(id),
  read_at timestamptz NOT NULL DEFAULT now()
);
