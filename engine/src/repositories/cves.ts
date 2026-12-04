// CVE library (NVD) and STIG rule → CVE links.
import type { RowDataPacket } from 'mysql2'
import { pool } from '../db/pool.js'

export interface CveListItem {
  cveId: string
  published: string | null
  lastModified: string | null
  vulnStatus: string | null
  description: string | null
  cvssVersion: string | null
  baseScore: number | null
  baseSeverity: string | null
  kevDateAdded: string | null
  ruleCount: number
}

export interface CveRecord extends CveListItem {
  vectorString: string | null
  cwes: string[]
  refs: { url: string; tags?: string[] }[]
  kevDueDate: string | null
  kevName: string | null
  kevAction: string | null
  rules: CveRuleLink[]
}

export interface CveRuleLink {
  ruleId: string
  benchmarkId: string | null
  stigTitle: string | null
  revisionStr: string | null
  groupId: string | null
  ruleVersion: string | null
  title: string | null
  severity: string | null
}

export interface CveListQuery {
  q?: string
  severity?: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE'
  kev?: boolean
  /** Only CVEs cited by at least one STIG rule. */
  cited?: boolean
  limit: number
  offset: number
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

const LIST_COLS = `c.cveId,
  DATE_FORMAT(c.published, '%Y-%m-%dT%H:%i:%sZ') AS published,
  DATE_FORMAT(c.lastModified, '%Y-%m-%dT%H:%i:%sZ') AS lastModified,
  c.vulnStatus, c.description, c.cvssVersion, CAST(c.baseScore AS DOUBLE) AS baseScore, c.baseSeverity,
  DATE_FORMAT(c.kevDateAdded, '%Y-%m-%d') AS kevDateAdded,
  (SELECT COUNT(DISTINCT rc.ruleId) FROM rule_cve rc WHERE rc.cveId = c.cveId) AS ruleCount`

export async function listCves(q: CveListQuery): Promise<{ total: number; items: CveListItem[] }> {
  const where: string[] = []
  const params: Record<string, string | number> = { limit: q.limit, offset: q.offset }
  const term = q.q?.trim()
  if (term) {
    if (/^cve-\d/i.test(term)) {
      where.push('c.cveId LIKE :idPrefix')
      params.idPrefix = `${escapeLike(term.toUpperCase())}%`
    } else if (/^cwe-\d+$/i.test(term)) {
      where.push('JSON_CONTAINS(c.cwes, JSON_QUOTE(:cwe))')
      params.cwe = term.toUpperCase()
    } else {
      where.push('c.description LIKE :text')
      params.text = `%${escapeLike(term)}%`
    }
  }
  if (q.severity) {
    where.push('c.baseSeverity = :severity')
    params.severity = q.severity
  }
  if (q.kev) where.push('c.kevDateAdded IS NOT NULL')
  if (q.cited) where.push('EXISTS (SELECT 1 FROM rule_cve rc WHERE rc.cveId = c.cveId)')
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''

  const [countRows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM cve c ${whereSql}`, params)
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT ${LIST_COLS} FROM cve c ${whereSql}
      ORDER BY c.published DESC, c.cveId DESC LIMIT :limit OFFSET :offset`,
    params
  )
  return {
    total: Number(countRows[0]?.n ?? 0),
    items: rows.map((r) => ({ ...(r as CveListItem), ruleCount: Number(r.ruleCount) }))
  }
}

/** Rules (in each STIG's current revision when possible) that cite cveId. */
async function rulesCiting(cveIds: string[]): Promise<Map<string, CveRuleLink[]>> {
  const out = new Map<string, CveRuleLink[]>()
  if (cveIds.length === 0) return out
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT rc.cveId, rc.ruleId, x.benchmarkId, x.stigTitle, x.revisionStr, x.groupId, x.ruleVersion, x.title, x.severity
       FROM rule_cve rc
       LEFT JOIN LATERAL (
         SELECT rev.benchmarkId, s.title AS stigTitle, CONCAT('V', rev.version, 'R', rev.release) AS revisionStr,
                r.groupId, r.ruleVersion, r.title, r.severity
           FROM rule r
           JOIN revision rev ON rev.revId = r.revId
           JOIN stig s ON s.benchmarkId = rev.benchmarkId
           LEFT JOIN current_rev cr ON cr.revId = r.revId
          WHERE r.ruleId = rc.ruleId
          ORDER BY (cr.revId IS NOT NULL) DESC, rev.version DESC, rev.release DESC
          LIMIT 1
       ) x ON TRUE
      WHERE rc.cveId IN (?)
      ORDER BY x.benchmarkId, rc.ruleId`,
    [cveIds]
  )
  for (const r of rows) {
    const { cveId, ...link } = r as CveRuleLink & { cveId: string }
    let list = out.get(cveId)
    if (!list) out.set(cveId, (list = []))
    list.push(link)
  }
  return out
}

function parseJson<T>(v: unknown, fallback: T): T {
  if (v == null) return fallback
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T
    } catch {
      return fallback
    }
  }
  return v as T
}

export async function getCve(cveId: string): Promise<CveRecord | null> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT ${LIST_COLS}, c.vectorString, c.cwes, c.refs,
            DATE_FORMAT(c.kevDueDate, '%Y-%m-%d') AS kevDueDate, c.kevName, c.kevAction
       FROM cve c WHERE c.cveId = ?`,
    [cveId]
  )
  const links = (await rulesCiting([cveId])).get(cveId) ?? []
  const r = rows[0]
  if (!r) {
    // Cited by a STIG but not in the loaded NVD data: still worth showing.
    if (links.length === 0) return null
    return {
      cveId,
      published: null,
      lastModified: null,
      vulnStatus: null,
      description: null,
      cvssVersion: null,
      baseScore: null,
      baseSeverity: null,
      kevDateAdded: null,
      ruleCount: new Set(links.map((l) => l.ruleId)).size,
      vectorString: null,
      cwes: [],
      refs: [],
      kevDueDate: null,
      kevName: null,
      kevAction: null,
      rules: links
    }
  }
  return {
    ...(r as CveRecord),
    ruleCount: Number(r.ruleCount),
    cwes: parseJson<string[]>(r.cwes, []),
    refs: parseJson<{ url: string; tags?: string[] }[]>(r.refs, []),
    rules: links
  }
}

