<script setup lang="ts">
// Searchable CVE library (NVD data loaded through Library Updates).
import { onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DataTable, { type DataTablePageEvent } from 'primevue/datatable'
import Column from 'primevue/column'
import Tag from 'primevue/tag'
import Select from 'primevue/select'
import InputText from 'primevue/inputtext'
import Checkbox from 'primevue/checkbox'
import Button from 'primevue/button'
import { apiGet } from '../../api/raw'
import { cvssTag, type CveListItem } from '../../api/cves'

const route = useRoute()
const router = useRouter()

const q = ref(String(route.query.q ?? ''))
const severity = ref(String(route.query.severity ?? ''))
const kev = ref(route.query.kev === 'true')
const cited = ref(route.query.cited === 'true')
const rows = ref(50)
const first = ref(Number(route.query.offset ?? 0) || 0)

const items = ref<CveListItem[]>([])
const total = ref(0)
const loading = ref(false)
const error = ref('')

const severities = [
  { label: 'Any severity', value: '' },
  { label: 'Critical', value: 'CRITICAL' },
  { label: 'High', value: 'HIGH' },
  { label: 'Medium', value: 'MEDIUM' },
  { label: 'Low', value: 'LOW' },
  { label: 'None', value: 'NONE' }
]

async function load() {
  loading.value = true
  error.value = ''
  try {
    const res = await apiGet<{ total: number; items: CveListItem[] }>('/cves', {
      q: q.value.trim() || undefined,
      severity: severity.value || undefined,
      kev: kev.value || undefined,
      cited: cited.value || undefined,
      limit: rows.value,
      offset: first.value
    })
    items.value = res.items
    total.value = res.total
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    loading.value = false
  }
  router.replace({
    query: {
      ...(q.value.trim() ? { q: q.value.trim() } : {}),
      ...(severity.value ? { severity: severity.value } : {}),
      ...(kev.value ? { kev: 'true' } : {}),
      ...(cited.value ? { cited: 'true' } : {}),
      ...(first.value ? { offset: String(first.value) } : {})
    }
  })
}

function search() {
  first.value = 0
  load()
}

function onPage(e: DataTablePageEvent) {
  first.value = e.first
  rows.value = e.rows
  load()
}

watch([severity, kev, cited], search)
onMounted(load)

function open(cveId: string) {
  router.push({ name: 'cve-detail', params: { cveId } })
}

const fmtDate = (s: string | null) => (s ? s.slice(0, 10) : '')
</script>

<template>
  <section class="cve-library">
    <h2 style="margin: 0 0 0.25rem">CVE Library</h2>
    <p class="muted" style="margin: 0 0 1rem">
      CVE records from the NVD data feeds. Search by CVE ID (or its start), CWE ID such as CWE-79, or words in the
      description.
    </p>

    <form class="filters" @submit.prevent="search">
      <InputText v-model="q" placeholder="CVE-2024-…, CWE-79 or keywords" style="min-width: 22rem" />
      <Button type="submit" label="Search" icon="pi pi-search" size="small" />
      <Select
        v-model="severity"
        :options="severities"
        optionLabel="label"
        optionValue="value"
        style="min-width: 10rem"
      />
      <label class="check"><Checkbox v-model="kev" binary /> Known exploited (KEV)</label>
      <label class="check"><Checkbox v-model="cited" binary /> Cited by a STIG</label>
    </form>

    <p v-if="error" class="error">{{ error }}</p>

    <DataTable
      :value="items"
      :loading="loading"
      lazy
      paginator
      :rows="rows"
      :first="first"
      :totalRecords="total"
      :rowsPerPageOptions="[25, 50, 100, 200]"
      dataKey="cveId"
      size="small"
      stripedRows
      rowHover
      style="cursor: pointer"
      @page="onPage"
      @row-click="(e) => open((e.data as CveListItem).cveId)"
    >
      <template #empty>
        <span class="muted"
          >No CVEs found. If the library is empty, an administrator can load NVD feeds under Administration → Library
          Updates.</span
        >
      </template>
      <Column header="CVE" style="width: 11rem">
        <template #body="{ data }">
          <RouterLink :to="{ name: 'cve-detail', params: { cveId: data.cveId } }" class="mono" @click.stop>{{
            data.cveId
          }}</RouterLink>
        </template>
      </Column>
      <Column header="CVSS" style="width: 8rem">
        <template #body="{ data }">
          <Tag
            v-if="data.baseScore != null"
            :severity="cvssTag(data.baseSeverity)"
            :value="`${data.baseScore.toFixed(1)} ${data.baseSeverity ?? ''}`"
          />
          <span v-else class="muted">—</span>
        </template>
      </Column>
      <Column header="Description">
        <template #body="{ data }">
          <span class="desc">{{ data.description }}</span>
        </template>
      </Column>
      <Column header="Published" style="width: 7rem">
        <template #body="{ data }">{{ fmtDate(data.published) }}</template>
      </Column>
      <Column header="KEV" style="width: 4rem">
        <template #body="{ data }">
          <Tag
            v-if="data.kevDateAdded"
            severity="danger"
            value="KEV"
            :title="`Added to CISA KEV ${data.kevDateAdded}`"
          />
        </template>
      </Column>
      <Column header="STIG rules" style="width: 6rem; text-align: right">
        <template #body="{ data }">{{ data.ruleCount || '' }}</template>
      </Column>
    </DataTable>
  </section>
</template>

<style scoped>
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  margin-bottom: 0.75rem;
}
.check {
  display: inline-flex;
  gap: 0.35rem;
  align-items: center;
  font-size: 0.9rem;
}
.muted {
  color: var(--p-text-muted-color, #8b949e);
}
.error {
  color: var(--p-red-400, #ff6369);
}
.mono {
  font-family: monospace;
}
.desc {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>
