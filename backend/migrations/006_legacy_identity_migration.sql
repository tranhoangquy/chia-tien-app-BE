-- N-06 local/test identity migration foundation. Legacy accounts remain
-- unauthenticated until a verified migration method is installed.
ALTER TABLE accounts
  ADD COLUMN migration_state text NOT NULL DEFAULT 'active'
    CHECK (migration_state IN ('active', 'migration_pending'));

ALTER TABLE accounts ADD CONSTRAINT pending_migration_is_registered
  CHECK (migration_state <> 'migration_pending' OR kind = 'registered');

CREATE TABLE legacy_email_verifications (
  id text PRIMARY KEY CHECK (length(id) > 0),
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX legacy_email_verifications_by_account
  ON legacy_email_verifications(account_uid, created_at DESC);
