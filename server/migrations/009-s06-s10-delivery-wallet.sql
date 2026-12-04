-- S06–S10: order edits, deliveries, handoffs and the wallet ledger. Money is integer piastres.

-- Orders gain the S09 "not collected" outcome and cancellation time.
ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN ('queued', 'preparing', 'ready', 'collected', 'cancelled', 'not_collected'));
ALTER TABLE orders ADD COLUMN cancelled_at timestamptz;

-- Checkouts also carry follow-up payments: an edit's price increase (S06) or a delivery fee (S07).
ALTER TABLE checkouts ADD COLUMN purpose text NOT NULL DEFAULT 'order'
  CHECK (purpose IN ('order', 'order_edit', 'delivery_fee'));
ALTER TABLE checkouts ADD COLUMN target_order_id text REFERENCES orders;
ALTER TABLE checkouts ADD COLUMN target_id text;
ALTER TABLE checkouts DROP CONSTRAINT checkouts_check;
ALTER TABLE checkouts ADD CONSTRAINT checkouts_order_link
  CHECK (purpose <> 'order' OR ((state = 'paid') = (order_id IS NOT NULL)));
ALTER TABLE checkouts ADD CONSTRAINT checkouts_extra_link
  CHECK (purpose = 'order' OR (order_id IS NULL AND target_order_id IS NOT NULL AND target_id IS NOT NULL));
DROP INDEX one_pending_checkout_per_account;
CREATE UNIQUE INDEX one_pending_checkout_per_account ON checkouts(account_id) WHERE state = 'pending' AND purpose = 'order';
CREATE UNIQUE INDEX one_pending_extra_per_target ON checkouts(target_id) WHERE state = 'pending' AND purpose <> 'order';
CREATE INDEX checkouts_target_order ON checkouts(target_order_id) WHERE target_order_id IS NOT NULL;

-- Refunds can go back to the original method or into the wallet.
ALTER TABLE refunds ADD COLUMN destination text NOT NULL DEFAULT 'original'
  CHECK (destination IN ('original', 'wallet'));

-- S10: append-only ledger. Balance = sum of entries. "earnings" can be withdrawn, "credit" can only be spent.
CREATE TABLE wallet_entries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text REFERENCES accounts,
  kind text NOT NULL CHECK (kind IN (
    'earning', 'cancellation_pay', 'no_show_pay', 'dispute_pay', 'refund_credit', 'payment',
    'withdrawal_hold', 'withdrawal_release', 'commission')),
  bucket text NOT NULL CHECK (bucket IN ('earnings', 'credit', 'platform')),
  amount integer NOT NULL CHECK (amount <> 0),
  order_id text REFERENCES orders,
  delivery_id text,
  checkout_id text REFERENCES checkouts,
  withdrawal_id text,
  idempotency_key text NOT NULL UNIQUE,
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'commission') = (account_id IS NULL)),
  CHECK ((bucket = 'platform') = (account_id IS NULL)),
  CHECK (order_id IS NOT NULL OR withdrawal_id IS NOT NULL OR checkout_id IS NOT NULL)
);
CREATE INDEX wallet_entries_account ON wallet_entries(account_id, bucket);
CREATE FUNCTION wallet_entries_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'wallet entries are append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER wallet_entries_immutable BEFORE UPDATE OR DELETE ON wallet_entries
  FOR EACH ROW EXECUTE FUNCTION wallet_entries_append_only();

CREATE TABLE withdrawals (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts,
  amount integer NOT NULL CHECK (amount >= 5000),
  state text NOT NULL CHECK (state IN ('requested', 'paid', 'rejected')),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_by text REFERENCES accounts,
  reason text,
  reference text,
  UNIQUE (account_id, idempotency_key)
);

-- S06: one row per edit attempt.
CREATE TABLE order_edits (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders,
  account_id text NOT NULL REFERENCES accounts,
  idempotency_key text NOT NULL,
  input_hash text NOT NULL,
  new_lines jsonb NOT NULL,
  old_total integer NOT NULL,
  new_total integer NOT NULL,
  difference integer NOT NULL,
  refund_destination text NOT NULL CHECK (refund_destination IN ('original', 'wallet')),
  state text NOT NULL CHECK (state IN ('pending_payment', 'applied', 'failed', 'cancelled', 'rejected')),
  reason text,
  created_at timestamptz NOT NULL,
  decided_at timestamptz,
  UNIQUE (order_id, idempotency_key)
);
CREATE UNIQUE INDEX one_pending_edit_per_order ON order_edits(order_id) WHERE state = 'pending_payment';

