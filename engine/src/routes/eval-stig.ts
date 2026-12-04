// Evaluate-STIG backend routes.
// Manages job lifecycle for the Windows Evaluate-STIG PowerShell agent.
// The agent runs on the Windows host, polls /app/scripts/eval-jobs/ for .json
// job files, executes Invoke-EvaluateSTIG.ps1, writes .log / .done / .running
// sentinel files, and ERIC picks up the results via the background monitor.

import fs from 'fs'
import path from 'path'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { RowDataPacket, ResultSetHeader } from 'mysql2'
import { pool } from '../db/pool.js'
import { requireScope } from '../auth/plugin.js'
import { ingestChecklist } from '../engine/ingest.js'
import { runWinRmCommand } from '../utils/winrm.js'
import { requireAdmin, assertCollectionRole, getAccessibleCollectionIds, type CollectionRole } from '../auth/rbac.js'
import { config } from '../config.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const JOBS_DIR = '/app/scripts/eval-jobs'
const AGENT_LOG = '/app/scripts/eval-stig-agent.log'

// Paths checked from inside the Docker container (Linux paths via volume mounts).
// ./Evaulate.STIG is mounted as /app/eval-stig in docker-compose.prod.yml.
const EVAL_STIG_PATHS = [
  '/app/eval-stig/Auxiliary/Invoke-EvaluateSTIG.ps1',
  '/app/eval-stig/Evaluate-STIG/Evaluate-STIG.ps1'
]

const SCOPE_COLLECTION = 'stig-manager:collection'

// Maximum wall-clock time to stream a job log (4 hours)
const STREAM_MAX_MS = 4 * 60 * 60 * 1_000
// SSE keepalive interval
const SSE_KEEPALIVE_MS = 15_000
// Background monitor poll interval
const MONITOR_POLL_MS = 10_000
// A job the agent has not started within this window is expired and its
// credential is removed from disk.
const PENDING_JOB_TTL_MS = 60 * 60 * 1_000

// ── STIG catalogue ────────────────────────────────────────────────────────────

const STIG_GROUPS: Record<string, string[]> = {
  Windows: ['Win11', 'Win10', 'WinServer2022', 'WinServer2019', 'WinServer2016'],
  Browsers: ['Chrome', 'MSEdge', 'IE11', 'Firefox'],
  Office: ['MSOffice365', 'Excel2016', 'Word2016', 'PowerPoint2016'],
  Security: ['MSDefender', 'WinFirewall'],
  Database: ['SQLServer2019', 'PostgreSQL', 'Oracle12c'],
  Server: ['IIS10_0_Server', 'IIS10_0_Site'],
  Other: ['AdobeAcrobatProDCContinuous', 'AdobeReaderDCClassic', 'CiscoIOSRouter']
}

// ── Zod schemas ───────────────────────────────────────────────────────────────

// Every value below ends up on a PowerShell command line on the Windows host,
// so each is restricted to characters that cannot break out of quoting.
const ALL_STIGS = new Set(Object.values(STIG_GROUPS).flat())

// DNS hostname / NetBIOS name / IPv4 address. No spaces, quotes or shell metacharacters.
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*$/
// Absolute Windows path: drive letter, then letters/digits/space/._- separated by backslashes. No "..".
const WIN_PATH_RE = /^[A-Za-z]:\\(?:[A-Za-z0-9 ._-]+\\?)*$/

const CreateJobBody = z.object({
  collectionId: z.number().int().positive(),
  targetHosts: z.array(z.string().regex(HOST_RE, 'invalid host name')).min(1).max(500),
  selectedStigs: z
    .array(z.string().refine((s) => ALL_STIGS.has(s), 'unknown STIG'))
    .max(100)
    .nullable() // null or omitted: all STIGs
    .optional(),
  outputPath: z
    .string()
    .max(240)
    .regex(WIN_PATH_RE, 'outputPath must be a plain absolute Windows path')
    .refine((p) => !p.split('\\').includes('..'), 'outputPath must not contain ..')
    .optional(),
  vdiMode: z.boolean().optional().default(false),
  vulnTimeout: z.number().int().min(1).max(1440).optional().default(15),
  credential: z
    .object({
      username: z
        .string()
        .min(1)
        .max(256)
        .regex(/^[^\x00-\x1f]*$/),
      password: z.string().min(1).max(256)
    })
    .optional()
})

