// NVD CVE JSON 2.0 feed import (nvdcve-2.0-<year|modified|recent>.json[.gz]).
//
// The yearly feeds are large (hundreds of MB uncompressed), so the file is
// never parsed as a whole: NvdItemStream picks the objects out of the
// top-level "vulnerabilities" array one at a time, and rows are upserted in
// batches. A row is only overwritten by data with an equal or newer
// lastModified, so feeds can be loaded in any order and re-loaded safely.
import { createHash } from 'node:crypto'
import { createGunzip } from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'
import type { Readable } from 'node:stream'
import { pool } from '../db/pool.js'

// ---------------------------------------------------------------------------
// Streaming extraction of vulnerabilities[] elements
// ---------------------------------------------------------------------------

/**
 * Incremental scanner: push() text chunks, get back each complete element of
 * the top-level "vulnerabilities" array as a parsed object.
 */
export class NvdItemStream {
  private depth = 0
  private inString = false
  private escape = false
  private keyBuf: string[] | null = null
  private lastKey = ''
  private inArray = false
  private arrayDone = false
  private elem: string[] | null = null
  private elemStart = -1

  /** True once the top-level "vulnerabilities" array has been entered. */
  get sawArray(): boolean {
    return this.inArray || this.arrayDone
  }

  push(chunk: string): unknown[] {
    const out: unknown[] = []
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i]!
      if (this.inString) {
        if (this.escape) this.escape = false
        else if (c === '\\') this.escape = true
        else if (c === '"') {
          this.inString = false
          if (this.keyBuf) {
            this.lastKey = this.keyBuf.join('')
            this.keyBuf = null
          }
        } else if (this.keyBuf) this.keyBuf.push(c)
        continue
      }
      if (c === '"') {
        this.inString = true
        // Remember string values at depth 1 so we know which key an array belongs to.
        if (this.depth === 1 && !this.inArray) this.keyBuf = []
        continue
      }
      if (c === '{' || c === '[') {
        if (this.inArray && this.depth === 2 && c === '{' && this.elemStart < 0 && !this.elem) {
          this.elem = []
          this.elemStart = i
        }
        this.depth++
        if (c === '[' && this.depth === 2 && this.lastKey === 'vulnerabilities' && !this.arrayDone) {
          this.inArray = true
        }
        continue
      }
      if (c === '}' || c === ']') {
        this.depth--
        if (this.inArray && this.depth === 2 && c === '}' && this.elem) {
          this.elem.push(chunk.slice(this.elemStart < 0 ? 0 : this.elemStart, i + 1))
          out.push(JSON.parse(this.elem.join('')))
          this.elem = null
          this.elemStart = -1
        } else if (this.inArray && this.depth === 1 && c === ']') {
          this.inArray = false
          this.arrayDone = true
        }
      }
    }
    // Carry an unfinished element over to the next chunk.
    if (this.elem) {
      this.elem.push(chunk.slice(this.elemStart < 0 ? 0 : this.elemStart))
      this.elemStart = -1
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// NVD item → cve row
// ---------------------------------------------------------------------------

interface CvssEntry {
  type?: string
  baseSeverity?: string
  cvssData?: { version?: string; baseScore?: number; baseSeverity?: string; vectorString?: string }
}

interface NvdCve {
  id?: string
  published?: string
  lastModified?: string
  vulnStatus?: string
  descriptions?: { lang?: string; value?: string }[]
  metrics?: Record<string, CvssEntry[] | undefined>
  weaknesses?: { description?: { lang?: string; value?: string }[] }[]
  references?: { url?: string; tags?: string[] }[]
  cisaExploitAdd?: string
  cisaActionDue?: string
  cisaRequiredAction?: string
  cisaVulnerabilityName?: string
}

export interface CveRow {
  cveId: string
  published: string | null
  lastModified: string | null
  vulnStatus: string | null
  description: string | null
  cvssVersion: string | null
  baseScore: number | null
  baseSeverity: string | null
  vectorString: string | null
  cwes: string[]
  refs: { url: string; tags?: string[] }[]
  kevDateAdded: string | null
  kevDueDate: string | null
  kevName: string | null
  kevAction: string | null
}

const MAX_REFS = 50

/** ISO 8601 → MySQL DATETIME text ('YYYY-MM-DD HH:MM:SS'), or null. */
function sqlDateTime(s: string | undefined): string | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}/.test(s)) return null
  return s.replace('T', ' ').slice(0, 19)
}

function sqlDate(s: string | undefined): string | null {
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null
}

// Preferred CVSS metric order: v3.1 is what most DoD tooling reports.
const METRIC_ORDER = ['cvssMetricV31', 'cvssMetricV40', 'cvssMetricV30', 'cvssMetricV2']

