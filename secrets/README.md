# secrets/

Docker secret files for `docker-compose.prod.yml`. Each file holds one value, with no trailing newline.

| File | Used by |
|---|---|
| `mysql_pw.txt` | engine DB user `stigman` |
| `mysql_root_pw.txt` | MySQL root (health check, first-run init only) |
| `mysql_exporter_pw.txt` | read-only `exporter` account for mysqld-exporter |
| `kc_admin_pw.txt` | Keycloak bootstrap admin |
| `kc_db_pw.txt` | Keycloak's Postgres |
| `grafana_admin_pw.txt` | Grafana `admin` login |

Everything in this folder except this README is ignored by `.gitignore`. Do not copy these files
into images, tickets or chat. Restrict the folder to the account that runs Docker.
