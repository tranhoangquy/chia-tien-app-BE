-- N-07 test-only active account password recovery. Tokens are stored as hashes.
CREATE TABLE password_reset_verifications (
  id text PRIMARY KEY CHECK (length(id) > 0),
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX password_reset_verifications_by_account
  ON password_reset_verifications(account_uid, created_at DESC);

CREATE TABLE password_reset_mail_outbox (
  id text PRIMARY KEY CHECK (length(id) > 0),
  verification_id text NOT NULL REFERENCES password_reset_verifications(id) ON DELETE CASCADE,
  recipient_email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id text,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  completed_at timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'suppressed')),
  CHECK ((lease_id IS NULL) = (lease_until IS NULL)),
  CHECK (status = 'pending' OR (completed_at IS NOT NULL AND lease_id IS NULL))
);

CREATE INDEX password_reset_mail_outbox_ready
  ON password_reset_mail_outbox(available_at, created_at) WHERE status='pending';