export function toCveRow(item: unknown): CveRow | null {
  const c = (item as { cve?: NvdCve })?.cve
  if (!c?.id || !/^CVE-\d{4}-\d{4,7}$/.test(c.id)) return null

  let cvss: CvssEntry | undefined
  for (const k of METRIC_ORDER) {
    const list = c.metrics?.[k]
    if (list?.length) {
      cvss = list.find((m) => m.type === 'Primary') ?? list[0]
      break
    }
  }
  const data = cvss?.cvssData
  const severity = (data?.baseSeverity ?? cvss?.baseSeverity ?? null)?.toUpperCase() ?? null

  const cwes = new Set<string>()
  for (const w of c.weaknesses ?? []) {
    for (const d of w.description ?? []) if (d.value && /^CWE-\d+$/.test(d.value)) cwes.add(d.value)
  }

  return {
    cveId: c.id,
    published: sqlDateTime(c.published),
    lastModified: sqlDateTime(c.lastModified),
    vulnStatus: c.vulnStatus?.slice(0, 64) ?? null,
    description: (c.descriptions?.find((d) => d.lang === 'en') ?? c.descriptions?.[0])?.value ?? null,
    cvssVersion: data?.version?.slice(0, 8) ?? null,
    baseScore: typeof data?.baseScore === 'number' ? data.baseScore : null,
    baseSeverity: severity?.slice(0, 16) ?? null,
    vectorString: data?.vectorString?.slice(0, 255) ?? null,
    cwes: [...cwes],
    refs: (c.references ?? [])
      .filter((r) => r.url)
      .slice(0, MAX_REFS)
      .map((r) => (r.tags?.length ? { url: r.url!, tags: r.tags } : { url: r.url! })),
    kevDateAdded: sqlDate(c.cisaExploitAdd),
    kevDueDate: sqlDate(c.cisaActionDue),
    kevName: c.cisaVulnerabilityName?.slice(0, 512) ?? null,
    kevAction: c.cisaRequiredAction ?? null
  }
}

// ---------------------------------------------------------------------------
// Upsert
// ---------------------------------------------------------------------------

const COLS = [
  'cveId',
  'published',
  'vulnStatus',
  'description',
  'cvssVersion',
  'baseScore',
  'baseSeverity',
  'vectorString',
  'cwes',
  'refs',
  'kevDateAdded',
  'kevDueDate',
  'kevName',
  'kevAction',
  'lastModified'
] as const

// Overwrite only with equal-or-newer data. lastModified must be assigned last:
// MySQL evaluates the assignments left to right.
const NEWER = 'lastModified IS NULL OR VALUES(lastModified) >= lastModified'
const UPSERT_SQL =
  `INSERT INTO cve (${COLS.join(', ')}) VALUES ? ON DUPLICATE KEY UPDATE ` +
  COLS.filter((c) => c !== 'cveId')
    .map((c) => `${c} = IF(${NEWER}, VALUES(${c}), ${c})`)
    .join(', ')

export async function upsertCves(rows: CveRow[]): Promise<void> {
  if (rows.length === 0) return
  const values = rows.map((r) => [
    r.cveId,
    r.published,
    r.vulnStatus,
    r.description,
    r.cvssVersion,
    r.baseScore,
    r.baseSeverity,
    r.vectorString,
    JSON.stringify(r.cwes),
    JSON.stringify(r.refs),
    r.kevDateAdded,
    r.kevDueDate,
    r.kevName,
    r.kevAction,
    r.lastModified
  ])
  await pool.query(UPSERT_SQL, [values])
}

// ---------------------------------------------------------------------------
// Feed import
// ---------------------------------------------------------------------------

export interface NvdFeedResult {
  /** SHA-256 (hex, upper-case) of the uncompressed JSON, as in NVD .meta files. */
  sha256: string
  cves: number
  rejected: number
  kev: number
}

const BATCH = 500

/**
 * Import one feed from a byte stream (gzip or plain JSON, detected by the
 * gzip magic bytes). Optionally checks the uncompressed SHA-256 against the
 * value from the feed's .meta file.
 */
export async function importNvdFeed(
  input: Readable,
  opts: { expectSha256?: string; onProgress?: (n: number) => void } = {}
): Promise<NvdFeedResult> {
  const hash = createHash('sha256')
  const decoder = new StringDecoder('utf8')
  const scanner = new NvdItemStream()
  const result: NvdFeedResult = { sha256: '', cves: 0, rejected: 0, kev: 0 }
  let batch: CveRow[] = []

  const flush = async () => {
    const rows = batch
    batch = []
    await upsertCves(rows)
    opts.onProgress?.(result.cves)
  }

  const handle = async (items: unknown[]) => {
    for (const item of items) {
      const row = toCveRow(item)
      if (!row) continue
      result.cves++
      if (row.vulnStatus === 'Rejected') result.rejected++
      if (row.kevDateAdded) result.kev++
      batch.push(row)
      if (batch.length >= BATCH) await flush()
    }
  }

  // Peek at the first chunk to decide whether to gunzip.
  const it = input[Symbol.asyncIterator]()
  const first = await it.next()
  if (first.done) throw new Error('NVD feed is empty')
  const firstBuf = Buffer.from(first.value as Buffer)
  const gz = firstBuf[0] === 0x1f && firstBuf[1] === 0x8b

  async function* raw(): AsyncGenerator<Buffer> {
    yield firstBuf
    for (;;) {
      const n = await it.next()
      if (n.done) return
      yield Buffer.from(n.value as Buffer)
    }
  }

  let source: AsyncIterable<Buffer> = raw()
  if (gz) {
    const gunzip = createGunzip()
    ;(async () => {
      try {
        for await (const b of raw()) if (!gunzip.write(b)) await new Promise((r) => gunzip.once('drain', r))
        gunzip.end()
      } catch (e) {
        gunzip.destroy(e as Error)
      }
    })()
    source = gunzip
  }

  for await (const buf of source) {
    hash.update(buf)
    await handle(scanner.push(decoder.write(buf)))
  }
  await handle(scanner.push(decoder.end()))
  await flush()

  result.sha256 = hash.digest('hex').toUpperCase()
  if (opts.expectSha256 && opts.expectSha256.toUpperCase() !== result.sha256) {
    throw new Error(`NVD feed checksum mismatch (expected ${opts.expectSha256}, got ${result.sha256})`)
  }
  if (!scanner.sawArray) throw new Error('Not an NVD CVE JSON 2.0 feed (no "vulnerabilities" array)')
  return result
}

/** Parse an NVD .meta file ("key:value" lines) into a lower-cased-key map. */
export function parseNvdMeta(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return out
}
