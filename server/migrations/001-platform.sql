CREATE TABLE accounts (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL,
  phone text NOT NULL,
  affiliation text NOT NULL CHECK (affiliation IN ('student', 'alumni', 'staff')),
  password_hash text NOT NULL,
  email_verified boolean NOT NULL DEFAULT false
);
CREATE TABLE account_roles (
  account_id text NOT NULL REFERENCES accounts,
  role text NOT NULL CHECK (role IN ('customer', 'courier', 'restaurant', 'admin')),
  PRIMARY KEY (account_id, role)
);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_account ON sessions(account_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE account_tokens (
  token_hash text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts,
  kind text NOT NULL CHECK (kind IN ('verify', 'recover')),
  expires_at timestamptz NOT NULL
);
CREATE INDEX account_tokens_expiry ON account_tokens(expires_at);
CREATE TABLE verification_reviews (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts,
  kind text NOT NULL CHECK (kind IN ('customer', 'courier')),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  file_name text,
  file_type text,
  file_bytes bytea CHECK (octet_length(file_bytes) BETWEEN 1 AND 5242880),
  reviewer_id text REFERENCES accounts,
  reviewed_at timestamptz,
  reason text
);
CREATE INDEX verification_account ON verification_reviews(account_id, kind, submitted_at DESC);
CREATE UNIQUE INDEX one_pending_review ON verification_reviews(account_id, kind) WHERE status = 'pending';

CREATE TABLE outlets (
  id text PRIMARY KEY,
  details jsonb NOT NULL,
  last_sequence integer NOT NULL DEFAULT 0
);
CREATE TABLE outlet_staff (
  outlet_id text NOT NULL REFERENCES outlets,
  account_id text NOT NULL REFERENCES accounts,
  PRIMARY KEY (outlet_id, account_id)
);
CREATE TABLE menu_items (
  outlet_id text NOT NULL REFERENCES outlets,
  id text NOT NULL,
  details jsonb NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  PRIMARY KEY (outlet_id, id)
);
CREATE TABLE orders (
  id text PRIMARY KEY,
  outlet_id text NOT NULL REFERENCES outlets,
  customer_id text REFERENCES accounts,
  seq integer NOT NULL CHECK (seq > 0),
  source text NOT NULL CHECK (source IN ('app', 'walk-in')),
  status text NOT NULL CHECK (status IN ('queued', 'preparing', 'ready', 'collected', 'cancelled')),
  total integer NOT NULL CHECK (total >= 0),
  payment_method text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ready_at timestamptz,
  collected_at timestamptz,
  CHECK ((source = 'walk-in') = (customer_id IS NULL)),
  UNIQUE (outlet_id, seq)
);
CREATE UNIQUE INDEX one_preparing_per_outlet ON orders(outlet_id) WHERE status = 'preparing';
CREATE INDEX orders_customer ON orders(customer_id, created_at DESC);
CREATE TABLE order_items (
  order_id text NOT NULL REFERENCES orders,
  line_number integer NOT NULL CHECK (line_number >= 0),
  snapshot jsonb NOT NULL,
  PRIMARY KEY (order_id, line_number)
);
CREATE TABLE checkouts (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts,
  outlet_id text NOT NULL REFERENCES outlets,
  idempotency_key text NOT NULL,
  input_hash text NOT NULL,
  method text NOT NULL CHECK (method IN ('card', 'apple_pay', 'wallet')),
  total integer NOT NULL CHECK (total >= 0),
  lines jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'paid', 'failed')),
  order_id text UNIQUE REFERENCES orders,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key),
  CHECK ((state = 'paid') = (order_id IS NOT NULL))
);
CREATE TABLE payment_events (
  id text PRIMARY KEY,
  checkout_id text NOT NULL REFERENCES checkouts,
  outcome text NOT NULL CHECK (outcome IN ('paid', 'failed')),
  amount integer NOT NULL CHECK (amount >= 0),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE refunds (
  id text PRIMARY KEY,
  checkout_id text NOT NULL REFERENCES checkouts,
  amount integer NOT NULL CHECK (amount > 0),
  state text NOT NULL CHECK (state IN ('pending', 'paid', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE queue_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outlet_id text NOT NULL REFERENCES outlets,
  order_id text NOT NULL REFERENCES orders,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE email_outbox (
  id text PRIMARY KEY,
  recipient text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('verify', 'recover')),
  token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
