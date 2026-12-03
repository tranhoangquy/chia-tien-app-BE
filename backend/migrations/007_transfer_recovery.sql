-- N-06: bind a completed transfer to a client-held random recovery key.
-- Existing rows (if any) remain nullable and cannot use the new recovery API.
ALTER TABLE account_transfers ADD COLUMN attempt_key_hash bytea UNIQUE
  CHECK (attempt_key_hash IS NULL OR octet_length(attempt_key_hash) = 32);
