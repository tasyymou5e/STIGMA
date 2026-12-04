// Plain fetch helpers for endpoints not in the generated OpenAPI types
// (library updates, CVE library) and for multipart uploads.
import { config } from '../config'
import { getAccessToken } from '../auth/oidc'

async function authHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const token = await getAccessToken()
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra
}

async function handle<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw new Error(String(data.error ?? `HTTP ${res.status}`))
  return data as T
}

export async function apiGet<T>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>
): Promise<T> {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== '') qs.set(k, String(v))
  const url = `${config.apiBase}${path}${qs.size ? `?${qs}` : ''}`
  return handle<T>(await fetch(url, { headers: await authHeaders() }))
}

export async function apiPost<T>(path: string, body: unknown = {}): Promise<T> {
  return handle<T>(
    await fetch(`${config.apiBase}${path}`, {
      method: 'POST',
      headers: await authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    })
  )
}

/** POST multipart/form-data, every file under `field`. */
export async function apiUpload<T>(path: string, files: File[], field = 'file'): Promise<T> {
  const form = new FormData()
  for (const f of files) form.append(field, f, f.name)
  return handle<T>(
    await fetch(`${config.apiBase}${path}`, { method: 'POST', headers: await authHeaders(), body: form })
  )
}
