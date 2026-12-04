// Library updates: STIG compilation zips and NVD CVE feeds, from an admin
// upload (works air-gapped) or fetched online (manual check or schedule).
//
// Every update is a "run" recorded in library_update_run. Runs execute in the
// background; the HTTP call that starts one returns its runId at once. Only one
// run per source can be active at a time.
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import cron from 'node-cron'
import type { FastifyBaseLogger } from 'fastify'
import type { ResultSetHeader, RowDataPacket } from 'mysql2'
import { config } from '../config.js'
import { pool } from '../db/pool.js'
import { importStigCompilation, type CompilationSummary } from './stigCompilation.js'
import { importNvdFeed, parseNvdMeta, type NvdFeedResult } from './nvd.js'
import { extractCveIds } from './cveIds.js'

export type Source = 'stig-compilation' | 'nvd' | 'cve-links'
export type Trigger = 'upload' | 'online' | 'schedule' | 'manual'

/** Thrown when a run of the same source is already active (HTTP 409). */
export class RunBusyError extends Error {
  statusCode = 409
  constructor(source: Source) {
    super(`A ${source} update is already running`)
  }
}

// ---------------------------------------------------------------------------
// Scratch files
// ---------------------------------------------------------------------------

export function workDir(): string {
  return config.LIBRARY_WORK_DIR ?? path.join(os.tmpdir(), 'stigma-library')
}

export async function newWorkFile(ext: string): Promise<string> {
  await mkdir(workDir(), { recursive: true })
  return path.join(workDir(), `${randomUUID()}${ext}`)
}

export async function removeQuietly(file: string): Promise<void> {
  await unlink(file).catch(() => undefined)
}

/** Fails the stream once more than maxBytes have passed through. */
function byteLimit(maxBytes: number): Transform {
  let n = 0
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      n += chunk.length
      if (n > maxBytes)
        cb(Object.assign(new Error(`File exceeds ${Math.round(maxBytes / 1048576)} MB`), { statusCode: 413 }))
      else cb(null, chunk)
    }
  })
}

/** Write a stream to a new scratch file; returns its path. */
export async function saveToWorkFile(
  input: Readable,
  ext: string,
  maxBytes = config.LIBRARY_UPLOAD_MAX_MB * 1048576
): Promise<string> {
  const file = await newWorkFile(ext)
  try {
    await pipeline(input, byteLimit(maxBytes), createWriteStream(file))
    return file
  } catch (e) {
    await removeQuietly(file)
    throw e
  }
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

const active = new Set<Source>()

export function isRunning(source: Source): boolean {
  return active.has(source)
}

interface RunOutcome {
  status?: 'completed' | 'skipped'
  message: string
  summary?: unknown
}

type Work = (progress: (summary: unknown) => void) => Promise<RunOutcome>

let log: FastifyBaseLogger | undefined
export function setLibraryLogger(l: FastifyBaseLogger): void {
  log = l
}

/**
 * Record a run and start `work` in the background. Returns the runId once the
 * run row exists. `cleanup` always runs afterwards (delete scratch files).
 */
export async function launchRun(
  source: Source,
  trigger: Trigger,
  startedBy: string | null,
  work: Work,
  cleanup?: () => Promise<void>
): Promise<number> {
  if (active.has(source)) {
    await cleanup?.()
    throw new RunBusyError(source)
  }
  active.add(source)
  let runId: number
  try {
    const [res] = await pool.query<ResultSetHeader>(
      'INSERT INTO library_update_run (source, `trigger`, startedBy) VALUES (?, ?, ?)',
      [source, trigger, startedBy]
    )
    runId = res.insertId
  } catch (e) {
    active.delete(source)
    await cleanup?.()
    throw e
  }

  let lastWrite = 0
  const progress = (summary: unknown) => {
    const now = Date.now()
    if (now - lastWrite < 5000) return
    lastWrite = now
    pool
      .query('UPDATE library_update_run SET summary = ? WHERE runId = ? AND status = "running"', [
        JSON.stringify(summary),
        runId
      ])
      .catch(() => undefined)
  }

  void (async () => {
    let status: 'completed' | 'skipped' | 'failed' = 'failed'
    let message = ''
    let summary: unknown = null
    try {
      const out = await work(progress)
      status = out.status ?? 'completed'
      message = out.message
      summary = out.summary ?? null
    } catch (e) {
      message = (e as Error).message || String(e)
      log?.error({ err: e, source, runId }, '[library] update failed')
    } finally {
      active.delete(source)
      await cleanup?.().catch(() => undefined)
    }
    await pool
      .query(
        'UPDATE library_update_run SET status = ?, finishedAt = CURRENT_TIMESTAMP(3), message = ?, summary = COALESCE(?, summary) WHERE runId = ?',
        [status, message.slice(0, 4000), summary === null ? null : JSON.stringify(summary), runId]
      )
      .catch((e) => log?.error({ err: e, runId }, '[library] could not record run result'))
    log?.info({ source, runId, status, message }, '[library] update finished')
  })()

  return runId
}

/** Runs left 'running' by a stopped engine can never finish: mark them failed. */
export async function failStaleRuns(): Promise<void> {
  await pool.query(
    `UPDATE library_update_run SET status = 'failed', finishedAt = CURRENT_TIMESTAMP(3),
       message = 'Interrupted: the engine stopped during the update'
     WHERE status = 'running'`
  )
}

export async function listRuns(limit = 50): Promise<RowDataPacket[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT runId, source, \`trigger\`, status, startedBy, startedAt, finishedAt, message, summary
       FROM library_update_run ORDER BY runId DESC LIMIT ?`,
    [Math.min(Math.max(limit, 1), 500)]
  )
  return rows
}

