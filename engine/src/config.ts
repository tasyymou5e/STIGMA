import { z } from 'zod'
import fs from 'fs'

// Helper: read a Docker Secret file, return trimmed content, or undefined.
function readSecret(secretPath: string): string | undefined {
  try {
    return fs.readFileSync(secretPath, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

// The image sets NODE_ENV=production; the dev compose file overrides it.
const isProduction = process.env.NODE_ENV === 'production'

// DB password, in order: DB_PASSWORD, the file named by DB_PASSWORD_FILE, the
// Docker secret /run/secrets/mysql_pw, then (outside production only) the
// dev-stack default. Production refuses to start without a real password.
function resolveDbPassword(): string {
  if (process.env.DB_PASSWORD) return process.env.DB_PASSWORD
  const file = process.env.DB_PASSWORD_FILE
  if (file) {
    const v = readSecret(file)
    if (!v) throw new Error(`DB_PASSWORD_FILE is set but ${file} is missing or empty`)
    return v
  }
  const secret = readSecret('/run/secrets/mysql_pw')
  if (secret) return secret
  if (isProduction) {
    throw new Error('No database password: set DB_PASSWORD, DB_PASSWORD_FILE or the mysql_pw secret')
  }
  return 'stigmanpw'
}

// Environment-driven config (12-factor). Defaults target the local dev stack.
// Sensitive values fall back to /run/secrets/<name> when the env var is absent,
// which is the Docker Secrets mount path inside the container.
const Env = z.object({
  PORT: z.coerce.number().default(54100),
  HOST: z.string().default('0.0.0.0'),

  DB_HOST: z.string().default('127.0.0.1'),
  DB_PORT: z.coerce.number().default(3306),
  DB_USER: z.string().default('stigman'),
  DB_NAME: z.string().default('stigman_engine'),
  DB_POOL_SIZE: z.coerce.number().default(10),

  // OIDC / Keycloak token validation
  OIDC_ISSUER: z.string().default('https://localhost/kc/realms/stigman'),
  OIDC_JWKS_URI: z.string().optional(), // defaults to <issuer>/protocol/openid-connect/certs
  OIDC_AUDIENCE: z.string().optional(),
  // Mirrors STIG Manager: accept the demo Keycloak's publicly-known signing key (DEV ONLY).
  ALLOW_INSECURE_TOKENS: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  // Origins allowed to call the API from another site, comma-separated.
  // Empty (the default) sends no CORS headers: the web UI is served from the
  // same origin through nginx and doesn't need them. '*' is refused in production.
  CORS_ORIGIN: z.string().default(''),

  // Optional bearer token for GET /metrics. When set, Prometheus must send
  // "Authorization: Bearer <token>". When unset, /metrics stays open on the
  // engine port only; the public nginx proxy blocks /stigman/metrics.
  METRICS_TOKEN: z.string().min(16).optional(),

  // Evaluate-STIG WinRM agent launcher (POST /api/eval-stig/agent/start).
  // Comma-separated allow-list of hosts the engine may open WinRM sessions to.
  EVAL_AGENT_HOSTS: z.string().default('host.docker.internal'),
  // Path of the agent script on the Windows host. Not settable per request.
  EVAL_AGENT_SCRIPT: z
    .string()
    .regex(/^[A-Za-z]:\\[A-Za-z0-9 ._\\-]+\.ps1$/, 'EVAL_AGENT_SCRIPT must be a plain Windows path to a .ps1 file')
    .default('C:\\Temp\\Evaulate.STIG\\eval-stig-agent.ps1'),

  CLASSIFICATION: z.enum(['UNCLASSIFIED', 'CUI', 'SECRET', 'TOP SECRET']).default('CUI'),

  // ---- Library updates (STIG compilation + NVD CVE feeds) ----
  // Off by default so air-gapped installs never reach out; uploads always work.
  LIBRARY_ONLINE_UPDATES: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  // When online updates are on: cron for the scheduled check (engine local time).
  LIBRARY_UPDATE_CRON: z.string().default('30 2 * * *'),
  // NVD JSON 2.0 feed directory (nvdcve-2.0-<year|modified>.json.gz + .meta).
  NVD_FEED_BASE: z.string().url().default('https://nvd.nist.gov/feeds/json/cve/2.0'),
  // Page that links the quarterly U_SRG-STIG_Library_*.zip.
  STIG_COMPILATION_URL: z.string().url().default('https://www.cyber.mil/stigs/compilations'),
  // Scratch space for downloads and uploads (deleted after each run).
  LIBRARY_WORK_DIR: z.string().optional(),
  // Upload size limit for library files, in MB. The quarterly compilation is several hundred MB.
  LIBRARY_UPLOAD_MAX_MB: z.coerce.number().int().positive().default(4096)
})

const parsed = Env.parse(process.env)

if (isProduction && parsed.ALLOW_INSECURE_TOKENS) {
  throw new Error('ALLOW_INSECURE_TOKENS skips token signature checks and is refused when NODE_ENV=production')
}

const corsOrigins = parsed.CORS_ORIGIN.split(',')
  .map((s) => s.trim())
  .filter(Boolean)
if (isProduction && corsOrigins.includes('*')) {
  throw new Error("CORS_ORIGIN='*' is refused when NODE_ENV=production; list the allowed origins instead")
}

export const config = {
  ...parsed,
  DB_PASSWORD: resolveDbPassword(),
  /** Value for @fastify/cors `origin`: false = no CORS headers. */
  corsOrigin: corsOrigins.length === 0 ? false : corsOrigins.includes('*') ? '*' : corsOrigins,
  isProduction
}

export const jwksUri = config.OIDC_JWKS_URI ?? `${config.OIDC_ISSUER.replace(/\/$/, '')}/protocol/openid-connect/certs`
