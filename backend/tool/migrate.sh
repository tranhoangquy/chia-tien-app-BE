#!/usr/bin/env bash
set -euo pipefail

# Deliberately accepts only a named local development/test database.
: "${TRIPI_ENV:?Set TRIPI_ENV=development or test}"
: "${TRIPI_PGHOST:?Set TRIPI_PGHOST to a local socket directory or loopback}"
: "${TRIPI_PGPORT:?Set TRIPI_PGPORT}"
: "${TRIPI_PGUSER:?Set TRIPI_PGUSER}"
: "${TRIPI_PGDATABASE:?Set TRIPI_PGDATABASE}"
case "$TRIPI_ENV" in development|test) ;; *) echo 'Migration refused: non-local environment' >&2; exit 2 ;; esac
case "$TRIPI_ENV:$TRIPI_PGDATABASE" in
  development:tripi_dev_*|test:tripi_test_*) ;;
  *) echo 'Migration refused: environment/database name mismatch' >&2; exit 2 ;;
esac
case "$TRIPI_PGHOST" in
  127.0.0.1|localhost|/private/tmp/*|/tmp/*) ;;
  *) echo 'Migration refused: host must be loopback or a temp socket' >&2; exit 2 ;;
esac

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
migrations_dir="$script_dir/../migrations"
psql_args=(-X -v ON_ERROR_STOP=1 -h "$TRIPI_PGHOST" -p "$TRIPI_PGPORT" -U "$TRIPI_PGUSER" -d "$TRIPI_PGDATABASE")

actual_database=$(psql "${psql_args[@]}" -tA -c 'SELECT current_database()')
if [[ "$actual_database" != "$TRIPI_PGDATABASE" ]]; then
  echo 'Migration refused: actual database does not match requested database' >&2
  exit 2
fi

psql "${psql_args[@]}" -q -c 'BEGIN;
  SELECT pg_advisory_xact_lock(827734033);
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY CHECK (version > 0),
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE OR REPLACE FUNCTION tripi_assert_migration_checksum(
    requested_version integer, expected_checksum text
  ) RETURNS void LANGUAGE plpgsql AS $$
  DECLARE prior_checksum text;
  BEGIN
    SELECT checksum INTO prior_checksum FROM schema_migrations
      WHERE version = requested_version;
    IF FOUND AND prior_checksum <> expected_checksum THEN
      RAISE EXCEPTION '\''Migration checksum mismatch for version %'\'', requested_version;
    END IF;
  END $$;
  COMMIT;'

for file in "$migrations_dir"/[0-9][0-9][0-9]_*.sql; do
  [[ -f "$file" ]] || { echo 'No SQL migrations found' >&2; exit 2; }
  base=$(basename -- "$file")
  version=$((10#${base:0:3}))
  if command -v sha256sum >/dev/null 2>&1; then
    checksum=$(sha256sum "$file" | cut -d ' ' -f 1)
  else
    checksum=$(shasum -a 256 "$file" | cut -d ' ' -f 1)
  fi
  psql "${psql_args[@]}" -q \
    -v version="$version" -v checksum="$checksum" -v migration_file="$file" \
    -f "$script_dir/migrate_one.psql"
done

echo 'Migrations complete'
