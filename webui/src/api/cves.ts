// CVE library + library update types (engine routes in routes/library.ts).
import { apiGet } from './raw'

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

export interface CveRecord extends CveListItem {
  vectorString: string | null
  cwes: string[]
  refs: { url: string; tags?: string[] }[]
  kevDueDate: string | null
  kevName: string | null
  kevAction: string | null
  rules: CveRuleLink[]
}

export type RuleCve = CveListItem & { inLibrary: boolean }

type TagSeverity = 'success' | 'info' | 'warn' | 'danger' | 'secondary' | 'contrast'

export function cvssTag(sev: string | null | undefined): TagSeverity {
  switch ((sev ?? '').toUpperCase()) {
    case 'CRITICAL':
      return 'contrast'
    case 'HIGH':
      return 'danger'
    case 'MEDIUM':
      return 'warn'
    case 'LOW':
      return 'info'
    default:
      return 'secondary'
  }
}

export function cweUrl(cwe: string): string | null {
  const m = /^CWE-(\d+)$/i.exec(cwe)
  return m ? `https://cwe.mitre.org/data/definitions/${m[1]}.html` : null
}

// Rule CVE lists are small and asked for repeatedly as rows open: cache them.
const ruleCache = new Map<string, Promise<RuleCve[]>>()

export function getRuleCves(ruleId: string): Promise<RuleCve[]> {
  let p = ruleCache.get(ruleId)
  if (!p) {
    p = apiGet<RuleCve[]>(`/stigs/rule/${encodeURIComponent(ruleId)}/cves`)
    p.catch(() => ruleCache.delete(ruleId))
    ruleCache.set(ruleId, p)
  }
  return p
}
