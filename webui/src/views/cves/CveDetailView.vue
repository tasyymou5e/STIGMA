<script setup lang="ts">
// One CVE: NVD details plus the STIG rules that cite it.
import { computed, ref, watch } from 'vue'
import Tag from 'primevue/tag'
import Button from 'primevue/button'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import { apiGet } from '../../api/raw'
import { cvssTag, cweUrl, type CveRecord } from '../../api/cves'
import { severityTag } from '../../util/chips'
import type { Severity } from '../../api/types'

const props = defineProps<{ cveId: string }>()

const cve = ref<CveRecord | null>(null)
const loading = ref(true)
const error = ref('')

watch(
  () => props.cveId,
  async (id) => {
    loading.value = true
    error.value = ''
    cve.value = null
    try {
      cve.value = await apiGet<CveRecord>(`/cves/${encodeURIComponent(id)}`)
    } catch (e) {
      error.value = (e as Error).message
    } finally {
      loading.value = false
    }
  },
  { immediate: true }
)

const inLibrary = computed(() => !!cve.value && (cve.value.lastModified != null || cve.value.description != null))
const nvdUrl = computed(() => `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(props.cveId)}`)
const cveOrgUrl = computed(() => `https://www.cve.org/CVERecord?id=${encodeURIComponent(props.cveId)}`)
const fmtDate = (s: string | null) => (s ? s.slice(0, 10) : '—')

/** Only http(s) reference links are rendered as links. */
const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : null)
</script>

