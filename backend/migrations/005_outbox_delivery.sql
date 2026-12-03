-- N-03: keep committed group notifications durable for SSE replay.
-- 001 already created outbox_events. No historical migration is rewritten.
ALTER TABLE outbox_events
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object' AND octet_length(metadata::text) <= 1024);

-- No automatic retention is enabled. A future, reviewed cleanup may advance
-- this watermark before deleting older rows, making stale cursors explicit.
CREATE TABLE outbox_retention_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  min_replay_event_id bigint NOT NULL DEFAULT 0 CHECK (min_replay_event_id >= 0)
);
INSERT INTO outbox_retention_state (singleton, min_replay_event_id) VALUES (true, 0);
