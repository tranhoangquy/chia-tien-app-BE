\set ON_ERROR_STOP on
-- Run only against the isolated Checkpoint B test database as migration admin.
DO $$ BEGIN
  IF current_database() !~ '^tripi_test_' THEN
    RAISE EXCEPTION 'Runtime role setup requires a tripi_test_ database';
  END IF;
END $$;
SELECT format('CREATE ROLE tripi_test_app LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tripi_test_app') \gexec
ALTER ROLE tripi_test_app PASSWORD :'app_password';
SELECT format('GRANT CONNECT ON DATABASE %I TO tripi_test_app', current_database()) \gexec
GRANT USAGE ON SCHEMA public TO tripi_test_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tripi_test_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO tripi_test_app;