<template>
  <section class="cve-detail">
    <div style="margin-bottom: 0.5rem">
      <RouterLink :to="{ name: 'cves' }"><i class="pi pi-arrow-left" /> CVE Library</RouterLink>
    </div>

    <p v-if="loading" class="muted">Loading…</p>
    <p v-else-if="error" class="error">{{ error }}</p>

    <template v-else-if="cve">
      <div class="head">
        <h2 class="mono" style="margin: 0">{{ cve.cveId }}</h2>
        <Tag
          v-if="cve.baseScore != null"
          :severity="cvssTag(cve.baseSeverity)"
          :value="`CVSS ${cve.cvssVersion ?? ''} ${cve.baseScore.toFixed(1)} ${cve.baseSeverity ?? ''}`"
        />
        <Tag v-if="cve.kevDateAdded" severity="danger" value="Known exploited (CISA KEV)" />
        <Tag v-if="cve.vulnStatus" severity="secondary" :value="cve.vulnStatus" />
        <span style="flex: 1" />
        <a :href="nvdUrl" target="_blank" rel="noopener noreferrer"
          ><Button label="NVD" icon="pi pi-external-link" size="small" text
        /></a>
        <a :href="cveOrgUrl" target="_blank" rel="noopener noreferrer"
          ><Button label="CVE.org" icon="pi pi-external-link" size="small" text
        /></a>
      </div>

      <p v-if="!inLibrary" class="notice">
        A STIG cites this CVE, but it is not in the loaded NVD data. Load newer NVD feeds under Library Updates, or open
        it on NVD.
      </p>

      <div class="grid">
        <div v-if="cve.description" class="block wide">
          <div class="label">Description</div>
          <div class="text">{{ cve.description }}</div>
        </div>

        <div class="block">
          <div class="label">Published</div>
          <div>{{ fmtDate(cve.published) }}</div>
        </div>
        <div class="block">
          <div class="label">Last modified</div>
          <div>{{ fmtDate(cve.lastModified) }}</div>
        </div>
        <div v-if="cve.vectorString" class="block wide">
          <div class="label">CVSS vector</div>
          <div class="mono">{{ cve.vectorString }}</div>
        </div>

        <div v-if="cve.cwes.length" class="block wide">
          <div class="label">Weaknesses (CWE)</div>
          <div class="chips">
            <template v-for="w in cve.cwes" :key="w">
              <a v-if="cweUrl(w)" :href="cweUrl(w)!" target="_blank" rel="noopener noreferrer" class="chip mono">{{
                w
              }}</a>
              <span v-else class="chip mono">{{ w }}</span>
            </template>
          </div>
        </div>

        <div v-if="cve.kevDateAdded" class="block wide kev">
          <div class="label">CISA Known Exploited Vulnerability</div>
          <div v-if="cve.kevName">
            <strong>{{ cve.kevName }}</strong>
          </div>
          <div>
            Added {{ cve.kevDateAdded }}<template v-if="cve.kevDueDate"> · due {{ cve.kevDueDate }}</template>
          </div>
          <div v-if="cve.kevAction" class="text">{{ cve.kevAction }}</div>
        </div>
      </div>

      <h3>STIG rules citing this CVE ({{ cve.rules.length }})</h3>
      <DataTable v-if="cve.rules.length" :value="cve.rules" size="small" stripedRows dataKey="ruleId">
        <Column header="STIG">
          <template #body="{ data }">
            <RouterLink
              v-if="data.benchmarkId"
              :to="{ name: 'stig-detail', params: { benchmarkId: data.benchmarkId } }"
            >
              {{ data.stigTitle ?? data.benchmarkId }}
            </RouterLink>
            <span v-else class="muted">Rule no longer loaded</span>
            <span v-if="data.revisionStr" class="muted"> ({{ data.revisionStr }})</span>
          </template>
        </Column>
        <Column field="ruleVersion" header="STIG ID" style="width: 10rem" />
        <Column field="groupId" header="Group" style="width: 7rem" />
        <Column field="ruleId" header="Rule ID" style="width: 13rem; font-family: monospace; font-size: 0.8rem" />
        <Column header="CAT" style="width: 6rem">
          <template #body="{ data }">
            <Tag
              v-if="data.severity"
              :severity="severityTag(data.severity as Severity).severity"
              :value="severityTag(data.severity as Severity).label"
            />
          </template>
        </Column>
        <Column field="title" header="Rule title" />
      </DataTable>
      <p v-else class="muted">No loaded STIG rule cites this CVE.</p>

      <template v-if="cve.refs.length">
        <h3>References</h3>
        <ul class="refs">
          <li v-for="r in cve.refs" :key="r.url">
            <a v-if="safeUrl(r.url)" :href="safeUrl(r.url)!" target="_blank" rel="noopener noreferrer">{{ r.url }}</a>
            <span v-else>{{ r.url }}</span>
            <Tag v-for="t in r.tags ?? []" :key="t" severity="secondary" :value="t" class="ref-tag" />
          </li>
        </ul>
      </template>
    </template>
  </section>
</template>

<style scoped>
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 1rem;
}
.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem 2rem;
  max-width: 1000px;
  margin-bottom: 1.5rem;
}
.wide {
  grid-column: 1 / -1;
}
.label {
  font-weight: 700;
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--p-text-muted-color, #8b949e);
  margin-bottom: 0.25rem;
}
.text {
  white-space: pre-wrap;
  line-height: 1.5;
}
.mono {
  font-family: monospace;
}
.muted {
  color: var(--p-text-muted-color, #8b949e);
}
.error {
  color: var(--p-red-400, #ff6369);
}
.notice {
  border-left: 3px solid var(--p-orange-500, #f59e0b);
  padding: 0.4rem 0.75rem;
}
.kev {
  border-left: 3px solid var(--p-red-500, #e5484d);
  padding-left: 0.75rem;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.chip {
  font-size: 0.82rem;
  padding: 0.15rem 0.45rem;
  border-radius: 4px;
  border: 1px solid var(--p-surface-400, #555);
  text-decoration: none;
  color: inherit;
}
.refs {
  padding-left: 1.2rem;
  line-height: 1.7;
  word-break: break-all;
}
.ref-tag {
  margin-left: 0.35rem;
  font-size: 0.7rem;
}
</style>
