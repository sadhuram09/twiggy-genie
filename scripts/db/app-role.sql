-- Least-privilege runtime role for Twiggy Genie (M7B release hardening).
--
-- The running server only reads and writes rows in schema public; migrations and the catalogue
-- seed run at build time with the owner role (MIGRATION_DATABASE_URL). Run this ONCE as the
-- owner role. On Neon, create the role with SQL like this, not in the Console: Console-created
-- roles join neon_superuser, which would defeat the purpose.
--
--   psql "$OWNER_URL" -v ON_ERROR_STOP=1 -v app_password="$APP_PASSWORD" -f scripts/db/app-role.sql
--
-- APP_PASSWORD: a long random value (Neon requires >= 60 bits of entropy), never committed.
-- Re-running is safe: the role is created only if missing, and grants are idempotent.

SELECT format('CREATE ROLE twiggy_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'twiggy_app')
\gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO twiggy_app', current_database())
\gexec
GRANT USAGE ON SCHEMA public TO twiggy_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO twiggy_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO twiggy_app;
-- Tables and sequences that later migrations create (as this owner) get the same grants.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO twiggy_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO twiggy_app;
