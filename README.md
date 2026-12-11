# STIGMA

STIG scanner and remediator. STIGMA tracks STIG compliance across your assets:
import checklists and scan results, review findings, track remediation, and keep the
STIG and CVE libraries up to date.

- **engine/**: API and processing engine (Node.js 20, TypeScript, Fastify, MySQL 8).
  Imports CKL, CKLB and XCCDF results, computes metrics and findings, tracks
  remediation, and loads the DISA STIG library and the NVD CVE feeds.
- **webui/**: web interface (Vue 3, PrimeVue, Vite), served by nginx with TLS.
  Signs in with Keycloak (OIDC with PKCE).
- **Keycloak**: user accounts and roles (`admin`, `create_collection`).
- **Monitoring**: Prometheus, Grafana and a MySQL exporter.
- **Remediate.STIG.V.3/**: PowerShell scripts that apply STIG fixes from checklists
  (GPO, registry and default user hive) and report compliance.
- **scripts/**: the `stigma.ps1` control script, first-run setup, and the
  Evaluate-STIG agent that runs scans on a Windows host and returns results to the engine.

```
Browser ──HTTPS──► nginx (webui) ──► /stigman/api ──► engine ──► MySQL
                         │                              ▲
                         └──► /kc ──► Keycloak          │  CKL / CKLB / XCCDF imports,
                         └──► /grafana ──► Grafana      │  Evaluate-STIG agent results
```

## Quick start (Docker)

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/),
[Git](https://git-scm.com/) and PowerShell (Windows PowerShell 5.1 or PowerShell 7).
Ports 80 and 443 must be free.

```powershell
git clone https://github.com/tasyymou5e/STIGMA.git
cd STIGMA
.\scripts\init-secrets.ps1
.\scripts\stigma.ps1 start
```

`init-secrets.ps1` prepares everything that is not in the repository:

| Creates | What it is |
|---|---|
| `.env.prod` | Random passwords for every service (kept if it already exists) |
| `secrets/*.txt` | The same passwords as Docker secrets (plus the Grafana sign-on client secret) |
| `prod/keycloak/stigman-realm.json` | The Keycloak realm, from `stigman-realm.json.example` |
| `prod/certs/localhost.crt` / `.key` | A self-signed TLS certificate for `localhost` |

The first start builds the images and takes a few minutes. Then open
**https://localhost** (accept the self-signed certificate warning) and sign in:

- User: `admin`
- Password: the `APP_USER_PW` value in `.env.prod`

Without the script, the same stack starts with:

```powershell
docker compose --env-file .env.prod -f docker-compose.prod.yml up --build -d
```

### Everyday commands

```powershell
.\scripts\stigma.ps1 status     # container health
.\scripts\stigma.ps1 logs       # follow logs
.\scripts\stigma.ps1 stop
.\scripts\stigma.ps1 rebuild    # rebuild images after pulling new code
.\scripts\stigma.ps1 backup     # dump the database
.\scripts\stigma.ps1 restore
```

### Addresses

| URL | Service |
|---|---|
| https://localhost | Web UI |
| https://localhost/kc/admin | Keycloak admin (user `admin`, password `KC_ADMIN_PW`) |
| https://localhost/grafana/ | Grafana (signs in with your STIGMA account; local `admin` / `GRAFANA_ADMIN_PW` at `/grafana/login?disableAutoLogin=true`) |
| http://127.0.0.1:9090 | Prometheus (this machine only) |

## Using STIGMA

1. **Load the STIG library.** In the web UI open **Library Updates** (admin) and upload
   the quarterly DISA SRG-STIG library compilation zip from
   [cyber.mil](https://www.cyber.mil/stigs/compilations), or import single STIG packages
   from the sidebar.
2. **Load CVE data (optional).** On the same page, upload NVD JSON 2.0 feed files
   (`nvdcve-2.0-*.json.gz` from [nvd.nist.gov](https://nvd.nist.gov/vuln/data-feeds)).
   STIG rules that cite CVEs then show CVE chips, and **CVE Library** lets you search
   CVEs by ID, CWE, severity and CISA KEV status.
3. **Create a collection** and add assets.
4. **Import results**: CKL, CKLB or XCCDF files from SCAP scans, STIG Viewer or
   Evaluate-STIG.
5. **Review** findings, record status and comments, and follow remediation in the
   Findings and Checklist views.

### Grafana sign-on

Grafana signs in through the same Keycloak realm as the web UI, so the monitoring
panels on the Meta Dashboard show without a second login. Web UI admins get the
Grafana Admin role; other users get Viewer. Grafana logins look like `admin@keycloak`.
Signing out of the web UI does not end the Grafana session (sign out in Grafana too).

Installs whose Keycloak was set up before this was added need the `grafana` client
created once (the realm file is only imported on first start):

```powershell
git pull
.\scripts\init-secrets.ps1          # adds GRAFANA_OAUTH_SECRET
docker compose --env-file .env.prod -f docker-compose.prod.yml up --build -d
.\scripts\enable-grafana-sso.ps1    # creates the client in the running Keycloak
```

### Online library updates

The engine can download STIG compilation and NVD updates itself on a schedule. This is
off by default (for disconnected networks). To turn it on, add these to the `engine`
service's `environment` in `docker-compose.prod.yml`:

```yaml
LIBRARY_ONLINE_UPDATES: "true"
LIBRARY_UPDATE_CRON: "30 2 * * *"   # default: 02:30 daily
```

`LIBRARY_UPLOAD_MAX_MB` (default 4096) limits upload size.

### Third-party tools (not included)

These tools are not in this repository because their licenses do not allow
redistribution. Download them yourself:

- **Evaluate-STIG**: put it in `Evaulate.STIG/` (the folder name is spelled that way on
  purpose). Then run `scripts/setup-eval-stig-agent.ps1` to install the agent.
- **LGPO.exe** (Microsoft Security Compliance Toolkit): put it in `Remediate.STIG.V.3/`.
  See `Remediate.STIG.V.3/README.md`.

## Development

Development stack, with hot reload:

```powershell
# Engine + MySQL (API on http://localhost:54100)
cd engine
docker compose up -d --build

# Keycloak (http://localhost:8080, user admin / admin) + Vite dev server (http://localhost:5173)
cd ..\webui
docker compose -f docker-compose.demo.yml up -d
```

Tests and checks (Node.js 20):

```powershell
cd engine; npm ci; npm test; npm run build; npm run format:check
cd ..\webui; npm ci; npm run build; npm run format:check
```

Code is formatted with [Prettier](https://prettier.io) (`npm run format`). See
`engine/README.md` and `webui/README.md` for more detail.

## Run it with Claude Code

Paste this prompt into [Claude Code](https://claude.com/claude-code) to clone, build and
run STIGMA locally in Docker:

```text
Clone https://github.com/tasyymou5e/STIGMA.git into a new folder called STIGMA and cd into it
(if the folder already exists, run "git pull" in it instead). Then build and run it locally in Docker:

1. Check that Docker is running ("docker info"). If it is not, stop and tell me to start Docker Desktop.
2. Check that ports 80 and 443 are free. If something is using them, tell me what it is and stop.
3. Run: pwsh -File scripts/init-secrets.ps1   (use "powershell -File" if pwsh is not installed).
   It creates .env.prod, secrets/*.txt, the Keycloak realm and a self-signed certificate.
   Do not print the passwords it generates.
4. Run: docker compose --env-file .env.prod -f docker-compose.prod.yml up --build -d
5. Wait until "docker compose -f docker-compose.prod.yml ps" shows the engine, keycloak and
   webui containers running (only the two databases report "healthy"; the first build takes a
   few minutes). If a container
   exits, show me its logs ("docker compose -f docker-compose.prod.yml logs <service>") and fix the cause.
6. Check that https://localhost answers (curl -k -I https://localhost).
7. Tell me it is running at https://localhost, that the user is "admin", and that the password
   is the APP_USER_PW value in .env.prod.
```

To update an existing copy later:

```text
In my STIGMA folder, run "git pull", then rebuild and restart it with
"docker compose --env-file .env.prod -f docker-compose.prod.yml up --build -d", and check that https://localhost answers.
```

## Security notes

- `.env.prod`, `secrets/`, the realm file and the TLS key are listed in `.gitignore`.
  Never commit them.
- Replace the self-signed certificate with a real one in `prod/certs/` for anything
  beyond local use, and update the `localhost` URLs in `docker-compose.prod.yml`.
- Production mode refuses to start with missing database passwords, insecure tokens
  or a wildcard CORS origin.

## Need help with this in production?

Built and maintained by **Eric Orr** at [WCC Group](https://wccgroup.net), an independent consultancy for VDI (Omnissa Horizon, Citrix, Azure Virtual Desktop), hybrid cloud, infrastructure and Zero Trust security.

Want a second set of eyes on your environment, or help rolling this out? Get in touch at [wccgroup.net](https://wccgroup.net) or follow [WCC Group on LinkedIn](https://www.linkedin.com/company/wcc-group-llc/).

## License

[PolyForm Strict License 1.0.0](https://polyformproject.org/licenses/strict/1.0.0). See [LICENSE](LICENSE).
