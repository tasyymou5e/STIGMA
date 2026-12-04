<script setup lang="ts">
// Admin: keep the STIG library and the NVD CVE library current.
// Uploads always work (air-gapped installs); online checks need LIBRARY_ONLINE_UPDATES.
import { computed, onMounted, onUnmounted, ref } from 'vue'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import Tag from 'primevue/tag'
import Button from 'primevue/button'
import Card from 'primevue/card'
import Toast from 'primevue/toast'
import { useToast } from 'primevue/usetoast'
import { apiGet, apiPost, apiUpload } from '../../api/raw'

interface LibraryRun {
  runId: number
  source: 'stig-compilation' | 'nvd' | 'cve-links'
  trigger: string
  status: 'running' | 'completed' | 'skipped' | 'failed'
  startedBy: string | null
  startedAt: string
  finishedAt: string | null
  message: string | null
  summary: unknown
}

interface LibraryState {
  config: {
    onlineUpdates: boolean
    schedule: string | null
    nvdFeedBase: string
    stigCompilationUrl: string
    uploadMaxMb: number
    running: string[]
  }
  feeds: { feedKey: string; version: string | null; importedAt: string }[]
  stats: { cves: number; kev: number; citedCves: number; citingRules: number; newestModified: string | null }
  runs: LibraryRun[]
}

const toast = useToast()
const state = ref<LibraryState | null>(null)
const loading = ref(true)
const error = ref('')
const busy = ref<Record<string, boolean>>({})
const expandedRuns = ref<Record<string, boolean>>({})

const stigInput = ref<HTMLInputElement | null>(null)
const nvdInput = ref<HTMLInputElement | null>(null)

let timer: ReturnType<typeof setTimeout> | null = null

async function load(quiet = false) {
  if (!quiet) loading.value = true
  try {
    state.value = await apiGet<LibraryState>('/library/updates', { limit: 50 })
    error.value = ''
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    loading.value = false
    schedulePoll()
  }
}

const anyRunning = computed(
  () => !!state.value && (state.value.config.running.length > 0 || state.value.runs.some((r) => r.status === 'running'))
)

function schedulePoll() {
  if (timer) clearTimeout(timer)
  timer = anyRunning.value ? setTimeout(() => load(true), 4000) : null
}

onMounted(() => load())
onUnmounted(() => {
  if (timer) clearTimeout(timer)
})

async function act(key: string, fn: () => Promise<unknown>, success: (r: any) => string) {
  if (busy.value[key]) return
  busy.value = { ...busy.value, [key]: true }
  try {
    const r = await fn()
    toast.add({ severity: 'success', summary: 'Started', detail: success(r), life: 5000 })
  } catch (e) {
    toast.add({ severity: 'error', summary: 'Failed', detail: (e as Error).message, life: 10000 })
  } finally {
    busy.value = { ...busy.value, [key]: false }
    load(true)
  }
}

function onStigFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  act(
    'stig',
    () => apiUpload<{ runId: number }>('/library/updates/stig-compilation', [file]),
    (r) => `Importing ${file.name} (run ${r.runId})`
  )
}

function onNvdFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return
  act(
    'nvd',
    () => apiUpload<{ runId: number }>('/library/updates/nvd', files),
    (r) => `Loading ${files.length} NVD feed file(s) (run ${r.runId})`
  )
}

function checkOnline(source: 'all' | 'stig' | 'nvd') {
  act(
    `check-${source}`,
    () =>
      apiPost<{ stig: { runId?: number; error?: string }; nvd: { runId?: number; error?: string } }>(
        '/library/updates/check',
        { source }
      ),
    (r) => {
      const parts: string[] = []
      if (r.stig?.runId) parts.push(`STIG check run ${r.stig.runId}`)
      if (r.stig?.error) parts.push(`STIG: ${r.stig.error}`)
      if (r.nvd?.runId) parts.push(`NVD check run ${r.nvd.runId}`)
      if (r.nvd?.error) parts.push(`NVD: ${r.nvd.error}`)
      return parts.join(' · ') || 'Check started'
    }
  )
}

function relink() {
  act(
    'relink',
    () => apiPost<{ runId: number }>('/library/updates/relink'),
    (r) => `Rescanning rules (run ${r.runId})`
  )
}

const sourceLabel: Record<string, string> = {
  'stig-compilation': 'STIG library',
  nvd: 'NVD CVE feeds',
  'cve-links': 'CVE links'
}
const statusTag: Record<string, 'info' | 'success' | 'secondary' | 'danger'> = {
  running: 'info',
  completed: 'success',
  skipped: 'secondary',
  failed: 'danger'
}

