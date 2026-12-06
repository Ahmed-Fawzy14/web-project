-- Keep event delivery idempotent while preserving the older notification requests.
ALTER TABLE notification_requests ADD COLUMN event_key text;
CREATE UNIQUE INDEX notification_recipient_event ON notification_requests(recipient_id, event_key)
  WHERE event_key IS NOT NULL;

CREATE TABLE courier_reliability_exceptions (
  delivery_id text NOT NULL REFERENCES deliveries(id),
  kind text NOT NULL CHECK (kind IN ('cancellation','missed_pickup')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  verified_by text NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (delivery_id, kind)
);

-- A case can be resumed, assigned, and safely retried by the requesting account.
ALTER TABLE support_cases ADD COLUMN delivery_id text REFERENCES deliveries(id);
ALTER TABLE support_cases ADD COLUMN idempotency_key text;
ALTER TABLE support_cases ADD COLUMN summary text;
ALTER TABLE support_cases ADD COLUMN assigned_to text REFERENCES accounts(id);
ALTER TABLE support_cases ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX support_case_request ON support_cases(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX support_case_queue ON support_cases(status, updated_at DESC);
CREATE TABLE support_case_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id text NOT NULL REFERENCES support_cases(id),
  sender_id text NOT NULL REFERENCES accounts(id),
  idempotency_key text NOT NULL,
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (case_id, sender_id, idempotency_key)
);

ALTER TABLE admin_action_audit ADD COLUMN actor_role text;
ALTER TABLE admin_action_audit ADD COLUMN reason text;
ALTER TABLE admin_action_audit ADD COLUMN outcome text;

-- The assistant stores proposed terms, never a provider credential or audio recording.
CREATE TABLE assistant_proposals (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES accounts(id),
  intent text NOT NULL,
  payload jsonb NOT NULL,
  quote jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','confirmed','discarded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz
);
CREATE INDEX assistant_proposals_user ON assistant_proposals(user_id, created_at DESC);
