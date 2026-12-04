// Library update routes (admin) and the CVE library (any signed-in user).
//
//   GET  /library/updates                    runs, feed state, settings      (admin)
//   GET  /library/updates/:runId             one run                          (admin)
//   POST /library/updates/stig-compilation   upload a STIG compilation zip   (admin)
//   POST /library/updates/nvd                upload NVD feed files           (admin)
//   POST /library/updates/check              fetch updates online now        (admin)
//   POST /library/updates/relink             rescan rules for CVE IDs        (admin)
//   GET  /cves                               search the CVE library
//   GET  /cves/:cveId                        one CVE + STIG rules citing it
//   GET  /stigs/rule/:ruleId/cves            CVEs cited by a rule
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { MultipartFile } from '@fastify/multipart'
import { z } from 'zod'
import { requireAdmin } from '../auth/rbac.js'
import { config } from '../config.js'
import {
  getFeedState,
  getRun,
  libraryConfigView,
  listRuns,
  nvdFeedName,
  removeQuietly,
  saveToWorkFile,
  startNvdImport,
  startOnlineCheck,
  startRelink,
  startStigCompilationImport,
  type NvdFile
} from '../library/updates.js'
import { cveLibraryStats, getCve, listCves, listCvesForRule } from '../repositories/cves.js'
import { isCveId } from '../library/cveIds.js'

const RunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) })

const CheckBody = z.object({ source: z.enum(['stig', 'nvd', 'all']).default('all') }).default({ source: 'all' })

const CveQuery = z.object({
  q: z.string().max(200).optional(),
  severity: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'NONE']))
    .optional(),
  kev: z
    .enum(['true', 'false', '1', '0'])
    .transform((v) => v === 'true' || v === '1')
    .optional(),
  cited: z
    .enum(['true', 'false', '1', '0'])
    .transform((v) => v === 'true' || v === '1')
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0)
})

function who(req: FastifyRequest): string | null {
  return req.user?.username ?? null
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 })
}

const uploadLimit = () => ({ fileSize: config.LIBRARY_UPLOAD_MAX_MB * 1048576, files: 1 })

/** Multipart file streams are cut at fileSize without an error: check it. */
function assertNotTruncated(part: MultipartFile): void {
  if (part.file.truncated) {
    throw Object.assign(new Error(`File exceeds the ${config.LIBRARY_UPLOAD_MAX_MB} MB upload limit`), {
      statusCode: 413
    })
  }
}

export async function registerLibraryRoutes(app: FastifyInstance): Promise<void> {
  const admin = { preHandler: [app.authenticate, requireAdmin] }

  // ---- Updates -------------------------------------------------------------

  app.get('/library/updates', admin, async (req) => {
    const { limit } = RunsQuery.parse(req.query)
    const [runs, feeds, stats] = await Promise.all([listRuns(limit), getFeedState(), cveLibraryStats()])
    return { config: libraryConfigView(), feeds, stats, runs }
  })

  app.get('/library/updates/:runId', admin, async (req, reply) => {
    const runId = Number((req.params as { runId: string }).runId)
    if (!Number.isSafeInteger(runId) || runId < 1) throw badRequest('runId must be a positive integer')
    const run = await getRun(runId)
    return run ?? reply.code(404).send({ error: 'Run not found' })
  })

  // Upload a DISA SRG-STIG library compilation zip (or any zip of STIG packages).
  app.post('/library/updates/stig-compilation', admin, async (req, reply) => {
    if (!req.isMultipart()) throw badRequest('Expected multipart/form-data with a .zip file')
    const part = await req.file({ limits: uploadLimit() })
    if (!part) throw badRequest('No file uploaded')
    if (!/\.zip$/i.test(part.filename)) {
      part.file.resume()
      throw badRequest('The STIG compilation must be a .zip file')
    }
    const zipPath = await saveToWorkFile(part.file, '.zip')
    try {
      assertNotTruncated(part)
    } catch (e) {
      await removeQuietly(zipPath)
      throw e
    }
    // An uploaded compilation also counts as the current online version, so a
    // later online check does not download the same file again.
    const label = /^U_SRG-STIG_Library/i.test(part.filename) ? part.filename : undefined
    const runId = await startStigCompilationImport(zipPath, 'upload', who(req), label)
    return reply.code(202).send({ runId })
  })

  // Upload one or more NVD JSON 2.0 feed files (.json.gz or .json).
  app.post('/library/updates/nvd', admin, async (req, reply) => {
    if (!req.isMultipart()) throw badRequest('Expected multipart/form-data with NVD feed files')
    const files: NvdFile[] = []
    try {
      for await (const part of req.files({ limits: { ...uploadLimit(), files: 64 } })) {
        if (!/\.json(\.gz)?$/i.test(part.filename)) {
          part.file.resume()
          throw badRequest(`${part.filename}: NVD feeds must be .json.gz or .json files`)
        }
        const p = await saveToWorkFile(part.file, /\.gz$/i.test(part.filename) ? '.json.gz' : '.json')
        files.push({ path: p, name: part.filename })
        assertNotTruncated(part)
      }
    } catch (e) {
      for (const f of files) await removeQuietly(f.path)
      throw e
    }
    if (files.length === 0) throw badRequest('No files uploaded')
    // Load yearly feeds first, then 'recent'/'modified', so newer data lands last.
    files.sort((a, b) => (nvdFeedName(a.name) ?? '0').localeCompare(nvdFeedName(b.name) ?? '0'))
    const runId = await startNvdImport(files, 'upload', who(req))
    return reply.code(202).send({ runId, files: files.map((f) => f.name) })
  })

  app.post('/library/updates/check', admin, async (req, reply) => {
    if (!config.LIBRARY_ONLINE_UPDATES) {
      return reply.code(409).send({
        error: 'Online updates are turned off (LIBRARY_ONLINE_UPDATES). Upload the files instead.'
      })
    }
    const { source } = CheckBody.parse(req.body ?? undefined)
    const result = await startOnlineCheck('manual', who(req), source === 'all' ? undefined : source)
    return reply.code(202).send(result)
  })

  app.post('/library/updates/relink', admin, async (req, reply) => {
    const runId = await startRelink('manual', who(req))
    return reply.code(202).send({ runId })
  })

  // ---- CVE library ---------------------------------------------------------

  app.get('/cves', { preHandler: [app.authenticate] }, async (req) => {
    return listCves(CveQuery.parse(req.query))
  })

  app.get('/cves/:cveId', { preHandler: [app.authenticate] }, async (req, reply) => {
    const cveId = (req.params as { cveId: string }).cveId.toUpperCase()
    if (!isCveId(cveId)) throw badRequest('Not a CVE ID (expected CVE-YYYY-NNNN)')
    const cve = await getCve(cveId)
    return cve ?? reply.code(404).send({ error: 'CVE not found' })
  })

  app.get('/stigs/rule/:ruleId/cves', { preHandler: [app.authenticate] }, async (req) => {
    const { ruleId } = req.params as { ruleId: string }
    return listCvesForRule(ruleId)
  })
}