const agentHosts = (): Set<string> =>
  new Set(
    config.EVAL_AGENT_HOSTS.split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  )

// agentScript is no longer accepted from clients (zod strips it); the path
// comes from EVAL_AGENT_SCRIPT so a caller cannot choose what gets executed.
const StartAgentBody = z.object({
  host: z
    .string()
    .optional()
    .default('host.docker.internal')
    .refine((h) => agentHosts().has(h.toLowerCase()), 'host is not in EVAL_AGENT_HOSTS'),
  port: z.number().int().min(1).max(65535).optional().default(5985),
  useSSL: z.boolean().optional().default(false),
  username: z.string().min(1).max(256),
  password: z.string().min(1).max(256),
  skipCertCheck: z.boolean().optional().default(false)
})

// ── Helpers ───────────────────────────────────────────────────────────────────

function jobFilePath(jobId: number | bigint, ext = '.json'): string {
  return path.join(JOBS_DIR, `${jobId}${ext}`)
}

const JOB_FILE_EXTS = ['.json', '.cancel', '.done', '.failed', '.running', '.imported', '.log']

/**
 * Moves files left in JOBS_DIR by an earlier job with the same id (after the
 * database was reset, ids start again at 1) into JOBS_DIR/stale/. Otherwise an
 * old .cancel or .done would mark the new job cancelled or finished at once.
 */