export async function getRun(runId: number): Promise<RowDataPacket | null> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT runId, source, \`trigger\`, status, startedBy, startedAt, finishedAt, message, summary
       FROM library_update_run WHERE runId = ?`,
    [runId]
  )
  return rows[0] ?? null
}

// ---------------------------------------------------------------------------
// Feed state
// ---------------------------------------------------------------------------

export async function getFeedState(): Promise<RowDataPacket[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT feedKey, version, importedAt FROM library_feed_state ORDER BY feedKey'
  )
  return rows
}

async function feedVersion(feedKey: string): Promise<{ version: string | null; importedAt: Date } | null> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT version, importedAt FROM library_feed_state WHERE feedKey = ?',
    [feedKey]
  )
  return (rows[0] as { version: string | null; importedAt: Date } | undefined) ?? null
}

async function setFeedVersion(feedKey: string, version: string): Promise<void> {
  await pool.query(
    `INSERT INTO library_feed_state (feedKey, version, importedAt) VALUES (?, ?, CURRENT_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE version = VALUES(version), importedAt = VALUES(importedAt)`,
    [feedKey, version.slice(0, 512)]
  )
}

// ---------------------------------------------------------------------------
// STIG compilation
// ---------------------------------------------------------------------------

function compilationMessage(s: CompilationSummary): string {
  return (
    `${s.found} STIG benchmarks found: ${s.imported} imported, ${s.skippedExisting} already in the library` +
    (s.notMadeCurrent ? `, ${s.notMadeCurrent} older than the current revision` : '') +
    (s.failed ? `, ${s.failed} failed` : '')
  )
}

/** Import a compilation (or any zip of STIG packages) saved at zipPath. The file is deleted afterwards. */
export function startStigCompilationImport(
  zipPath: string,
  trigger: Trigger,
  startedBy: string | null,
  feedVersionLabel?: string
): Promise<number> {
  return launchRun(
    'stig-compilation',
    trigger,
    startedBy,
    async (progress) => {
      const s = await importStigCompilation(zipPath, progress)
      if (s.found === 0) throw new Error('No STIG manual XCCDF files (*_Manual-xccdf.xml) found in the zip')
      if (feedVersionLabel) await setFeedVersion('stig-compilation', feedVersionLabel)
      return { message: compilationMessage(s), summary: s }
    },
    () => removeQuietly(zipPath)
  )
}

// ---------------------------------------------------------------------------
// NVD feeds
// ---------------------------------------------------------------------------

/** 'nvdcve-2.0-2024.json.gz' → '2024'; null if the name is not an NVD feed file. */
export function nvdFeedName(fileName: string): string | null {
  const m = /nvdcve-2\.0-(\d{4}|modified|recent)\.json(\.gz)?$/i.exec(fileName)
  return m ? m[1]!.toLowerCase() : null
}

