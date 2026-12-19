-- Database-wide defaults, so a runaway query or a forgotten open transaction can't hold a
-- connection (and its locks) for minutes. Set on the database rather than as a connection
-- parameter because Neon's pooled endpoint (PgBouncer, transaction mode) does not pass
-- startup parameters through. Applies to new sessions.
-- Long maintenance work opts out per session: the cutover copy and pg_dump/pg_restore set
-- statement_timeout = 0 themselves.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET statement_timeout = %L', current_database(), '30s');
  EXECUTE format('ALTER DATABASE %I SET idle_in_transaction_session_timeout = %L', current_database(), '60s');
  EXECUTE format('ALTER DATABASE %I SET lock_timeout = %L', current_database(), '10s');
END
$$;
