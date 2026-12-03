-- N-07 local/test identity foundation. Existing accounts are claimed, but
-- future password registrations must remain pending until email is verified.
CREATE TABLE account_email_claims (
  email_key text PRIMARY KEY CHECK (length(email_key) > 0 AND email_key = lower(btrim(email_key))),
  account_uid text NOT NULL UNIQUE REFERENCES accounts(uid) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'verified', 'legacy_unverified')),
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  UNIQUE (email_key, account_uid),
  CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);

-- Historical Node test accounts predate email-verification policy. Reserve
-- their emails without falsely claiming verification happened.
INSERT INTO account_email_claims(email_key, account_uid, status)
SELECT email_key, uid, 'legacy_unverified' FROM accounts WHERE email_key IS NOT NULL;

CREATE TABLE pending_email_registrations (
  account_uid text PRIMARY KEY REFERENCES accounts(uid) ON DELETE CASCADE,
  email text NOT NULL CHECK (length(btrim(email)) > 0),
  email_key text NOT NULL UNIQUE,
  profile_name text NOT NULL CHECK (length(btrim(profile_name)) > 0),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (email_key, account_uid)
    REFERENCES account_email_claims(email_key, account_uid) ON DELETE CASCADE
);

CREATE TABLE registration_verifications (
  id text PRIMARY KEY CHECK (length(id) > 0),
  account_uid text NOT NULL REFERENCES pending_email_registrations(account_uid) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);
CREATE INDEX registration_verifications_by_account
  ON registration_verifications(account_uid, created_at DESC);

CREATE TABLE registration_mail_outbox (
  id text PRIMARY KEY CHECK (length(id) > 0),
  verification_id text NOT NULL REFERENCES registration_verifications(id) ON DELETE CASCADE,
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
CREATE INDEX registration_mail_outbox_ready
  ON registration_mail_outbox(available_at, created_at) WHERE status='pending';

CREATE TABLE oidc_login_challenges (
  id text PRIMARY KEY CHECK (length(id) > 0),
  source_session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  state_hash bytea NOT NULL UNIQUE CHECK (octet_length(state_hash) = 32),
  nonce_hash bytea NOT NULL UNIQUE CHECK (octet_length(nonce_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);
CREATE INDEX oidc_login_challenges_by_session
  ON oidc_login_challenges(source_session_id, created_at DESC);
