// Import a DISA SRG/STIG library compilation (U_SRG-STIG_Library_*.zip) or any
// zip of STIG packages into the STIG library.
//
// The compilation is a zip of per-STIG zips, each holding a *_Manual-xccdf.xml
// (plus PDFs, SCAP content, etc.). We walk nested zips (up to MAX_DEPTH) and
// import every manual XCCDF benchmark. Revisions already in the library are
// left alone, and an older revision never replaces a newer current one.
import * as unzipper from 'unzipper'
import type { CentralDirectory } from 'unzipper'
import { importBenchmark, type ImportBenchmarkResult } from '../engine/importBenchmark.js'

const MAX_DEPTH = 4
/** Nested zips and XML files are read into memory; refuse anything larger. */
const MAX_ENTRY_BYTES = 256 * 1024 * 1024
const MAX_ERRORS_KEPT = 50

export interface XccdfEntry {
  /** Path inside the outer zip, nested zips joined with ' > '. */
  path: string
  xml: string
}

/** Manual XCCDF benchmarks (not SCAP benchmarks or result files). */
export function isManualXccdf(name: string): boolean {
  const base = name.split('/').pop() ?? name
  return /xccdf\.xml$/i.test(base) && !/benchmark/i.test(base) && !base.startsWith('._')
}

async function* walk(dir: CentralDirectory, prefix: string, depth: number): AsyncGenerator<XccdfEntry> {
  for (const f of dir.files) {
    if (f.type !== 'File') continue
    const where = prefix ? `${prefix} > ${f.path}` : f.path
    if (f.path.includes('__MACOSX/')) continue
    if (/\.zip$/i.test(f.path)) {
      if (depth >= MAX_DEPTH) continue
      if (f.uncompressedSize > MAX_ENTRY_BYTES) continue
      const inner = await unzipper.Open.buffer(await f.buffer())
      yield* walk(inner, where, depth + 1)
    } else if (isManualXccdf(f.path)) {
      if (f.uncompressedSize > MAX_ENTRY_BYTES) continue
      yield { path: where, xml: (await f.buffer()).toString('utf8') }
    }
  }
}

/** Every manual XCCDF benchmark in a zip file on disk, walking nested zips. */
export async function* manualXccdfFiles(zipPath: string): AsyncGenerator<XccdfEntry> {
  yield* walk(await unzipper.Open.file(zipPath), '', 0)
}

/** Same as manualXccdfFiles, for a zip already in memory. */
export async function* manualXccdfFilesFromBuffer(zip: Buffer): AsyncGenerator<XccdfEntry> {
  yield* walk(await unzipper.Open.buffer(zip), '', 0)
}

export interface CompilationSummary {
  found: number
  imported: number
  skippedExisting: number
  /** Imported, but an equal-or-newer revision stays current. */
  notMadeCurrent: number
  failed: number
  cveLinks: number
  errors: { path: string; error: string }[]
  benchmarks: { benchmarkId: string; revisionStr: string; status: 'imported' | 'skipped' | 'older' }[]
}

export async function importXccdfEntries(
  entries: AsyncIterable<XccdfEntry>,
  onProgress?: (s: CompilationSummary) => void
): Promise<CompilationSummary> {
  const s: CompilationSummary = {
    found: 0,
    imported: 0,
    skippedExisting: 0,
    notMadeCurrent: 0,
    failed: 0,
    cveLinks: 0,
    errors: [],
    benchmarks: []
  }
  for await (const e of entries) {
    s.found++
    let r: ImportBenchmarkResult
    try {
      r = await importBenchmark(e.xml, { skipExisting: true })
    } catch (err) {
      s.failed++
      if (s.errors.length < MAX_ERRORS_KEPT) s.errors.push({ path: e.path, error: (err as Error).message })
      continue
    }
    if (r.skipped) {
      s.skippedExisting++
      s.benchmarks.push({ benchmarkId: r.benchmarkId, revisionStr: r.revisionStr, status: 'skipped' })
    } else {
      s.imported++
      s.cveLinks += r.cveCount ?? 0
      if (r.madeCurrent === false) s.notMadeCurrent++
      s.benchmarks.push({
        benchmarkId: r.benchmarkId,
        revisionStr: r.revisionStr,
        status: r.madeCurrent === false ? 'older' : 'imported'
      })
    }
    if (onProgress && s.found % 25 === 0) onProgress(s)
  }
  return s
}

export function importStigCompilation(
  zipPath: string,
  onProgress?: (s: CompilationSummary) => void
): Promise<CompilationSummary> {
  return importXccdfEntries(manualXccdfFiles(zipPath), onProgress)
}