const fmt = (s: string | null | undefined) => (s ? new Date(s).toLocaleString() : '—')
const fmtNum = (n: number | undefined) => (n ?? 0).toLocaleString()

function duration(r: LibraryRun): string {
  const end = r.finishedAt ? new Date(r.finishedAt).getTime() : Date.now()
  const sec = Math.max(0, Math.round((end - new Date(r.startedAt).getTime()) / 1000))
  return sec < 90 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`
}

function summaryText(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') {
    try {
      return JSON.stringify(JSON.parse(v), null, 2)
    } catch {
      return v
    }
  }
  return JSON.stringify(v, null, 2)
}

const isRunning = (source: string) => state.value?.config.running.includes(source) ?? false
</script>

<template>
  <section class="library-updates">
    <Toast />
    <div class="head">
      <h2 style="margin: 0">Library Updates</h2>
      <Button icon="pi pi-refresh" text size="small" :loading="loading" aria-label="Refresh" @click="load()" />
    </div>
    <p class="muted" style="margin-top: 0.25rem">
      Load the DoD STIG library compilation and the NVD CVE data feeds. Uploads work without internet access. CVE IDs
      cited by STIG rules are linked to the CVE library automatically.
    </p>

    <p v-if="error" class="error">{{ error }}</p>

    <template v-if="state">
      <div class="stats">
        <div class="stat">
          <div class="stat-n">{{ fmtNum(state.stats.cves) }}</div>
          <div class="stat-l">CVEs loaded</div>
        </div>
        <div class="stat">
          <div class="stat-n">{{ fmtNum(state.stats.kev) }}</div>
          <div class="stat-l">Known exploited</div>
        </div>
        <div class="stat">
          <div class="stat-n">{{ fmtNum(state.stats.citedCves) }}</div>
          <div class="stat-l">CVEs cited by STIGs</div>
        </div>
        <div class="stat">
          <div class="stat-n">{{ fmtNum(state.stats.citingRules) }}</div>
          <div class="stat-l">Rules citing CVEs</div>
        </div>
        <div class="stat">
          <div class="stat-n small">
            {{ state.stats.newestModified ? state.stats.newestModified.slice(0, 10) : '—' }}
          </div>
          <div class="stat-l">Newest NVD change</div>
        </div>
      </div>

      <div class="cards">
        <Card>
          <template #title>DoD STIG library</template>
          <template #content>
            <p class="muted">
              Upload the quarterly SRG-STIG library compilation (U_SRG-STIG_Library_*.zip) or any zip of STIG packages.
              Revisions already loaded are skipped.
            </p>
            <div class="actions">
              <Button
                label="Upload compilation .zip"
                icon="pi pi-upload"
                size="small"
                :loading="busy.stig"
                :disabled="isRunning('stig-compilation')"
                @click="stigInput?.click()"
              />
              <Button
                label="Check online"
                icon="pi pi-cloud-download"
                size="small"
                severity="secondary"
                :loading="busy['check-stig']"
                :disabled="!state.config.onlineUpdates || isRunning('stig-compilation')"
                @click="checkOnline('stig')"
              />
            </div>
            <input ref="stigInput" type="file" accept=".zip" style="display: none" @change="onStigFile" />
          </template>
        </Card>

        <Card>
          <template #title>NVD CVE data feeds</template>
          <template #content>
            <p class="muted">
              Upload NVD JSON 2.0 feed files (nvdcve-2.0-&lt;year&gt;.json.gz, then nvdcve-2.0-modified.json.gz for
              recent changes). Several files can be chosen at once.
            </p>
            <div class="actions">
              <Button
                label="Upload feed files"
                icon="pi pi-upload"
                size="small"
                :loading="busy.nvd"
                :disabled="isRunning('nvd')"
                @click="nvdInput?.click()"
              />
              <Button
                label="Check online"
                icon="pi pi-cloud-download"
                size="small"
                severity="secondary"
                :loading="busy['check-nvd']"
                :disabled="!state.config.onlineUpdates || isRunning('nvd')"
                @click="checkOnline('nvd')"
              />
            </div>
            <input ref="nvdInput" type="file" accept=".gz,.json" multiple style="display: none" @change="onNvdFiles" />
          </template>
        </Card>

        <Card>
          <template #title>Online updates</template>
          <template #content>
            <template v-if="state.config.onlineUpdates">
              <p>
                <Tag severity="success" value="On" />
                <span v-if="state.config.schedule">
                  Scheduled check: <code>{{ state.config.schedule }}</code> (engine time)</span
                >
              </p>
              <p class="muted small">
                STIGs: <code>{{ state.config.stigCompilationUrl }}</code><br />
                NVD: <code>{{ state.config.nvdFeedBase }}</code>
              </p>
            </template>
            <p v-else class="muted">
              <Tag severity="secondary" value="Off" />
              The engine does not reach the internet. Set <code>LIBRARY_ONLINE_UPDATES=true</code> (and optionally
              <code>LIBRARY_UPDATE_CRON</code>) to check cyber.mil and NVD on a schedule.
            </p>
            <div class="actions">
              <Button
                label="Check all now"
                icon="pi pi-sync"
                size="small"
                severity="secondary"
                :loading="busy['check-all']"
                :disabled="!state.config.onlineUpdates"
                @click="checkOnline('all')"
              />
              <Button
                label="Rescan CVE links"
                icon="pi pi-link"
                size="small"
                severity="secondary"
                text
                :loading="busy.relink"
                :disabled="isRunning('cve-links')"
                @click="relink"
                title="Scan every loaded STIG rule for CVE IDs again"
              />
            </div>
            <p class="muted small">Upload limit: {{ state.config.uploadMaxMb.toLocaleString() }} MB per file.</p>
          </template>
        </Card>
      </div>

      <h3>Run history</h3>
      <DataTable :value="state.runs" v-model:expandedRows="expandedRuns" dataKey="runId" size="small" stripedRows>
        <template #empty><span class="muted">No updates have run yet.</span></template>
        <Column expander style="width: 3rem" />
        <Column field="runId" header="Run" style="width: 4rem" />
        <Column header="Source" style="width: 9rem">
          <template #body="{ data }">{{ sourceLabel[data.source] ?? data.source }}</template>
        </Column>
        <Column header="Status" style="width: 7rem">
          <template #body="{ data }">
            <Tag
              :severity="statusTag[data.status] ?? 'secondary'"
              :value="data.status"
              :icon="data.status === 'running' ? 'pi pi-spin pi-spinner' : undefined"
            />
          </template>
        </Column>
        <Column header="Trigger" style="width: 9rem">
          <template #body="{ data }"
            >{{ data.trigger }}<span v-if="data.startedBy" class="muted"> · {{ data.startedBy }}</span></template
          >
        </Column>
        <Column header="Started" style="width: 11rem">
          <template #body="{ data }">{{ fmt(data.startedAt) }}</template>
        </Column>
        <Column header="Took" style="width: 5rem">
          <template #body="{ data }">{{ duration(data) }}</template>
        </Column>
        <Column field="message" header="Result" />
        <template #expansion="{ data }">
          <pre class="summary">{{ summaryText(data.summary) || 'No details.' }}</pre>
        </template>
      </DataTable>

      <template v-if="state.feeds.length">
        <h3>Loaded versions</h3>
        <DataTable :value="state.feeds" dataKey="feedKey" size="small" stripedRows>
          <Column field="feedKey" header="Feed" style="width: 16rem" />
          <Column header="Version / checksum">
            <template #body="{ data }"
              ><span class="mono small">{{ data.version ?? '—' }}</span></template
            >
          </Column>
          <Column header="Loaded" style="width: 12rem">
            <template #body="{ data }">{{ fmt(data.importedAt) }}</template>
          </Column>
        </DataTable>
      </template>
    </template>
  </section>
</template>

<style scoped>
.head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.muted {
  color: var(--p-text-muted-color, #8b949e);
}
.error {
  color: var(--p-red-400, #ff6369);
}
.small {
  font-size: 0.82rem;
}
.mono {
  font-family: monospace;
  word-break: break-all;
}
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin: 1rem 0;
}
.stat {
  min-width: 9rem;
  padding: 0.6rem 0.9rem;
  border: 1px solid var(--p-surface-300, #333);
  border-radius: 6px;
}
.stat-n {
  font-size: 1.4rem;
  font-weight: 700;
}
.stat-n.small {
  font-size: 1.1rem;
}
.stat-l {
  font-size: 0.78rem;
  color: var(--p-text-muted-color, #8b949e);
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
  gap: 1rem;
  margin-bottom: 1.5rem;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin: 0.5rem 0;
}
.summary {
  white-space: pre-wrap;
  font-size: 0.8rem;
  margin: 0;
  padding: 0.5rem 1rem;
  max-height: 24rem;
  overflow: auto;
}
code {
  font-size: 0.82rem;
}
</style>
