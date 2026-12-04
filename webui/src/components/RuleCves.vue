<script setup lang="ts">
// CVEs cited by a STIG rule, as chips linking to the CVE library.
// Renders nothing when the rule cites no CVEs.
import { ref, watch } from 'vue'
import { getRuleCves, cvssTag, type RuleCve } from '../api/cves'

const props = withDefaults(defineProps<{ ruleId: string | null | undefined; label?: string; showEmpty?: boolean }>(), {
  label: 'CVEs',
  showEmpty: false
})

const cves = ref<RuleCve[]>([])
const loaded = ref(false)

watch(
  () => props.ruleId,
  async (id) => {
    cves.value = []
    loaded.value = false
    if (!id) return
    try {
      const list = await getRuleCves(id)
      if (props.ruleId === id) cves.value = list
    } catch {
      // The CVE list is an extra: leave it out when it cannot load.
    } finally {
      if (props.ruleId === id) loaded.value = true
    }
  },
  { immediate: true }
)

function tip(c: RuleCve): string {
  if (!c.inLibrary) return 'Not in the loaded NVD data'
  const score =
    c.baseScore != null ? `CVSS ${c.cvssVersion ?? ''} ${c.baseScore} ${c.baseSeverity ?? ''}`.trim() : 'No CVSS score'
  return `${score}${c.kevDateAdded ? ' · Known exploited' : ''}\n${(c.description ?? '').slice(0, 300)}`
}
</script>

<template>
  <div v-if="cves.length" class="rule-cves">
    <div class="rule-cves-label">{{ label }}</div>
    <div class="rule-cves-list">
      <RouterLink
        v-for="c in cves"
        :key="c.cveId"
        :to="{ name: 'cve-detail', params: { cveId: c.cveId } }"
        class="cve-chip"
        :class="[`sev-${cvssTag(c.baseSeverity)}`, { missing: !c.inLibrary }]"
        :title="tip(c)"
      >
        {{ c.cveId }}
        <span v-if="c.baseScore != null" class="score">{{ c.baseScore.toFixed(1) }}</span>
        <span v-if="c.kevDateAdded" class="kev">KEV</span>
      </RouterLink>
    </div>
  </div>
  <div v-else-if="showEmpty && loaded" class="rule-cves-none">This rule cites no CVEs.</div>
</template>

<style scoped>
.rule-cves-label {
  font-weight: 700;
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--p-text-muted-color, #8b949e);
  margin-bottom: 0.25rem;
}
.rule-cves-none {
  color: var(--p-text-muted-color, #8b949e);
  font-size: 0.85rem;
}
.rule-cves-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.cve-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  font-family: monospace;
  font-size: 0.82rem;
  padding: 0.15rem 0.45rem;
  border-radius: 4px;
  border: 1px solid var(--p-surface-400, #555);
  color: inherit;
  text-decoration: none;
}
.cve-chip:hover {
  text-decoration: underline;
}
.cve-chip.missing {
  border-style: dashed;
  opacity: 0.75;
}
.score {
  font-weight: 700;
}
.sev-contrast {
  border-color: #a40e26;
}
.sev-contrast .score {
  color: #ff6b81;
}
.sev-danger {
  border-color: var(--p-red-500, #e5484d);
}
.sev-danger .score {
  color: var(--p-red-400, #ff6369);
}
.sev-warn {
  border-color: var(--p-orange-500, #f59e0b);
}
.sev-warn .score {
  color: var(--p-orange-400, #fbbf24);
}
.sev-info {
  border-color: var(--p-sky-500, #0ea5e9);
}
.sev-info .score {
  color: var(--p-sky-400, #38bdf8);
}
.kev {
  font-size: 0.7rem;
  font-weight: 700;
  padding: 0 0.25rem;
  border-radius: 3px;
  background: var(--p-red-600, #c62a2f);
  color: #fff;
}
</style>