function archiveStaleJobFiles(jobId: number | bigint, log: { warn: (obj: object, msg: string) => void }): void {
  const leftovers = JOB_FILE_EXTS.map((ext) => jobFilePath(jobId, ext)).concat(path.join(JOBS_DIR, String(jobId)))
  const present = leftovers.filter((p) => fs.existsSync(p))
  if (present.length === 0) return
  const dest = path.join(JOBS_DIR, 'stale', `${jobId}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  fs.mkdirSync(dest, { recursive: true })
  for (const p of present) fs.renameSync(p, path.join(dest, path.basename(p)))
  log.warn({ jobId, files: present.map((p) => path.basename(p)) }, `[eval-stig] moved leftover job files to ${dest}`)
}

/**
 * Loads a job's collectionId and checks the caller's role on that collection.
 * Sends 400/404/403 and returns false when access is denied.
 */
async function checkJobAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  minRole: CollectionRole
): Promise<number | false> {
  const id = Number((req.params as Record<string, string>).id)
  if (!Number.isInteger(id) || id <= 0) {
    reply.code(400).send({ error: 'invalid job id' })
    return false
  }
  const [rows] = await pool.query<RowDataPacket[]>('SELECT collectionId FROM eval_stig_job WHERE jobId = ? LIMIT 1', [
    id
  ])
  if (rows.length === 0) {
    reply.code(404).send({ error: 'job not found' })
    return false
  }
  try {
    await assertCollectionRole(req, Number(rows[0].collectionId), minRole)
  } catch {
    reply.code(403).send({ error: 'Insufficient collection access' })
    return false
  }
  return id
}

/**
 * Removes the credential from a job's JSON file, if one is still there.
 * Returns true when the file held a credential that was removed.
 */
function scrubJobCredential(jobId: number | bigint): boolean {
  const jobFile = jobFilePath(jobId)
  if (!fs.existsSync(jobFile)) return false
  const raw = JSON.parse(fs.readFileSync(jobFile, 'utf-8')) as Record<string, unknown>
  if (!raw.credential) return false
  raw.credential = null
  fs.writeFileSync(jobFile, JSON.stringify(raw, null, 2), { encoding: 'utf-8', mode: 0o600 })
  return true
}

function jobsDirExists(): boolean {
  try {
    return fs.statSync(JOBS_DIR).isDirectory()
  } catch {
    return false
  }
}

function findEvalStigPath(): string | null {
  for (const p of EVAL_STIG_PATHS) {
    try {
      fs.accessSync(p, fs.constants.F_OK)
      return p
    } catch {
      /* next */
    }
  }
  return null
}

function agentRunning(): boolean {
  try {
    const stat = fs.statSync(AGENT_LOG)
    return Date.now() - stat.mtimeMs < 180_000 // written in last 3 minutes
  } catch {
    return false
  }
}

/**
 * Status written in a .done file. Windows PowerShell 5.1 writes UTF-8 with a
 * byte order mark, so strip it. Anything unrecognised counts as failed: a job
 * is only reported completed when the agent says so.
 */
function readDoneStatus(file: string): 'completed' | 'failed' | 'cancelled' {
  const raw = fs
    .readFileSync(file, 'utf-8')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
  return raw === 'completed' || raw === 'cancelled' ? raw : 'failed'
}

/** Detect sentinel files and return the most-advanced status. */
function liveStatus(jobId: number | bigint): string | null {
  try {
    return readDoneStatus(jobFilePath(jobId, '.done'))
  } catch {
    /* no .done yet */
  }
  if (fs.existsSync(jobFilePath(jobId, '.failed'))) return 'failed'
  if (fs.existsSync(jobFilePath(jobId, '.cancel'))) return 'cancelled'
  if (fs.existsSync(jobFilePath(jobId, '.running'))) return 'running'
  return null
}

/**
 * Final status of a job for its live stream, or null while it can still change.
 * A job ends with a .done file (written by the agent, contents = status), a
 * .failed file, or a .cancel file that no agent run will pick up (cancelled or
 * expired before it started: the agent skips pending jobs that have .cancel).
 */
function streamTerminalStatus(jobId: number | bigint): string | null {
  try {
    return readDoneStatus(jobFilePath(jobId, '.done'))
  } catch {
    /* no .done yet */
  }
  if (fs.existsSync(jobFilePath(jobId, '.failed'))) return 'failed'
  if (fs.existsSync(jobFilePath(jobId, '.cancel')) && !fs.existsSync(jobFilePath(jobId, '.running'))) {
    return 'cancelled'
  }
  return null
}

// ── Route registration ────────────────────────────────────────────────────────

export async function registerEvalStigRoutes(app: FastifyInstance): Promise<void> {
  // 1. GET /eval-stig/status ─────────────────────────────────────────────────
  app.get('/eval-stig/status', { preHandler: [app.authenticate] }, async () => {
    const dirExists = jobsDirExists()
    const evalPath = findEvalStigPath()
    const agentAlive = agentRunning()
    return {
      available: dirExists && evalPath !== null,
      jobsDirExists: dirExists,
      evalStigFound: evalPath !== null,
      agentRunning: agentAlive,
      evalStigPath: evalPath
    }
  })

  // 2. POST /eval-stig/agent/start — invoke agent on Windows host via WinRM ──
  app.post(
    '/eval-stig/agent/start',
    { preHandler: [app.authenticate, requireAdmin] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = StartAgentBody.safeParse(req.body)
      if (!parsed.success) return reply.status(400).send({ error: 'Invalid body', detail: parsed.error.flatten() })
      const { host, port, useSSL, username, password, skipCertCheck } = parsed.data
      // Validated by the EVAL_AGENT_SCRIPT regex in config.ts (no quotes or metacharacters).
      const agentScript = config.EVAL_AGENT_SCRIPT

      // PowerShell command: start agent as a detached background job so WinRM
      // doesn't block waiting for the long-running script to finish.
      const psCmd = [
        `$p = Start-Process -FilePath pwsh.exe`,
        `-ArgumentList '-NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \\"${agentScript}\\"'`,
        `-WindowStyle Hidden -PassThru;`,
        `Write-Output "PID:$($p.Id)"`
      ].join(' ')

      try {
        const result = await runWinRmCommand(
          { host: host!, port: port!, useSSL: useSSL!, username, password, skipCertCheck, timeoutMs: 30_000 },
          `powershell.exe -NonInteractive -Command "${psCmd.replace(/"/g, '\\"')}"`
        )

        const pidMatch = result.stdout.match(/PID:(\d+)/)
        return {
          started: result.exitCode === 0,
          pid: pidMatch ? parseInt(pidMatch[1], 10) : null,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim(),
          exitCode: result.exitCode,
          host,
          agentScript
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        reply.status(502).send({
          error: 'WinRM connection failed',
          detail: msg,
          hint: 'Ensure WinRM is enabled on the host: Run-As-Admin → Enable-PSRemoting -Force'
        })
      }
    }
  )

  // 3. GET /eval-stig/stigs ──────────────────────────────────────────────────
  app.get('/eval-stig/stigs', { preHandler: [app.authenticate] }, async () => ({ groups: STIG_GROUPS }))

  // 3. POST /eval-stig/jobs ──────────────────────────────────────────────────
  app.post(
    '/eval-stig/jobs',
    { preHandler: [app.authenticate, requireScope(SCOPE_COLLECTION)] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parsedBody = CreateJobBody.safeParse(req.body)
      if (!parsedBody.success) {
        return reply.code(400).send({ error: 'Invalid body', detail: parsedBody.error.flatten() })
      }
      const body = parsedBody.data
      await assertCollectionRole(req, body.collectionId, 2)
      const { collectionId, targetHosts, selectedStigs, outputPath, vdiMode, vulnTimeout, credential } = body

      const resolvedOutput = outputPath ?? 'C:\\Temp\\EvalSTIG-Results'

      // a. Insert DB record (no credential stored)
      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO eval_stig_job
           (collectionId, status, targetHosts, selectedStigs, outputPath, createdBy)
         VALUES (?, 'pending', ?, ?, ?, ?)`,
        [
          collectionId,
          JSON.stringify(targetHosts),
          selectedStigs ? JSON.stringify(selectedStigs) : null,
          resolvedOutput,
          req.user.username
        ]
      )
      const jobId = result.insertId

      // b/c. Build and write job JSON to shared volume
      const jobObj = {
        jobId,
        collectionId,
        targetHosts,
        selectedStigs: selectedStigs ?? null,
        outputPath: resolvedOutput,
        vdiMode: vdiMode ?? false,
        vulnTimeout: vulnTimeout ?? 15,
        // Credential is written to the file (consumed by agent) but not to DB
        credential: credential ?? null,
        createdBy: req.user.username,
        createdAt: new Date().toISOString()
      }

      try {
        if (!jobsDirExists()) {
          fs.mkdirSync(JOBS_DIR, { recursive: true })
        }
        archiveStaleJobFiles(jobId, app.log)
        const filePath = jobFilePath(jobId)
        fs.writeFileSync(filePath, JSON.stringify(jobObj, null, 2), { encoding: 'utf-8', mode: 0o600 })
        await pool.execute('UPDATE eval_stig_job SET jobFile = ? WHERE jobId = ?', [filePath, jobId])
      } catch (err) {
        app.log.error({ err }, '[eval-stig] failed to write job file')
        // Job is still queued in DB; agent will not pick it up without the file
      }

      return reply.code(201).send({ jobId, status: 'pending' })
    }
  )

  // 4. GET /eval-stig/jobs ───────────────────────────────────────────────────
  app.get(
    '/eval-stig/jobs',
    { preHandler: [app.authenticate, requireScope(SCOPE_COLLECTION)] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { collectionId } = req.query as Record<string, string | undefined>
      const collId = collectionId ? Number(collectionId) : null
      if (collId !== null && (!Number.isInteger(collId) || collId <= 0)) {
        return reply.code(400).send({ error: 'invalid collectionId' })
      }

      const where: string[] = []
      const params: unknown[] = []
      if (collId !== null) {
        await assertCollectionRole(req, collId, 1)
        where.push('collectionId = ?')
        params.push(collId)
      } else {
        const accessible = await getAccessibleCollectionIds(req)
        if (accessible !== null) {
          if (accessible.length === 0) return []
          where.push('collectionId IN (?)')
          params.push(accessible)
        }
      }

      const sql = `
        SELECT jobId, collectionId, status, targetHosts, selectedStigs,
               outputPath, importedCount, createdBy, startedAt, completedAt, errorMsg
        FROM eval_stig_job
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY jobId DESC
        LIMIT 50`
      const [rows] = await pool.query<RowDataPacket[]>(sql, params)

      // Enrich with sentinel-file live status (may lead DB if monitor hasn't run yet)
      return rows.map((row) => {
        const live = liveStatus(row.jobId as number)
        return {
          ...row,
          status: live ?? row.status
        }
      })
    }
  )

  // 5. GET /eval-stig/jobs/:id ───────────────────────────────────────────────
  app.get(
    '/eval-stig/jobs/:id',
    { preHandler: [app.authenticate, requireScope(SCOPE_COLLECTION)] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const id = await checkJobAccess(req, reply, 1)
      if (id === false) return reply

      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT jobId, collectionId, status, targetHosts, selectedStigs,
                outputPath, importedCount, createdBy, startedAt, completedAt, errorMsg, jobFile
         FROM eval_stig_job WHERE jobId = ? LIMIT 1`,
        [id]
      )
      if (rows.length === 0) return reply.code(404).send({ error: 'job not found' })

      const row = rows[0]
      const live = liveStatus(id)

      // Read last 200 lines of the log file if it exists
      let logTail: string[] = []
      const logFile = jobFilePath(id, '.log')
      try {
        const raw = fs.readFileSync(logFile, 'utf-8')
        const lines = raw.split('\n')
        logTail = lines.slice(-200)
      } catch {
        /* no log yet */
      }

      return {
        ...row,
        status: live ?? row.status,
        logTail
      }
    }
  )

  // 6. DELETE /eval-stig/jobs/:id ────────────────────────────────────────────
  app.delete(
    '/eval-stig/jobs/:id',
    { preHandler: [app.authenticate, requireScope(SCOPE_COLLECTION)] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const id = await checkJobAccess(req, reply, 2)
      if (id === false) return reply

      await pool.execute("UPDATE eval_stig_job SET status = 'cancelled' WHERE jobId = ?", [id])

      // Write .cancel sentinel for the agent
      try {
        if (jobsDirExists()) {
          fs.writeFileSync(jobFilePath(id, '.cancel'), new Date().toISOString(), 'utf-8')
        }
      } catch (err) {
        app.log.warn({ err }, '[eval-stig] could not write .cancel sentinel')
      }
      // A cancelled job never needs its credential again (a running agent has
      // already read and zeroed it), so remove it now.
      try {
        scrubJobCredential(id)
      } catch (err) {
        app.log.warn({ err }, '[eval-stig] could not remove credential from job file')
      }

      return reply.code(204).send()
    }
  )

  // 7. GET /eval-stig/jobs/:id/stream (SSE) ──────────────────────────────────
  app.get(
    '/eval-stig/jobs/:id/stream',
    { preHandler: [app.authenticate, requireScope(SCOPE_COLLECTION)] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      // Access check must run before writeHead commits a 200.
      const id = await checkJobAccess(req, reply, 1)
      if (id === false) return reply

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })

      const logFile = jobFilePath(id, '.log')
      let filePos = 0
      let closed = false

      const sendEvent = (event: string, data: unknown) => {
        if (closed) return
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }

      const readNewBytes = () => {
        try {
          const stat = fs.statSync(logFile)
          if (stat.size <= filePos) return
          const buf = Buffer.alloc(stat.size - filePos)
          const fd = fs.openSync(logFile, 'r')
          fs.readSync(fd, buf, 0, buf.length, filePos)
          fs.closeSync(fd)
          filePos = stat.size
          const lines = buf.toString('utf-8').split('\n').filter(Boolean)
          for (const line of lines) sendEvent('log', { line })
        } catch {
          /* log not yet created */
        }
      }

      const finish = (finalStatus: string) => {
        if (closed) return
        readNewBytes() // last lines written before the job ended
        closed = true
        clearInterval(keepalive)
        clearInterval(donePoller)
        fs.unwatchFile(logFile)
        clearTimeout(deadline)
        sendEvent('done', { status: finalStatus })
        reply.raw.end()
      }
      const finishIfEnded = (): boolean => {
        const status = streamTerminalStatus(id)
        if (status) finish(status)
        return status !== null
      }

      // Keepalive comment
      const keepalive = setInterval(() => {
        if (!closed) reply.raw.write(': keepalive\n\n')
      }, SSE_KEEPALIVE_MS)

      // Deadline (4 hours)
      const deadline = setTimeout(() => {
        sendEvent('timeout', { message: 'stream time limit reached' })
        finish(streamTerminalStatus(id) ?? 'running')
      }, STREAM_MAX_MS)

      // Watch the log file for new data
      fs.watchFile(logFile, { interval: 1_000 }, () => {
        if (closed) {
          fs.unwatchFile(logFile)
          return
        }
        readNewBytes()
        finishIfEnded()
      })

      // Also poll for the end of the job: the log may not change when a job
      // fails or is cancelled before it starts.
      const donePoller = setInterval(() => {
        if (closed) {
          clearInterval(donePoller)
          return
        }
        finishIfEnded()
      }, 2_000)

      // Send whatever is already in the log
      readNewBytes()
      if (finishIfEnded()) return reply

      req.raw.on('close', () => {
        if (!closed) {
          closed = true
          clearInterval(keepalive)
          clearInterval(donePoller)
          clearTimeout(deadline)
          fs.unwatchFile(logFile)
        }
      })

      // Park until client disconnects or finish() resolves
      await new Promise<void>((resolve) => req.raw.on('close', resolve))
      return reply
    }
  )
}

