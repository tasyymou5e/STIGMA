#!/bin/sh
# Runs once, when the engine-db volume is first initialised.
# Creates the read-only "exporter" account used by mysqld-exporter.
# For an existing volume, run the same statements by hand as root.
set -eu
EXPORTER_PW="$(cat /run/secrets/mysql_exporter_pw)"
mysql --protocol=socket -uroot -p"$(cat /run/secrets/mysql_root_pw)" <<SQL
CREATE USER IF NOT EXISTS 'exporter'@'%' IDENTIFIED BY '${EXPORTER_PW}' WITH MAX_USER_CONNECTIONS 3;
GRANT PROCESS, REPLICATION CLIENT ON *.* TO 'exporter'@'%';
GRANT SELECT ON performance_schema.* TO 'exporter'@'%';
SQL
