// Review attachment endpoints.
// Stores file content as MEDIUMBLOB in the review_attachment table.
// Requires @fastify/multipart registered on the app instance (done in server.ts).
//
//   GET    /reviews/:reviewId/attachments         → list attachment metadata
//   POST   /reviews/:reviewId/attachments         → upload file (multipart/form-data)
//   GET    /reviews/:reviewId/attachments/:id     → stream file with correct headers
//   DELETE /reviews/:reviewId/attachments/:id     → delete attachment row

import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { requireScope } from '../auth/plugin.js'
import { requireReviewRole } from '../auth/rbac.js'

const SCOPE_COLLECTION = 'stig-manager:collection'

/** Maximum upload size: 10 MB */
const MAX_BYTES = 10 * 1024 * 1024

/** A positive integer route parameter; anything else is a 400 (via the error handler). */
export function numParam(params: unknown, key: string): number {
  const raw = (params as Record<string, string> | undefined)?.[key]
  const n = Number(raw)
  if (!/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(n) || n <= 0) {
    throw Object.assign(new Error(`Invalid ${key}: expected a positive integer`), { statusCode: 400 })
  }
  return n
}

// Types we serve under their own name. Anything else (HTML, SVG, XML, scripts,
// unknown or malformed values) goes out as application/octet-stream, so a
// browser never renders an uploaded file as a page on our origin.
const SAFE_MIME = new Set([
  'application/pdf',
  'application/zip',
  'application/json',
  'text/plain',
  'text/csv',
  'image/png',
  'image/jpeg',
  'image/gif',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/msword'
])

export function safeMimetype(raw: string | null | undefined): string {
  const base = String(raw ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase()
  return SAFE_MIME.has(base) ? base : 'application/octet-stream'
}

/** Content-Disposition with an ASCII fallback and an RFC 5987 UTF-8 name. */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  // encodeURIComponent leaves ' ( ) * alone, which RFC 5987 does not allow.
  const utf8 = encodeURIComponent(filename).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

export async function registerAttachmentRoutes(app: FastifyInstance): Promise<void> {
  const guard = [app.authenticate, requireScope(SCOPE_COLLECTION)]

  // --------------------------------------------------------------------------
  // GET /reviews/:reviewId/attachments
  // Returns metadata only (no file content).
  // --------------------------------------------------------------------------
  app.get('/reviews/:reviewId/attachments', { preHandler: [...guard, requireReviewRole(1)] }, async (req, _reply) => {
    const reviewId = numParam(req.params, 'reviewId')
    const [rows] = await pool.execute(
      `SELECT attachmentId, reviewId, filename, mimetype, size, uploadedBy, uploadedAt
           FROM review_attachment
          WHERE reviewId = ?
          ORDER BY uploadedAt DESC`,
      [reviewId]
    )
    return rows
  })

  // --------------------------------------------------------------------------
  // POST /reviews/:reviewId/attachments
  // Accepts a single file field named "file" via multipart/form-data.
  // --------------------------------------------------------------------------
  app.post('/reviews/:reviewId/attachments', { preHandler: [...guard, requireReviewRole(1)] }, async (req, reply) => {
    const reviewId = numParam(req.params, 'reviewId')

    // Verify the review exists.
    const [reviewRows] = await pool.execute<import('../db/pool.js').Row[]>(
      'SELECT reviewId FROM review WHERE reviewId = ?',
      [reviewId]
    )
    if ((reviewRows as unknown[]).length === 0) {
      return reply.code(404).send({ error: 'Review not found' })
    }

    // Read the multipart file.
    const data = await req.file({ limits: { fileSize: MAX_BYTES } })
    if (!data) {
      return reply.code(400).send({ error: 'No file uploaded — expected a multipart field named "file"' })
    }

    // Collect the stream into a Buffer.
    const chunks: Buffer[] = []
    for await (const chunk of data.file) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const content = Buffer.concat(chunks)

    if (content.length === 0) {
      return reply.code(400).send({ error: 'Uploaded file is empty' })
    }
    if (content.length > MAX_BYTES) {
      return reply.code(413).send({ error: 'File exceeds 10 MB limit' })
    }

    const filename = data.filename || 'upload'
    // The client-supplied type is untrusted: store only a known-safe value.
    const mimetype = safeMimetype(data.mimetype)
    const uploadedBy = req.user?.username ?? null

    const [result] = await pool.execute<import('mysql2').ResultSetHeader>(
      `INSERT INTO review_attachment (reviewId, filename, mimetype, size, content, uploadedBy)
         VALUES (?, ?, ?, ?, ?, ?)`,
      [reviewId, filename, mimetype, content.length, content, uploadedBy]
    )

    const attachmentId = (result as import('mysql2').ResultSetHeader).insertId
    return reply.code(201).send({
      attachmentId,
      reviewId,
      filename,
      mimetype,
      size: content.length,
      uploadedBy,
      uploadedAt: new Date().toISOString()
    })
  })

  // --------------------------------------------------------------------------
  // GET /reviews/:reviewId/attachments/:id
  // Streams the file content with correct Content-Type and Content-Disposition.
  // --------------------------------------------------------------------------
  app.get(
    '/reviews/:reviewId/attachments/:id',
    { preHandler: [...guard, requireReviewRole(1)] },
    async (req, reply) => {
      const reviewId = numParam(req.params, 'reviewId')
      const attachmentId = numParam(req.params, 'id')

      const [rows] = await pool.execute<import('../db/pool.js').Row[]>(
        `SELECT filename, mimetype, size, content
           FROM review_attachment
          WHERE attachmentId = ? AND reviewId = ?`,
        [attachmentId, reviewId]
      )

      const row = (rows as unknown[])[0] as
        | {
            filename: string
            mimetype: string
            size: number
            content: Buffer
          }
        | undefined

      if (!row) {
        return reply.code(404).send({ error: 'Attachment not found' })
      }

      reply
        // Re-check on the way out too: rows stored before this check may hold any type.
        .header('Content-Type', safeMimetype(row.mimetype))
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('Content-Disposition', attachmentDisposition(row.filename))
        .header('Content-Length', String(row.size))
      return reply.send(row.content)
    }
  )

  // --------------------------------------------------------------------------
  // DELETE /reviews/:reviewId/attachments/:id
  // --------------------------------------------------------------------------
  app.delete(
    '/reviews/:reviewId/attachments/:id',
    { preHandler: [...guard, requireReviewRole(1)] },
    async (req, reply) => {
      const reviewId = numParam(req.params, 'reviewId')
      const attachmentId = numParam(req.params, 'id')

      const [result] = await pool.execute<import('mysql2').ResultSetHeader>(
        'DELETE FROM review_attachment WHERE attachmentId = ? AND reviewId = ?',
        [attachmentId, reviewId]
      )

      const affected = (result as import('mysql2').ResultSetHeader).affectedRows
      if (affected === 0) {
        return reply.code(404).send({ error: 'Attachment not found' })
      }
      return reply.code(204).send()
    }
  )
}
