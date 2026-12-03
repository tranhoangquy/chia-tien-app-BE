-- Checkpoint B: empty local/test PostgreSQL only. Applied transactionally.
CREATE TABLE accounts (
  uid text PRIMARY KEY CHECK (length(uid) > 0),
  kind text NOT NULL CHECK (kind IN ('guest', 'registered')),
  email text,
  email_key text UNIQUE,
  profile_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'guest' AND email IS NULL AND email_key IS NULL) OR
         (kind = 'registered' AND email IS NOT NULL AND email_key IS NOT NULL)),
  CHECK (email IS NULL OR length(btrim(email)) > 0)
);

CREATE TABLE account_credentials (
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('password', 'google')),
  password_hash text,
  provider_subject text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_uid, provider),
  UNIQUE (provider, provider_subject),
  CHECK ((provider = 'password' AND password_hash IS NOT NULL AND provider_subject IS NULL) OR
         (provider = 'google' AND password_hash IS NULL AND provider_subject IS NOT NULL))
);

CREATE TABLE sessions (
  id text PRIMARY KEY CHECK (length(id) > 0),
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  access_hash bytea NOT NULL UNIQUE,
  refresh_hash bytea NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  rotation bigint NOT NULL DEFAULT 0 CHECK (rotation >= 0),
  CHECK (expires_at > issued_at AND refresh_expires_at > issued_at),
  CHECK (octet_length(access_hash) = 32 AND octet_length(refresh_hash) = 32)
);

CREATE TABLE groups (
  id text PRIMARY KEY CHECK (length(id) > 0),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  icon text NOT NULL DEFAULT '',
  creator_uid text NOT NULL REFERENCES accounts(uid),
  created_at timestamptz NOT NULL DEFAULT now(),
  accounting_revision bigint NOT NULL DEFAULT 0 CHECK (accounting_revision >= 0)
);

CREATE TABLE member_identities (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id text NOT NULL CHECK (length(member_id) > 0),
  last_known_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, member_id)
);

CREATE TABLE active_members (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id text NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  normalized_name text NOT NULL CHECK (length(normalized_name) > 0),
  account_uid text REFERENCES accounts(uid),
  PRIMARY KEY (group_id, member_id),
  FOREIGN KEY (group_id, member_id) REFERENCES member_identities(group_id, member_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (group_id, normalized_name)
);
CREATE UNIQUE INDEX active_members_one_account_per_group
  ON active_members(group_id, account_uid) WHERE account_uid IS NOT NULL;

CREATE TABLE group_memberships (
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('creator', 'invite', 'legacy')),
  invite_token text,
  member_id text,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_uid, group_id),
  FOREIGN KEY (group_id, member_id) REFERENCES active_members(group_id, member_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX group_memberships_by_group ON group_memberships(group_id, account_uid);

CREATE TABLE guest_group_slots (
  account_uid text NOT NULL REFERENCES accounts(uid) ON DELETE CASCADE,
  slot_no smallint NOT NULL CHECK (slot_no BETWEEN 0 AND 2),
  group_id text NOT NULL UNIQUE REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (account_uid, slot_no)
);

CREATE TABLE expenses (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  note text,
  amount bigint NOT NULL CHECK (amount > 0),
  paid_by_member_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, id),
  FOREIGN KEY (group_id, paid_by_member_id) REFERENCES active_members(group_id, member_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX expenses_by_group_time ON expenses(group_id, created_at DESC, id);

CREATE TABLE expense_participants (
  group_id text NOT NULL,
  expense_id text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  member_id text NOT NULL,
  included boolean NOT NULL,
  final_owed_amount bigint NOT NULL CHECK (final_owed_amount >= 0),
  PRIMARY KEY (group_id, expense_id, position),
  UNIQUE (group_id, expense_id, member_id),
  FOREIGN KEY (group_id, expense_id) REFERENCES expenses(group_id, id) ON DELETE CASCADE,
  FOREIGN KEY (group_id, member_id) REFERENCES active_members(group_id, member_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CHECK (included OR final_owed_amount = 0)
);

CREATE TABLE settlements (
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) > 0),
  from_member_id text NOT NULL,
  to_member_id text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL CHECK (status IN ('pending', 'paid')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  from_member_name text,
  to_member_name text,
  PRIMARY KEY (group_id, id),
  FOREIGN KEY (group_id, from_member_id) REFERENCES member_identities(group_id, member_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (group_id, to_member_id) REFERENCES member_identities(group_id, member_id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  CHECK (from_member_id <> to_member_id),
  CHECK ((status = 'paid' AND paid_at IS NOT NULL) OR
         (status = 'pending' AND paid_at IS NULL))
);
CREATE INDEX settlements_by_group_status ON settlements(group_id, status, created_at, id);

CREATE TABLE invites (
  token text PRIMARY KEY CHECK (token ~ '^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$'),
  group_id text NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  group_name_snapshot text NOT NULL,
  group_icon_snapshot text NOT NULL DEFAULT '',
  member_count_snapshot integer NOT NULL CHECK (member_count_snapshot >= 0),
  total_spent_snapshot bigint NOT NULL CHECK (total_spent_snapshot >= 0),
  CHECK (expires_at = created_at + interval '24 hours'),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE UNIQUE INDEX invites_one_unrevoked_per_group
  ON invites(group_id) WHERE revoked_at IS NULL;

CREATE TABLE transfer_attempts (
  source_uid text PRIMARY KEY REFERENCES accounts(uid),
  attempt_id text NOT NULL UNIQUE,
  nonce_hash bytea NOT NULL,
  target_uid text REFERENCES accounts(uid),
  status text NOT NULL,
  expires_at timestamptz NOT NULL,
  rate_window_started_at timestamptz,
  rate_count integer NOT NULL DEFAULT 0 CHECK (rate_count >= 0)
);

CREATE TABLE account_transfers (
  source_uid text PRIMARY KEY REFERENCES accounts(uid),
  target_uid text NOT NULL REFERENCES accounts(uid),
  status text NOT NULL,
  completed_at timestamptz,
  group_count integer NOT NULL DEFAULT 0 CHECK (group_count >= 0),
  result_checksum text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (source_uid <> target_uid)
);

CREATE TABLE outbox_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id text NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 0),
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_by_group ON outbox_events(group_id, event_id);

CREATE TABLE migration_map (
  source_system text NOT NULL,
  source_path text NOT NULL,
  target_table text NOT NULL,
  target_key text NOT NULL,
  source_checksum text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL,
  PRIMARY KEY (source_system, source_path)
);

CREATE INDEX sessions_by_account ON sessions(account_uid, revoked_at);
