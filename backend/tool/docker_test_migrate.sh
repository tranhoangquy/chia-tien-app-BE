#!/usr/bin/env bash
set -euo pipefail

: "${TRIPI_TEST_DB_PASSWORD:?Set an ephemeral test admin password}"
: "${TRIPI_TEST_APP_PASSWORD:?Set an ephemeral test runtime password}"
[[ "${TRIPI_ENV:-}" == test && "${TRIPI_DOCKER_TEST:-}" == true &&
  "${TRIPI_PGHOST:-}" == 127.0.0.1 && "${TRIPI_PGDATABASE:-}" == tripi_test_* ]] || {
  echo 'Docker migration refused: test-only configuration required' >&2; exit 2;
}

export PGPASSWORD="$TRIPI_TEST_DB_PASSWORD"
bash tool/migrate.sh
psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$TRIPI_PGPORT" -U "$TRIPI_PGUSER" \
  -d "$TRIPI_PGDATABASE" -v app_password="$TRIPI_TEST_APP_PASSWORD" \
  -f tool/setup_test_runtime_role.sql
