import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { registerStreamTickets } from '../src/auth/streamTicket.js'

describe('stream tickets', () => {
  it('swaps a ticket for the bearer token once, on its own path only', async () => {
    const app = Fastify()
    app.decorate('authenticate', async (req: any, reply: any) => {
      if (req.headers.authorization !== 'Bearer good') return reply.code(401).send({ error: 'no' })
    })
    await registerStreamTickets(app as any)
    app.register(
      async (i) => {
        i.get('/op/logs/stream', { preHandler: [(app as any).authenticate] }, async () => ({ ok: true }))
        i.get('/op/state/sse', { preHandler: [(app as any).authenticate] }, async () => ({ ok: true }))
      },
      { prefix: '/api' }
    )
    const get = async (body: unknown, auth = 'Bearer good') =>
      await app.inject({
        method: 'POST',
        url: '/api/auth/stream-ticket',
        headers: { authorization: auth },
        payload: body as any
      })
    expect((await get({ path: '/op/logs/stream' }, 'Bearer bad')).statusCode).toBe(401)
    expect((await get({ path: '/collections' })).statusCode).toBe(400)
    const t = (await get({ path: '/op/logs/stream' })).json().ticket
    expect((await app.inject({ url: `/api/op/state/sse?ticket=${t}` })).statusCode).toBe(401) // wrong path burns it
    const t2 = (await get({ path: '/op/logs/stream' })).json().ticket
    expect((await app.inject({ url: `/api/op/logs/stream?level=info&ticket=${t2}` })).statusCode).toBe(200)
    expect((await app.inject({ url: `/api/op/logs/stream?ticket=${t2}` })).statusCode).toBe(401) // single use
    expect((await app.inject({ url: `/api/op/logs/stream?token=good` })).statusCode).toBe(401)
  })
})