export interface NvdFile {
  path: string
  /** Original file name, used for the feed name and messages. */
  name: string
  expectSha256?: string
}

interface NvdRunSummary {
  files: ({ name: string; feed: string | null } & Partial<NvdFeedResult>)[]
  cves: number
}

async function importNvdFiles(files: NvdFile[], progress: (s: unknown) => void): Promise<NvdRunSummary> {
  const summary: NvdRunSummary = { files: [], cves: 0 }
  for (const f of files) {
    const feed = nvdFeedName(f.name)
    const base = summary.cves
    const r = await importNvdFeed(createReadStream(f.path), {
      expectSha256: f.expectSha256,
      onProgress: (n) => progress({ ...summary, current: f.name, cves: base + n })
    })
    summary.cves += r.cves
    summary.files.push({ name: f.name, feed, ...r })
    if (feed) await setFeedVersion(`nvd:${feed}`, r.sha256)
  }
  return summary
}

function nvdMessage(s: NvdRunSummary): string {
  return `${s.cves} CVEs loaded from ${s.files.length} NVD feed file${s.files.length === 1 ? '' : 's'}`
}

/** Import uploaded NVD feed files (.json.gz or .json). The files are deleted afterwards. */
export function startNvdImport(files: NvdFile[], trigger: Trigger, startedBy: string | null): Promise<number> {
  return launchRun(
    'nvd',
    trigger,
    startedBy,
    async (progress) => {
      const s = await importNvdFiles(files, progress)
      return { message: nvdMessage(s), summary: s }
    },
    async () => {
      for (const f of files) await removeQuietly(f.path)
    }
  )
}

// ---------------------------------------------------------------------------
// Rule → CVE links
// ---------------------------------------------------------------------------

