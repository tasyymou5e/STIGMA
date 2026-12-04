// Entity handling shared by the XML parsers (CKL, XCCDF, STIG benchmarks).
//
// fast-xml-parser counts every entity it expands, including the five built-in
// ones (&lt; &gt; &amp; &quot; &apos;), against maxTotalExpansions (1000 by
// default). Large Evaluate-STIG checklists hold far more escaped markup than
// that in FINDING_DETAILS, so they failed to import. The limit exists to stop
// "billion laughs" style expansion of entities declared in a DOCTYPE. STIG
// content never declares entities, so documents that do are rejected outright
// and the count limit is lifted: built-in entities only ever shrink the text.
import type { X2jOptions } from 'fast-xml-parser'

export const xmlEntityOptions: Pick<X2jOptions, 'processEntities'> = {
  processEntities: {
    enabled: true,
    maxTotalExpansions: Number.MAX_SAFE_INTEGER,
    // Unchanged defaults; they only apply to DOCTYPE entities, which are refused.
    maxExpandedLength: 100_000,
    maxEntityCount: 1000
  }
}

/** Throws when the document declares its own entities (<!ENTITY ...> in a DOCTYPE). */
export function assertNoEntityDeclarations(xml: string): void {
  if (/<!ENTITY\b/i.test(xml)) {
    throw new Error('XML documents that declare entities (<!ENTITY>) are not accepted')
  }
}