// ── Background monitor ────────────────────────────────────────────────────────

// Cheap in-process cache. The durable record that a job was handled is the
// <jobId>.imported marker plus eval_stig_job.completedAt, so a restart does
// not import (or count) a finished job a second time.
const processedDoneFiles = new Set<string>()

const MAX_IMPORT_FILES = 500
const MAX_IMPORT_FILE_BYTES = 50 * 1024 * 1024

function markImported(jobId: number): void {
  fs.writeFileSync(jobFilePath(jobId, '.imported'), new Date().toISOString(), 'utf-8')
}

/** JOBS_DIR/<jobId>/: where the agent copies this job's scan results. */
function jobResultDir(jobId: number): string {
  return path.join(JOBS_DIR, String(jobId))
}

/**
 * The checklist files this job may import: regular files the agent copied into
 * JOBS_DIR/<jobId>/. The user-supplied outputPath is a Windows path on the
 * agent host and is never read here, so a job cannot import files from any
 * other folder. Symlinks, oversized files and anything but .cklb/.ckl are
 * ignored. When a scan produced both formats, the .ckl is skipped.
 */
function jobResultFiles(jobId: number, log: FastifyInstance['log']): { file: string; source: 'cklb' | 'ckl' }[] {
  const dir = jobResultDir(jobId)
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const regular = entries.filter((d) => d.isFile()) // false for symlinks
  const stem = (name: string) =>
    name
      .replace(/^\d{4}_/, '')
      .replace(/\.(cklb|ckl)$/i, '')
      .toLowerCase()
  const cklbStems = new Set(regular.filter((d) => /\.cklb$/i.test(d.name)).map((d) => stem(d.name)))
  const out: { file: string; source: 'cklb' | 'ckl' }[] = []
  for (const d of regular) {
    const source = /\.cklb$/i.test(d.name) ? 'cklb' : /\.ckl$/i.test(d.name) ? 'ckl' : null
    if (!source) continue
    if (source === 'ckl' && cklbStems.has(stem(d.name))) continue
    const file = path.join(dir, d.name)
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.size > MAX_IMPORT_FILE_BYTES) {
        log.warn(`[eval-stig-monitor] job ${jobId}: skipping ${d.name} (not a regular file or larger than 50 MB)`)
        continue
      }
    } catch {
      continue
    }
    out.push({ file, source })
    if (out.length >= MAX_IMPORT_FILES) {
      log.warn(
        `[eval-stig-monitor] job ${jobId}: more than ${MAX_IMPORT_FILES} result files; importing the first ${MAX_IMPORT_FILES}`
      )
      break
    }
  }
  return out
}