/** Re-scan every rule in the library for CVE IDs and drop links to deleted rules. */
export async function relinkRuleCves(
  progress?: (s: unknown) => void
): Promise<{ rules: number; links: number; removed: number }> {
  let last = 0
  let rules = 0
  let links = 0
  for (;;) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT r.rgrId, r.ruleId, r.title, r.vulnDiscussion, r.mitigations, r.thirdPartyTools,
              cc.content AS checkContent, ft.text AS fixText
         FROM rule r
         LEFT JOIN check_content cc ON cc.digest = r.checkDigest
         LEFT JOIN fix_text ft ON ft.digest = r.fixDigest
        WHERE r.rgrId > ? ORDER BY r.rgrId LIMIT 2000`,
      [last]
    )
    if (rows.length === 0) break
    const pairs: [string, string][] = []
    for (const r of rows) {
      last = Number(r.rgrId)
      rules++
      const text = [r.title, r.vulnDiscussion, r.mitigations, r.thirdPartyTools, r.checkContent, r.fixText]
        .filter(Boolean)
        .join('\n')
      for (const id of extractCveIds(text)) pairs.push([String(r.ruleId), id])
    }
    for (let i = 0; i < pairs.length; i += 1000) {
      const [res] = await pool.query<ResultSetHeader>('INSERT IGNORE INTO rule_cve (ruleId, cveId) VALUES ?', [
        pairs.slice(i, i + 1000)
      ])
      links += res.affectedRows
    }
    progress?.({ rules, newLinks: links })
  }
  const [del] = await pool.query<ResultSetHeader>(
    'DELETE rc FROM rule_cve rc LEFT JOIN rule r ON r.ruleId = rc.ruleId WHERE r.rgrId IS NULL'
  )
  return { rules, links, removed: del.affectedRows }
}

export function startRelink(trigger: Trigger, startedBy: string | null): Promise<number> {
  return launchRun('cve-links', trigger, startedBy, async (progress) => {
    const s = await relinkRuleCves(progress)
    return {
      message: `Scanned ${s.rules} rules: ${s.links} new CVE links, ${s.removed} stale links removed`,
      summary: s
    }
  })
}

// ---------------------------------------------------------------------------
// Online fetch
// ---------------------------------------------------------------------------

const FETCH_TIMEOUT_MS = 60_000
const DOWNLOAD_TIMEOUT_MS = 60 * 60_000
const USER_AGENT = 'STIGMA-Engine library updater'

/** STIG zips are only fetched from cyber.mil over https (SSRF guard). */
export function isAllowedStigUrl(u: string | URL): boolean {
  try {
    const url = typeof u === 'string' ? new URL(u) : u
    const host = url.hostname.toLowerCase()
    return url.protocol === 'https:' && (host === 'cyber.mil' || host.endsWith('.cyber.mil'))
  } catch {
    return false
  }
}

async function fetchOk(url: string, timeoutMs: number): Promise<Response> {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) throw new Error(`GET ${url} returned HTTP ${res.status}`)
  return res
}

async function download(url: string, ext: string, check?: (finalUrl: string) => void): Promise<string> {
  const res = await fetchOk(url, DOWNLOAD_TIMEOUT_MS)
  check?.(res.url)
  if (!res.body) throw new Error(`GET ${url} returned no body`)
  return saveToWorkFile(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), ext)
}

/**
 * Find the newest U_SRG-STIG_Library_*.zip link on the compilation page.
 * File names carry the release month/year, e.g. U_SRG-STIG_Library_October_2025.zip.
 */
export function findCompilationLinks(html: string, pageUrl: string): string[] {
  const out = new Set<string>()
  for (const m of html.matchAll(/href\s*=\s*["']([^"']*U_SRG-STIG_Library[^"']*\.zip)["']/gi)) {
    try {
      const u = new URL(m[1]!.replace(/&amp;/g, '&'), pageUrl)
      if (isAllowedStigUrl(u)) out.add(u.toString())
    } catch {
      /* ignore bad hrefs */
    }
  }
  return [...out]
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Sort key for a compilation file name: year*100 + month (0 when unknown). */
export function compilationDateKey(nameOrUrl: string): number {
  const name = decodeURIComponent(nameOrUrl.split('/').pop() ?? '')
  const year = /(20\d{2})/.exec(name)?.[1]
  const mon = /_(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[_-]?/i.exec(name)?.[1]?.toLowerCase()
  if (!year) return 0
  return Number(year) * 100 + (mon ? MONTHS.indexOf(mon) + 1 : 0)
}

export function pickNewestCompilation(links: string[]): string | null {
  if (links.length === 0) return null
  return [...links].sort((a, b) => compilationDateKey(b) - compilationDateKey(a))[0]!
}

function startOnlineStigCheck(trigger: Trigger, startedBy: string | null): Promise<number> {
  let zipPath: string | null = null
  return launchRun(
    'stig-compilation',
    trigger,
    startedBy,
    async (progress) => {
      const page = await fetchOk(config.STIG_COMPILATION_URL, FETCH_TIMEOUT_MS)
      const link = pickNewestCompilation(
        findCompilationLinks(await page.text(), page.url || config.STIG_COMPILATION_URL)
      )
      if (!link) {
        throw new Error(
          `No U_SRG-STIG_Library_*.zip link found on ${config.STIG_COMPILATION_URL}. ` +
            'The site may block automated access: download the zip and upload it instead.'
        )
      }
      const name = decodeURIComponent(link.split('/').pop() ?? link)
      const prev = await feedVersion('stig-compilation')
      if (prev?.version === name) {
        return { status: 'skipped', message: `${name} was already imported`, summary: { file: name } }
      }
      zipPath = await download(link, '.zip', (finalUrl) => {
        if (finalUrl && !isAllowedStigUrl(finalUrl))
          throw new Error(`Download redirected outside cyber.mil: ${finalUrl}`)
      })
      const s = await importStigCompilation(zipPath, progress)
      if (s.found === 0) throw new Error(`No STIG manual XCCDF files found in ${name}`)
      await setFeedVersion('stig-compilation', name)
      return { message: `${name}: ${compilationMessage(s)}`, summary: { file: name, ...s } }
    },
    async () => {
      if (zipPath) await removeQuietly(zipPath)
    }
  )
}

const FIRST_NVD_YEAR = 2002
/** The 'modified' feed covers the last 8 days; after a longer gap reload every year. */
const MODIFIED_WINDOW_DAYS = 8

/** Which NVD feeds an online update should look at. */
export function nvdFeedsToCheck(lastModifiedImport: Date | null, now = new Date()): string[] {
  const ageDays = lastModifiedImport ? (now.getTime() - lastModifiedImport.getTime()) / 86_400_000 : Infinity
  if (ageDays < MODIFIED_WINDOW_DAYS - 0.5) return ['modified']
  const feeds: string[] = []
  for (let y = FIRST_NVD_YEAR; y <= now.getFullYear(); y++) feeds.push(String(y))
  feeds.push('modified')
  return feeds
}

function startOnlineNvdCheck(trigger: Trigger, startedBy: string | null): Promise<number> {
  const scratch: string[] = []
  return launchRun(
    'nvd',
    trigger,
    startedBy,
    async (progress) => {
      const base = config.NVD_FEED_BASE.replace(/\/$/, '')
      const modState = await feedVersion('nvd:modified')
      const feeds = nvdFeedsToCheck(modState ? new Date(modState.importedAt) : null)
      const summary: NvdRunSummary & { unchanged: string[] } = { files: [], cves: 0, unchanged: [] }
      for (const feed of feeds) {
        const metaRes = await fetchOk(`${base}/nvdcve-2.0-${feed}.meta`, FETCH_TIMEOUT_MS)
        const sha = parseNvdMeta(await metaRes.text())['sha256']?.toUpperCase()
        const prev = await feedVersion(`nvd:${feed}`)
        if (sha && prev?.version === sha) {
          summary.unchanged.push(feed)
          continue
        }
        const name = `nvdcve-2.0-${feed}.json.gz`
        const file = await download(`${base}/${name}`, '.json.gz')
        scratch.push(file)
        const r = await importNvdFiles([{ path: file, name, expectSha256: sha }], (p) =>
          progress({ ...summary, current: name, progress: p })
        )
        summary.cves += r.cves
        summary.files.push(...r.files)
        await removeQuietly(file)
      }
      if (summary.files.length === 0) {
        return { status: 'skipped', message: 'NVD feeds unchanged since the last update', summary }
      }
      return { message: nvdMessage(summary), summary }
    },
    async () => {
      for (const f of scratch) await removeQuietly(f)
    }
  )
}

export interface OnlineCheckResult {
  stig: { runId?: number; error?: string }
  nvd: { runId?: number; error?: string }
}

/** Start online checks for both sources. A source already running is reported, not restarted. */
export async function startOnlineCheck(
  trigger: Trigger,
  startedBy: string | null,
  only?: 'stig' | 'nvd'
): Promise<OnlineCheckResult> {
  const out: OnlineCheckResult = { stig: {}, nvd: {} }
  if (only !== 'nvd') {
    try {
      out.stig.runId = await startOnlineStigCheck(trigger, startedBy)
    } catch (e) {
      out.stig.error = (e as Error).message
    }
  }
  if (only !== 'stig') {
    try {
      out.nvd.runId = await startOnlineNvdCheck(trigger, startedBy)
    } catch (e) {
      out.nvd.error = (e as Error).message
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

export function startLibraryScheduler(logger: FastifyBaseLogger): void {
  setLibraryLogger(logger)
  failStaleRuns().catch((e) => logger.warn({ err: e }, '[library] could not mark interrupted runs'))
  if (!config.LIBRARY_ONLINE_UPDATES) return
  if (!cron.validate(config.LIBRARY_UPDATE_CRON)) {
    logger.error(
      `[library] LIBRARY_UPDATE_CRON '${config.LIBRARY_UPDATE_CRON}' is not a valid cron expression; scheduled updates are off`
    )
    return
  }
  cron.schedule(config.LIBRARY_UPDATE_CRON, () => {
    logger.info('[library] Starting scheduled online update')
    startOnlineCheck('schedule', null)
      .then((r) => logger.info({ result: r }, '[library] scheduled update started'))
      .catch((e) => logger.error({ err: e }, '[library] scheduled update failed to start'))
  })
  logger.info(`[library] Online updates scheduled: ${config.LIBRARY_UPDATE_CRON}`)
}

export function libraryConfigView() {
  return {
    onlineUpdates: config.LIBRARY_ONLINE_UPDATES,
    schedule: config.LIBRARY_ONLINE_UPDATES ? config.LIBRARY_UPDATE_CRON : null,
    nvdFeedBase: config.NVD_FEED_BASE,
    stigCompilationUrl: config.STIG_COMPILATION_URL,
    uploadMaxMb: config.LIBRARY_UPLOAD_MAX_MB,
    running: (['stig-compilation', 'nvd', 'cve-links'] as Source[]).filter(isRunning)
  }
}
