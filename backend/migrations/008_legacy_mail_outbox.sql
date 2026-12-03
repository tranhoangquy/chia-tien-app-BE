-- N-06 local/test mail policy. No plaintext verification token is persisted.
CREATE TABLE legacy_email_cooldowns (
  email_key_hash bytea PRIMARY KEY CHECK (octet_length(email_key_hash) = 32),
  last_issued_at timestamptz NOT NULL
);

CREATE TABLE legacy_mail_outbox (
  id text PRIMARY KEY CHECK (length(id) > 0),
  verification_id text NOT NULL REFERENCES legacy_email_verifications(id) ON DELETE CASCADE,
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

CREATE INDEX legacy_mail_outbox_ready ON legacy_mail_outbox(available_at, created_at)
  WHERE status = 'pending';
