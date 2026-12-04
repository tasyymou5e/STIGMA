/**
 * Library updates: CVE ID extraction, NVD feed parsing and import, STIG
 * compilation zip walking, revision ordering, and online-fetch helpers.
 * The DB pool is mocked; queries are recorded for assertions.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'

const { poolQuery, connQuery } = vi.hoisted(() => ({
  poolQuery: vi.fn(),
  connQuery: vi.fn()
}))

vi.mock('../src/db/pool.js', () => {
  const conn = {
    config: { namedPlaceholders: false },
    query: connQuery,
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn()
  }
  return { pool: { query: poolQuery, getConnection: vi.fn().mockResolvedValue(conn) } }
})

import { extractCveIds, isCveId } from '../src/library/cveIds.js'
import { NvdItemStream, toCveRow, importNvdFeed, parseNvdMeta } from '../src/library/nvd.js'
import { isManualXccdf, manualXccdfFilesFromBuffer, importXccdfEntries } from '../src/library/stigCompilation.js'
import { isNewerRevision } from '../src/engine/importBenchmark.js'
import {
  findCompilationLinks,
  pickNewestCompilation,
  compilationDateKey,
  isAllowedStigUrl,
  nvdFeedName,
  nvdFeedsToCheck
} from '../src/library/updates.js'

beforeEach(() => {
  poolQuery.mockReset().mockResolvedValue([[], {}])
  connQuery.mockReset().mockResolvedValue([[], {}])
})

// ---------------------------------------------------------------------------
describe('extractCveIds', () => {
  it('finds unique, upper-cased IDs in first-seen order', () => {
    const text = 'See cve-2021-44228 and CVE-2014-0160; also CVE-2021-44228 again (CVE-2023-1234567).'
    expect(extractCveIds(text)).toEqual(['CVE-2021-44228', 'CVE-2014-0160', 'CVE-2023-1234567'])
  })
  it('ignores malformed IDs and implausible years', () => {
    expect(extractCveIds('CVE-21-1234 CVE-2021-123 XCVE-2021-1234 CVE-1980-1234')).toEqual([])
    expect(extractCveIds(null)).toEqual([])
  })
  it('isCveId', () => {
    expect(isCveId('CVE-2024-3094')).toBe(true)
    expect(isCveId('cve-2024-3094')).toBe(false)
    expect(isCveId('CVE-2024-30')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
const nvdItem = (id: string, extra: Record<string, unknown> = {}) => ({
  cve: {
    id,
    published: '2024-03-29T17:15:21.150',
    lastModified: '2024-11-21T09:15:01.733',
    vulnStatus: 'Analyzed',
    descriptions: [
      { lang: 'es', value: 'Descripción' },
      { lang: 'en', value: `Desc of ${id} with "quotes", braces {} and [brackets] \\ backslash` }
    ],
    metrics: {
      cvssMetricV2: [
        {
          type: 'Primary',
          baseSeverity: 'HIGH',
          cvssData: { version: '2.0', baseScore: 7.5, vectorString: 'AV:N/AC:L/Au:N/C:P/I:P/A:P' }
        }
      ],
      cvssMetricV31: [
        {
          type: 'Secondary',
          cvssData: { version: '3.1', baseScore: 9.0, baseSeverity: 'CRITICAL', vectorString: 'X' }
        },
        {
          type: 'Primary',
          cvssData: {
            version: '3.1',
            baseScore: 10.0,
            baseSeverity: 'CRITICAL',
            vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H'
          }
        }
      ]
    },
    weaknesses: [
      {
        description: [
          { lang: 'en', value: 'CWE-506' },
          { lang: 'en', value: 'NVD-CWE-Other' }
        ]
      }
    ],
    references: [{ url: 'https://example.org/a', tags: ['Third Party Advisory'] }, { url: 'https://example.org/b' }],
    ...extra
  }
})

const feedJson = (items: unknown[]) =>
  JSON.stringify(
    {
      resultsPerPage: items.length,
      format: 'NVD_CVE',
      version: '2.0',
      timestamp: '2024-12-01T00:00:00.000',
      vulnerabilities: items
    },
    null,
    2
  )

describe('NvdItemStream', () => {
  it('extracts each vulnerabilities[] element, however the text is chunked', () => {
    const items = [nvdItem('CVE-2024-0001'), nvdItem('CVE-2024-0002'), nvdItem('CVE-2024-0003')]
    const text = feedJson(items)
    for (const size of [1, 7, 64, 100_000]) {
      const s = new NvdItemStream()
      const got: unknown[] = []
      for (let i = 0; i < text.length; i += size) got.push(...s.push(text.slice(i, i + size)))
      expect(got).toEqual(items)
      expect(s.sawArray).toBe(true)
    }
  })
  it('ignores arrays under other keys', () => {
    const s = new NvdItemStream()
    const got = s.push(JSON.stringify({ other: [{ a: 1 }], vulnerabilities: [{ cve: { id: 'CVE-2020-0001' } }] }))
    expect(got).toEqual([{ cve: { id: 'CVE-2020-0001' } }])
  })
  it('reports no array for non-NVD JSON', () => {
    const s = new NvdItemStream()
    expect(s.push('{"CVE_Items":[{"x":1}]}')).toEqual([])
    expect(s.sawArray).toBe(false)
  })
})

describe('toCveRow', () => {
  it('maps the fields STIGMA keeps, preferring the primary CVSS 3.1 metric', () => {
    const row = toCveRow(
      nvdItem('CVE-2024-3094', {
        cisaExploitAdd: '2024-04-01',
        cisaActionDue: '2024-04-22',
        cisaRequiredAction: 'Apply mitigations',
        cisaVulnerabilityName: 'XZ Utils Backdoor'
      })
    )!
    expect(row).toMatchObject({
      cveId: 'CVE-2024-3094',
      published: '2024-03-29 17:15:21',
      lastModified: '2024-11-21 09:15:01',
      cvssVersion: '3.1',
      baseScore: 10,
      baseSeverity: 'CRITICAL',
      cwes: ['CWE-506'],
      kevDateAdded: '2024-04-01',
      kevDueDate: '2024-04-22',
      kevName: 'XZ Utils Backdoor'
    })
    expect(row.description).toMatch(/^Desc of CVE-2024-3094/)
    expect(row.refs).toEqual([
      { url: 'https://example.org/a', tags: ['Third Party Advisory'] },
      { url: 'https://example.org/b' }
    ])
  })
  it('falls back to CVSS v2 severity outside cvssData', () => {
    const row = toCveRow({
      cve: {
        id: 'CVE-2005-0001',
        metrics: {
          cvssMetricV2: [{ type: 'Primary', baseSeverity: 'medium', cvssData: { version: '2.0', baseScore: 5 } }]
        }
      }
    })!
    expect(row).toMatchObject({ cvssVersion: '2.0', baseScore: 5, baseSeverity: 'MEDIUM', kevDateAdded: null })
  })
  it('rejects items without a valid id', () => {
    expect(toCveRow({ cve: { id: 'nope' } })).toBeNull()
    expect(toCveRow({})).toBeNull()
  })
})

describe('importNvdFeed', () => {
  const items = Array.from({ length: 1203 }, (_, i) =>
    nvdItem(`CVE-2024-${String(10000 + i)}`, i % 100 === 0 ? { cisaExploitAdd: '2024-05-01' } : {})
  )
  const json = feedJson(items)
  const sha = createHash('sha256').update(json).digest('hex').toUpperCase()

  it('loads a gzipped feed in batches and returns the uncompressed SHA-256', async () => {
    const r = await importNvdFeed(Readable.from([gzipSync(json)]), { expectSha256: sha.toLowerCase() })
    expect(r).toEqual({ sha256: sha, cves: 1203, rejected: 0, kev: 13 })
    expect(poolQuery).toHaveBeenCalledTimes(3) // 500 + 500 + 203
    const [sql, [values]] = poolQuery.mock.calls[0]!
    expect(sql).toMatch(/^INSERT INTO cve .* ON DUPLICATE KEY UPDATE/)
    // lastModified is assigned last so the other IF()s compare against the old value.
    expect(
      String(sql).endsWith(
        'lastModified = IF(lastModified IS NULL OR VALUES(lastModified) >= lastModified, VALUES(lastModified), lastModified)'
      )
    ).toBe(true)
    expect(values).toHaveLength(500)
  })
  it('loads a plain JSON feed delivered in small chunks', async () => {
    const buf = Buffer.from(json)
    const chunks = Array.from({ length: Math.ceil(buf.length / 333) }, (_, i) => buf.subarray(i * 333, (i + 1) * 333))
    const r = await importNvdFeed(Readable.from(chunks))
    expect(r.cves).toBe(1203)
    expect(r.sha256).toBe(sha)
  })
  it('fails on a checksum mismatch', async () => {
    await expect(importNvdFeed(Readable.from([Buffer.from(json)]), { expectSha256: 'ABC' })).rejects.toThrow(
      /checksum mismatch/
    )
  })
  it('fails on JSON that is not an NVD 2.0 feed', async () => {
    await expect(importNvdFeed(Readable.from([Buffer.from('{"CVE_Items":[]}')]))).rejects.toThrow(/Not an NVD/)
  })
  it('parseNvdMeta', () => {
    expect(parseNvdMeta('lastModifiedDate:2024-12-01T03:00:01-05:00\r\nsize:123\r\nsha256:ABCDEF\r\n')).toEqual({
      lastmodifieddate: '2024-12-01T03:00:01-05:00',
      size: '123',
      sha256: 'ABCDEF'
    })
  })
})

// ---------------------------------------------------------------------------
const xccdf = (id: string, version: string, release: string, extraText = '') => `<?xml version="1.0" encoding="utf-8"?>
<Benchmark id="xccdf_org.stig_benchmark_${id}" xmlns="http://checklists.nist.gov/xccdf/1.1">
  <status date="2025-01-25">accepted</status>
  <title>${id} STIG</title>
  <plain-text id="release-info">Release: ${release} Benchmark Date: 25 Jan 2025</plain-text>
  <version>${version}</version>
  <Group id="xccdf_org.stig_group_V-1">
    <title>V-1</title>
    <Rule id="xccdf_org.stig_rule_SV-1r1_rule" severity="high" weight="10.0">
      <version>VER-001</version>
      <title>Patch it</title>
      <description>&lt;VulnDiscussion&gt;Vulnerable to CVE-2021-44228. ${extraText}&lt;/VulnDiscussion&gt;</description>
      <ident system="http://cyber.mil/cci">CCI-000001</ident>
      <fixtext fixref="F-1">Upgrade past CVE-2021-45046.</fixtext>
      <check system="C-1"><check-content>Check.</check-content></check>
    </Rule>
  </Group>
</Benchmark>`

async function zipOf(files: Record<string, string | Buffer>): Promise<Buffer> {
  const z = new JSZip()
  for (const [name, content] of Object.entries(files)) z.file(name, content)
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

describe('STIG compilation zips', () => {
  it('isManualXccdf', () => {
    expect(isManualXccdf('U_MS_Windows_11_V2R2_STIG/U_MS_Windows_11_STIG_V2R2_Manual-xccdf.xml')).toBe(true)
    expect(isManualXccdf('U_MS_Windows_11_V2R2_SCAP_1-3_Benchmark-xccdf.xml')).toBe(false)
    expect(isManualXccdf('__MACOSX/._U_X_Manual-xccdf.xml')).toBe(false)
    expect(isManualXccdf('readme.xml')).toBe(false)
  })

  it('walks nested zips and skips SCAP benchmarks and __MACOSX', async () => {
    const inner1 = await zipOf({
      'U_A_V1R2_STIG/U_A_STIG_V1R2_Manual-xccdf.xml': xccdf('A', '1', '2'),
      'U_A_V1R2_STIG/U_A_STIG_V1R2.pdf': Buffer.from('%PDF')
    })
    const inner2 = await zipOf({ 'U_B_V3R1_Manual-xccdf.xml': xccdf('B', '3', '1') })
    const scap = await zipOf({ 'U_B_V3R1_SCAP_Benchmark-xccdf.xml': '<x/>' })
    const outer = await zipOf({
      'U_SRG-STIG_Library_October_2025/U_A_V1R2_STIG.zip': inner1,
      'U_SRG-STIG_Library_October_2025/U_B_V3R1_STIG.zip': inner2,
      'U_SRG-STIG_Library_October_2025/U_B_V3R1_SCAP.zip': scap,
      '__MACOSX/U_SRG-STIG_Library_October_2025/._U_B_V3R1_STIG.zip': Buffer.from('junk')
    })
    const found: string[] = []
    for await (const e of manualXccdfFilesFromBuffer(outer)) found.push(e.path)
    expect(found.sort()).toEqual([
      'U_SRG-STIG_Library_October_2025/U_A_V1R2_STIG.zip > U_A_V1R2_STIG/U_A_STIG_V1R2_Manual-xccdf.xml',
      'U_SRG-STIG_Library_October_2025/U_B_V3R1_STIG.zip > U_B_V3R1_Manual-xccdf.xml'
    ])
  })

  it('imports each benchmark, links rule CVEs, and keeps going after a bad file', async () => {
    const outer = await zipOf({
      'U_A_Manual-xccdf.xml': xccdf('A', '1', '2'),
      'U_Bad_Manual-xccdf.xml': '<not-a-benchmark/>',
      'U_C_Manual-xccdf.xml': xccdf('C', '1', '1')
    })
    const s = await importXccdfEntries(manualXccdfFilesFromBuffer(outer))
    expect(s).toMatchObject({ found: 3, imported: 2, failed: 1, skippedExisting: 0, cveLinks: 4 })
    expect(s.errors[0]!.path).toBe('U_Bad_Manual-xccdf.xml')
    const linkCalls = connQuery.mock.calls.filter(([sql]) => /INTO rule_cve/.test(String(sql)))
    expect(linkCalls).toHaveLength(2)
    expect(linkCalls[0]![1][0]).toEqual([
      ['SV-1r1_rule', 'CVE-2021-44228'],
      ['SV-1r1_rule', 'CVE-2021-45046']
    ])
  })

  it('skips revisions already in the library', async () => {
    poolQuery.mockImplementation(async (sql: string) =>
      /FROM revision WHERE revId/.test(sql) ? [[{ x: 1 }], {}] : [[], {}]
    )
    const s = await importXccdfEntries(
      manualXccdfFilesFromBuffer(await zipOf({ 'U_A_Manual-xccdf.xml': xccdf('A', '1', '2') }))
    )
    expect(s).toMatchObject({ found: 1, imported: 0, skippedExisting: 1 })
    expect(connQuery.mock.calls.some(([sql]) => /INSERT INTO rule \(/.test(String(sql)))).toBe(false)
  })

  it('does not make an older revision current', async () => {
    connQuery.mockImplementation(async (sql: string) =>
      /FROM current_rev/.test(sql) ? [[{ version: 2, release: '1' }], {}] : [[], {}]
    )
    const s = await importXccdfEntries(
      manualXccdfFilesFromBuffer(await zipOf({ 'U_A_Manual-xccdf.xml': xccdf('A', '1', '9') }))
    )
    expect(s).toMatchObject({ imported: 1, notMadeCurrent: 1 })
    expect(connQuery.mock.calls.some(([sql]) => /INSERT INTO current_rev/.test(String(sql)))).toBe(false)
  })
})

describe('isNewerRevision', () => {
  it('compares version, then release numerically', () => {
    expect(isNewerRevision(2, '1', 1, '9')).toBe(true)
    expect(isNewerRevision(1, '10', 1, '9')).toBe(true)
    expect(isNewerRevision(1, '9', 1, '10')).toBe(false)
    expect(isNewerRevision(1, '2', 1, '2')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
describe('online fetch helpers', () => {
  it('only allows https cyber.mil URLs', () => {
    expect(
      isAllowedStigUrl('https://dl.dod.cyber.mil/wp-content/uploads/stigs/zip/U_SRG-STIG_Library_October_2025.zip')
    ).toBe(true)
    expect(isAllowedStigUrl('https://cyber.mil/x.zip')).toBe(true)
    expect(isAllowedStigUrl('http://dl.dod.cyber.mil/x.zip')).toBe(false)
    expect(isAllowedStigUrl('https://cyber.mil.evil.example/x.zip')).toBe(false)
    expect(isAllowedStigUrl('https://evilcyber.mil/x.zip')).toBe(false)
    expect(isAllowedStigUrl('not a url')).toBe(false)
  })

  it('finds compilation links and picks the newest', () => {
    const html = `
      <a href="https://dl.dod.cyber.mil/wp-content/uploads/stigs/zip/U_SRG-STIG_Library_July_2025.zip">July</a>
      <a href='/wp-content/uploads/stigs/zip/U_SRG-STIG_Library_October_2025.zip'>Oct</a>
      <a href="https://evil.example/U_SRG-STIG_Library_December_2099.zip">bad</a>
      <a href="https://dl.dod.cyber.mil/other.zip">other</a>`
    const links = findCompilationLinks(html, 'https://public.cyber.mil/stigs/compilations/')
    expect(links).toEqual([
      'https://dl.dod.cyber.mil/wp-content/uploads/stigs/zip/U_SRG-STIG_Library_July_2025.zip',
      'https://public.cyber.mil/wp-content/uploads/stigs/zip/U_SRG-STIG_Library_October_2025.zip'
    ])
    expect(pickNewestCompilation(links)).toMatch(/October_2025/)
    expect(compilationDateKey('U_SRG-STIG_Library_January_2026.zip')).toBe(202601)
    expect(pickNewestCompilation([])).toBeNull()
  })

  it('nvdFeedName', () => {
    expect(nvdFeedName('nvdcve-2.0-2024.json.gz')).toBe('2024')
    expect(nvdFeedName('C:/x/nvdcve-2.0-modified.json')).toBe('modified')
    expect(nvdFeedName('cves.json')).toBeNull()
  })

  it('loads every year after a long gap, else only the modified feed', () => {
    const now = new Date('2026-12-04T00:00:00Z')
    expect(nvdFeedsToCheck(new Date('2026-12-01T00:00:00Z'), now)).toEqual(['modified'])
    const all = nvdFeedsToCheck(null, now)
    expect(all[0]).toBe('2002')
    expect(all.at(-2)).toBe('2026')
    expect(all.at(-1)).toBe('modified')
    expect(nvdFeedsToCheck(new Date('2026-11-20T00:00:00Z'), now)).toHaveLength(all.length)
  })
})
