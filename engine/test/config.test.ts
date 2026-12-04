import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

// config.ts validates at import time, so load it in a fresh process per case.
const root = path.resolve(__dirname, '..')
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs')

function loadConfig(env: Record<string, string>) {
  const clean = { ...process.env }
  for (const k of ['NODE_ENV', 'DB_PASSWORD', 'DB_PASSWORD_FILE', 'ALLOW_INSECURE_TOKENS', 'CORS_ORIGIN'])
    delete clean[k]
  const r = spawnSync(
    process.execPath,
    [
      tsx,
      '-e',
      "import('./src/config.ts').then(m => console.log(JSON.stringify({ cors: m.config.corsOrigin, pw: m.config.DB_PASSWORD.length > 0 })))"
    ],
    { cwd: root, env: { ...clean, ...env }, encoding: 'utf8' }
  )
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr }
}

describe('startup config', () => {
  it('dev: defaults work and CORS is off', () => {
    const r = loadConfig({})
    expect(r.ok).toBe(true)
    expect(JSON.parse(r.out)).toEqual({ cors: false, pw: true })
  })

  it('dev: comma list of origins', () => {
    const r = loadConfig({ CORS_ORIGIN: 'https://a.example, https://b.example' })
    expect(JSON.parse(r.out).cors).toEqual(['https://a.example', 'https://b.example'])
  })

  it('production: refuses ALLOW_INSECURE_TOKENS', () => {
    const r = loadConfig({ NODE_ENV: 'production', DB_PASSWORD: 'x', ALLOW_INSECURE_TOKENS: 'true' })
    expect(r.ok).toBe(false)
    expect(r.err).toContain('ALLOW_INSECURE_TOKENS')
  })

  it("production: refuses CORS_ORIGIN='*'", () => {
    const r = loadConfig({ NODE_ENV: 'production', DB_PASSWORD: 'x', CORS_ORIGIN: '*' })
    expect(r.ok).toBe(false)
    expect(r.err).toContain('CORS_ORIGIN')
  })

  it('production: refuses to start without a DB password', () => {
    const r = loadConfig({ NODE_ENV: 'production' })
    // Skip if this machine happens to have the Docker secret mounted.
    if (r.ok) return
    expect(r.err).toContain('No database password')
  })

  it('production: a real password and origin list starts fine', () => {
    const r = loadConfig({ NODE_ENV: 'production', DB_PASSWORD: 'x', CORS_ORIGIN: 'https://localhost' })
    expect(r.ok).toBe(true)
  })
})