async function processDoneFile(doneFile: string, log: FastifyInstance['log']): Promise<void> {
  if (processedDoneFiles.has(doneFile)) return

  const base = path.basename(doneFile, '.done')
  const jobId = Number(base)
  if (!Number.isInteger(jobId) || jobId <= 0) {
    processedDoneFiles.add(doneFile)
    return
  }

  // Already handled, possibly before a restart.
  if (fs.existsSync(jobFilePath(jobId, '.imported'))) {
    processedDoneFiles.add(doneFile)
    return
  }

  // Read terminal status from done file contents
  let terminalStatus: string = 'failed'
  try {
    terminalStatus = readDoneStatus(doneFile)
  } catch {
    /* unreadable: failed */
  }

  // Fetch job record
  let jobRow: RowDataPacket | null = null
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT jobId, collectionId, status, completedAt FROM eval_stig_job WHERE jobId = ? LIMIT 1',
      [jobId]
    )
    jobRow = rows[0] ?? null
  } catch (err) {
    // Not cached: retry on the next poll.
    log.error({ err }, `[eval-stig-monitor] DB fetch failed for job ${jobId}`)
    return
  }

  processedDoneFiles.add(doneFile)
  if (!jobRow) {
    markImported(jobId)
    return
  }

  // Claim the job: only one pass (this process, before or after a restart, or
  // another engine replica) moves it to completedAt != NULL and imports.
  try {
    const [claim] = await pool.execute<ResultSetHeader>(
      'UPDATE eval_stig_job SET completedAt = NOW() WHERE jobId = ? AND completedAt IS NULL',
      [jobId]
    )
    if (claim.affectedRows === 0) {
      markImported(jobId)
      return
    }
  } catch (err) {
    processedDoneFiles.delete(doneFile)
    log.error({ err }, `[eval-stig-monitor] could not claim job ${jobId}`)
    return
  }

  // Don't overwrite a final status that was already set (e.g. cancelled by user)
  if (['cancelled', 'failed'].includes(String(jobRow.status))) terminalStatus = String(jobRow.status)

  // Import only the files the agent copied into this job's own folder.
  let importedCount = 0
  if (terminalStatus === 'completed') {
    for (const { file, source } of jobResultFiles(jobId, log)) {
      try {
        const content = fs.readFileSync(file, 'utf-8')
        await ingestChecklist(Number(jobRow.collectionId), content, 'eval-stig-agent', source)
        importedCount++
      } catch (err) {
        log.warn({ err, file: path.basename(file) }, '[eval-stig-monitor] failed to ingest file')
      }
    }
  }

  // Update DB
  try {
    await pool.execute(
      'UPDATE eval_stig_job SET status = ?, importedCount = ?, errorMsg = COALESCE(errorMsg, ?) WHERE jobId = ?',
      [terminalStatus, importedCount, terminalStatus === 'failed' ? 'Scan failed: see the job log' : null, jobId]
    )
    log.info(`[eval-stig-monitor] job ${jobId} → ${terminalStatus}, imported ${importedCount} files`)
  } catch (err) {
    log.error({ err }, `[eval-stig-monitor] DB update failed for job ${jobId}`)
  }

  try {
    markImported(jobId)
    // The imported data now lives in the database.
    fs.rmSync(jobResultDir(jobId), { recursive: true, force: true })
  } catch (err) {
    log.warn({ err }, `[eval-stig-monitor] could not clean up result files for job ${jobId}`)
  }

  // Zero out credential in the job JSON file so it's not left on disk
  try {
    scrubJobCredential(jobId)
  } catch (err) {
    log.warn({ err }, `[eval-stig-monitor] could not zero credential in job file for job ${jobId}`)
  }
}

