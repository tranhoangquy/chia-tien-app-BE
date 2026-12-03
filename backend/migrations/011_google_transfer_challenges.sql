-- Local/test Google transfer and recovery proof. No raw OIDC token/state/nonce.
CREATE TABLE google_transfer_challenges (
  id text PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('transfer', 'recover')),
  source_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  source_session_id text REFERENCES sessions(id) ON DELETE CASCADE,
  target_uid text REFERENCES accounts(uid),
  intent_hash bytea NOT NULL CHECK (octet_length(intent_hash)=32),
  state_hash bytea NOT NULL UNIQUE CHECK (octet_length(state_hash)=32),
  nonce_hash bytea NOT NULL UNIQUE CHECK (octet_length(nonce_hash)=32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((mode='transfer' AND source_session_id IS NOT NULL AND target_uid IS NULL)
      OR (mode='recover' AND source_session_id IS NULL AND target_uid IS NOT NULL))
);
CREATE INDEX google_transfer_challenges_source ON google_transfer_challenges(source_uid,mode,created_at DESC);
