ALTER TABLE accounts DROP CONSTRAINT accounts_affiliation_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_affiliation_check CHECK (affiliation IN ('student','alumni','faculty','staff'));
CREATE UNIQUE INDEX one_pending_checkout_per_account ON checkouts(account_id) WHERE state='pending';
