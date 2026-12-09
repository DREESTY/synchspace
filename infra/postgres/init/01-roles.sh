#!/bin/sh
# Creates the three SyncSpace roles described in docs/DATABASE.md ("Database roles").
# Runs once, on first initialisation of the Postgres data volume.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v migrator_pw="$SYNCSPACE_MIGRATOR_PASSWORD" \
  -v app_pw="$SYNCSPACE_APP_PASSWORD" \
  -v collab_pw="$SYNCSPACE_COLLAB_PASSWORD" <<'SQL'
CREATE ROLE syncspace_migrator LOGIN PASSWORD :'migrator_pw';
CREATE ROLE syncspace_app      LOGIN PASSWORD :'app_pw';
CREATE ROLE syncspace_collab   LOGIN PASSWORD :'collab_pw';

CREATE DATABASE syncspace OWNER syncspace_migrator;
REVOKE ALL ON DATABASE syncspace FROM PUBLIC;
GRANT CONNECT ON DATABASE syncspace TO syncspace_app, syncspace_collab;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname syncspace <<'SQL'
-- Only the migrator may create objects; app and collab get USAGE only.
ALTER SCHEMA public OWNER TO syncspace_migrator;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO syncspace_app, syncspace_collab;

-- Tables created by the migrator (Flyway) are DML-accessible to the app role.
-- Collab-table grants and audit_logs restrictions are added by the migrations that create them.
ALTER DEFAULT PRIVILEGES FOR ROLE syncspace_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO syncspace_app;
ALTER DEFAULT PRIVILEGES FOR ROLE syncspace_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO syncspace_app;
SQL
