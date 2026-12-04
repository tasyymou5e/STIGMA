// URLs for Server-Sent Event streams.
//
// EventSource cannot send an Authorization header, and a bearer token in the
// URL ends up in proxy and access logs. Instead we ask the engine for a
// one-time ticket (valid ~30 s, one connection, this path only) and put that
// in the URL. Because the ticket is single-use, the browser's own automatic
// EventSource reconnect will fail: on error, close the EventSource and call
// streamUrl() again for a fresh ticket.
import { config } from '../config'
import { getAccessToken } from './oidc'

/**
 * @param path   engine path below the API base, e.g. '/op/logs/stream'
 * @param params extra query parameters (filters)
 */
export async function streamUrl(path: string, params: Record<string, string> = {}): Promise<string> {
  const token = await getAccessToken()
  const res = await fetch(`${config.apiBase}/auth/stream-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ path })
  })
  if (!res.ok) throw new Error(`Stream ticket request failed: HTTP ${res.status}`)
  const { ticket } = (await res.json()) as { ticket: string }
  const qs = new URLSearchParams({ ...params, ticket })
  return `${config.apiBase}${path}?${qs}`
}
