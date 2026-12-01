#!/bin/bash
# Creates the database account used by backups, or updates its password. Safe to
# run again. It can copy and read the database, but not change it.
set -euo pipefail

psql -X -q -v ON_ERROR_STOP=1 << 'SQL'
\set password `printf '%s' "$BACKUP_DB_PASSWORD"`
SELECT 'CREATE ROLE readest_backup'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'readest_backup') \gexec
ALTER ROLE readest_backup WITH LOGIN REPLICATION BYPASSRLS NOSUPERUSER PASSWORD :'password';
GRANT pg_read_all_data TO readest_backup;
SQL
echo 'backup-setup: done'
