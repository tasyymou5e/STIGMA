// CVE identifier helpers.

/** CVE-YYYY-NNNN (4+ digit sequence), case-insensitive in source text. */
const CVE_RE = /\bCVE-(\d{4})-(\d{4,7})\b/gi

/** Unique, upper-cased CVE IDs found in free text, in first-seen order. */
export function extractCveIds(text: string | null | undefined): string[] {
  if (!text) return []
  const seen = new Set<string>()
  for (const m of text.matchAll(CVE_RE)) {
    const year = Number(m[1])
    if (year < 1999 || year > 2100) continue
    seen.add(`CVE-${m[1]}-${m[2]}`)
  }
  return [...seen]
}

/** True for a well-formed CVE ID. */
export function isCveId(s: string): boolean {
  return /^CVE-\d{4}-\d{4,7}$/.test(s)
}
