// One-time tickets for Server-Sent Events.
//
// EventSource cannot send an Authorization header. Instead of putting the
// bearer token in the URL (where proxies and access logs record it), the
// browser first calls POST /api/auth/stream-ticket with its token and gets a
// random ticket that:
//   - works for one request only,
//   - expires after TICKET_TTL_MS,
//   - is bound to the one stream path it was issued for.
// The SSE request then carries ?ticket=...; an onRequest hook swaps a valid
// ticket for the original bearer token, so the normal authenticate preHandler
// and RBAC checks run unchanged.
import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

const TICKET_TTL_MS = 30_000
const MAX_TICKETS = 10_000

// Engine-relative stream paths a ticket may be issued for.
const STREAM_PATHS = [/^\/op\/logs\/stream$/, /^\/op\/state\/sse$/, /^\/eval-stig\/jobs\/[1-9][0-9]{0,15}\/stream$/]

interface Ticket {
  token: string
  path: string
  expires: number
}

const tickets = new Map<string, Ticket>()

function sweep(now: number): void {
  for (const [k, t] of tickets) if (t.expires <= now) tickets.delete(k)
}

const TicketBody = z.object({
  path: z
    .string()
    .max(200)
    .refine((p) => STREAM_PATHS.some((re) => re.test(p)), 'not a stream path')
})

/** Pathname of the request without the /api prefix (and without any query string). */
function streamPathOf(req: FastifyRequest): string {
  const pathname = req.url.split('?')[0]
  return pathname.replace(/^\/api(?=\/)/, '')
}

export async function registerStreamTickets(app: FastifyInstance): Promise<void> {
  // Swap ?ticket= for the bearer token it stands for. Runs before preHandlers.
  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const ticketId = (req.query as Record<string, unknown> | undefined)?.ticket
    if (typeof ticketId !== 'string') return
    const t = tickets.get(ticketId)
    tickets.delete(ticketId) // single use, valid or not
    if (!t || t.expires <= Date.now() || t.path !== streamPathOf(req)) {
      return reply.code(401).send({ error: 'Invalid or expired stream ticket' })
    }
    req.headers.authorization = `Bearer ${t.token}`
  })

  app.post(
    '/api/auth/stream-ticket',
    { preHandler: [app.authenticate] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = TicketBody.safeParse(req.body)
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid stream path' })
      const now = Date.now()
      if (tickets.size >= MAX_TICKETS) sweep(now)
      if (tickets.size >= MAX_TICKETS) return reply.code(503).send({ error: 'Too many pending stream tickets' })
      const ticket = randomBytes(32).toString('base64url')
      tickets.set(ticket, {
        // authenticate has already verified this header.
        token: req.headers.authorization!.slice('Bearer '.length),
        path: parsed.data.path,
        expires: now + TICKET_TTL_MS
      })
      return { ticket, expiresIn: TICKET_TTL_MS / 1000 }
    }
  )
}
