\set ON_ERROR_STOP on
DO $$ BEGIN
  IF to_regclass('public.tripi_test_should_rollback') IS NOT NULL THEN
    RAISE EXCEPTION 'failed migration left table behind';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = 99) THEN
    RAISE EXCEPTION 'failed migration recorded version';
  END IF;
END $$;