/**
 * Removes credentials that would otherwise stay on disk: jobs that were
 * cancelled or failed without a .done file, and pending jobs the agent never
 * started within PENDING_JOB_TTL_MS (those are also cancelled and marked failed).
 */
async function sweepJobCredentials(entries: string[], log: FastifyInstance['log']): Promise<void> {
  const names = new Set(entries)
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const jobId = Number(path.basename(entry, '.json'))
    if (!Number.isInteger(jobId) || jobId <= 0) continue
    const has = (ext: string) => names.has(`${jobId}${ext}`)
    try {
      if (has('.cancel') || has('.failed') || has('.done')) {
        scrubJobCredential(jobId)
        continue
      }
      if (has('.running')) continue
      const age = Date.now() - fs.statSync(path.join(JOBS_DIR, entry)).mtimeMs
      if (age < PENDING_JOB_TTL_MS) continue
      fs.writeFileSync(jobFilePath(jobId, '.cancel'), new Date().toISOString(), 'utf-8')
      const removed = scrubJobCredential(jobId)
      await pool.execute(
        `UPDATE eval_stig_job SET status = 'failed', errorMsg = ?
          WHERE jobId = ? AND status = 'pending'`,
        ['Expired: the agent did not start the job within 1 hour', jobId]
      )
      log.warn(
        `[eval-stig-monitor] job ${jobId} expired before the agent started it${removed ? '; credential removed' : ''}`
      )
    } catch (err) {
      log.warn({ err }, `[eval-stig-monitor] credential sweep failed for job ${jobId}`)
    }
  }
}

export function startEvalStigMonitor(log: FastifyInstance['log']): void {
  setInterval(async () => {
    if (!jobsDirExists()) return
    let entries: string[]
    try {
      entries = fs.readdirSync(JOBS_DIR)
    } catch {
      return
    }

    const doneFiles = entries.filter((e) => e.endsWith('.done')).map((e) => path.join(JOBS_DIR, e))

    for (const df of doneFiles) {
      await processDoneFile(df, log).catch((err) => log.error({ err, df }, '[eval-stig-monitor] unexpected error'))
    }

    await sweepJobCredentials(entries, log).catch((err) =>
      log.error({ err }, '[eval-stig-monitor] credential sweep error')
    )
  }, MONITOR_POLL_MS)

  log.info('[eval-stig-monitor] background job monitor started')
}