-- S07–S09: deliveries.
CREATE TABLE deliveries (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders,
  customer_id text NOT NULL REFERENCES accounts,
  outlet_id text NOT NULL REFERENCES outlets,
  status text NOT NULL CHECK (status IN (
    'open', 'assigned', 'picked_up', 'no_show_pending', 'meeting', 'delivered', 'no_show',
    'cancelled', 'courier_cancelled', 'expired', 'closed', 'problem', 'resolved')),
  building_id text NOT NULL,
  floor text NOT NULL,
  room text NOT NULL,
  notes text NOT NULL DEFAULT '',
  pin_x numeric NOT NULL,
  pin_y numeric NOT NULL,
  walk_minutes integer NOT NULL,
  suggested_fee integer NOT NULL,
  fee integer NOT NULL CHECK (fee BETWEEN 1000 AND 50000),
  courier_id text REFERENCES accounts,
  offer_id text,
  fee_checkout_id text REFERENCES checkouts,
  fee_state text NOT NULL DEFAULT 'none' CHECK (fee_state IN ('none', 'held', 'released', 'refunded', 'frozen', 'settled')),
  created_at timestamptz NOT NULL,
  assigned_at timestamptz,
  picked_up_at timestamptz,
  arrived_at timestamptz,
  no_show_at timestamptz,
  meeting_until timestamptz,
  delivered_at timestamptz,
  closed_at timestamptz,
  problem_reason text,
  resolution text,
  CHECK ((status IN ('assigned', 'picked_up', 'no_show_pending', 'meeting', 'delivered', 'no_show')) <= (courier_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_active_delivery_per_order ON deliveries(order_id)
  WHERE status IN ('open', 'assigned', 'picked_up', 'no_show_pending', 'meeting', 'problem');
CREATE UNIQUE INDEX one_active_job_per_courier ON deliveries(courier_id)
  WHERE status IN ('assigned', 'picked_up', 'no_show_pending', 'meeting');
CREATE INDEX deliveries_open ON deliveries(created_at) WHERE status = 'open';

CREATE TABLE delivery_offers (
  id text PRIMARY KEY,
  delivery_id text NOT NULL REFERENCES deliveries,
  courier_id text NOT NULL REFERENCES accounts,
  amount integer NOT NULL CHECK (amount BETWEEN 1000 AND 50000),
  kind text NOT NULL CHECK (kind IN ('accept', 'counter')),
  state text NOT NULL CHECK (state IN ('pending', 'accepted', 'declined', 'closed')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX one_pending_offer_per_courier ON delivery_offers(delivery_id, courier_id) WHERE state = 'pending';

CREATE TABLE delivery_cancellations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id text NOT NULL REFERENCES deliveries,
  actor_id text REFERENCES accounts,
  actor_role text NOT NULL CHECK (actor_role IN ('customer', 'courier', 'system', 'admin')),
  scope text NOT NULL CHECK (scope IN ('delivery', 'order')),
  stage text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX delivery_cancellations_courier ON delivery_cancellations(actor_id, created_at) WHERE actor_role = 'courier';

CREATE TABLE courier_blocks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  courier_id text NOT NULL REFERENCES accounts,
  blocked_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE delivery_locations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id text NOT NULL REFERENCES deliveries,
  account_id text NOT NULL REFERENCES accounts,
  role text NOT NULL CHECK (role IN ('courier', 'customer')),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  inside_area boolean NOT NULL,
  recorded_at timestamptz NOT NULL
);
CREATE INDEX delivery_locations_latest ON delivery_locations(delivery_id, role, recorded_at DESC);

CREATE TABLE no_show_disputes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id text NOT NULL REFERENCES deliveries,
  courier_id text NOT NULL REFERENCES accounts,
  customer_id text NOT NULL REFERENCES accounts,
  created_at timestamptz NOT NULL
);

-- S09: live codes are stored hashed and erased after use or expiry; the handoff record stays.
CREATE TABLE handoff_codes (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders,
  delivery_id text REFERENCES deliveries,
  stage text NOT NULL CHECK (stage IN ('customer_pickup', 'courier_pickup', 'delivery')),
  holder_id text NOT NULL REFERENCES accounts,
  code_hash text NOT NULL UNIQUE,
  short_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL,
  CHECK ((stage = 'customer_pickup') = (delivery_id IS NULL))
);
CREATE UNIQUE INDEX one_code_per_stage ON handoff_codes(order_id, stage);

CREATE TABLE handoff_records (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders,
  delivery_id text REFERENCES deliveries,
  stage text NOT NULL,
  holder_id text NOT NULL REFERENCES accounts,
  scanner_id text NOT NULL REFERENCES accounts,
  method text NOT NULL CHECK (method IN ('qr', 'typed')),
  created_at timestamptz NOT NULL
);

CREATE TABLE handoff_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts,
  created_at timestamptz NOT NULL
);
CREATE INDEX handoff_failures_account ON handoff_failures(account_id, created_at);

-- Notifications are only requested here; S14 delivers them.
CREATE TABLE notification_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient_id text NOT NULL REFERENCES accounts,
  kind text NOT NULL,
  message text NOT NULL,
  order_id text REFERENCES orders,
  delivery_id text,
  created_at timestamptz NOT NULL
);
CREATE INDEX notification_requests_recipient ON notification_requests(recipient_id, created_at DESC);