/** CVEs cited by one STIG rule, with NVD details when loaded. */
export async function listCvesForRule(ruleId: string): Promise<(CveListItem & { inLibrary: boolean })[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT rc.cveId,
            DATE_FORMAT(c.published, '%Y-%m-%dT%H:%i:%sZ') AS published,
            DATE_FORMAT(c.lastModified, '%Y-%m-%dT%H:%i:%sZ') AS lastModified,
            c.vulnStatus, c.description, c.cvssVersion, CAST(c.baseScore AS DOUBLE) AS baseScore, c.baseSeverity,
            DATE_FORMAT(c.kevDateAdded, '%Y-%m-%d') AS kevDateAdded,
            (c.cveId IS NOT NULL) AS inLibrary
       FROM rule_cve rc
       LEFT JOIN cve c ON c.cveId = rc.cveId
      WHERE rc.ruleId = ?
      ORDER BY c.baseScore DESC, rc.cveId`,
    [ruleId]
  )
  return rows.map((r) => ({ ...(r as CveListItem), ruleCount: 1, inLibrary: Boolean(r.inLibrary) }))
}

export async function cveLibraryStats(): Promise<Record<string, number | string | null>> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT (SELECT COUNT(*) FROM cve) AS cves,
            (SELECT COUNT(*) FROM cve WHERE kevDateAdded IS NOT NULL) AS kev,
            (SELECT COUNT(DISTINCT cveId) FROM rule_cve) AS citedCves,
            (SELECT COUNT(DISTINCT ruleId) FROM rule_cve) AS citingRules,
            (SELECT DATE_FORMAT(MAX(lastModified), '%Y-%m-%dT%H:%i:%sZ') FROM cve) AS newestModified`
  )
  const r = rows[0] ?? {}
  return {
    cves: Number(r.cves ?? 0),
    kev: Number(r.kev ?? 0),
    citedCves: Number(r.citedCves ?? 0),
    citingRules: Number(r.citingRules ?? 0),
    newestModified: (r.newestModified as string | null) ?? null
  }
}
