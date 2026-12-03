-- N-02: durable create-command tombstones. Do not cascade on group/expense
-- deletion: a delayed retry must never resurrect a deliberately deleted item.
-- Account deletion still removes keys belonging to that principal.
CREATE TABLE idempotency_records (
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  scope text NOT NULL CHECK (length(scope) > 0),
  key text NOT NULL CHECK (length(key) BETWEEN 8 AND 128),
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  resource_id text NOT NULL CHECK (length(resource_id) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_uid, scope, key)
);
