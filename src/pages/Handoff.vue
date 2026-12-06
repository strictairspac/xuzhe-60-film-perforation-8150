<script setup lang="ts">
import { computed, ref } from 'vue'
import { exportHandoff } from '../core/exports'
import { meta, rowTime } from '../core/workspace'
import { useWorkspace, workspace } from '../store'
import ResultPanel from '../components/ResultPanel.vue'
import SectionHead from '../components/SectionHead.vue'
import BoxCounter from '../components/BoxCounter.vue'

const app = useWorkspace()
const selected = ref('')
const note = ref('')
const error = ref('')
const run = computed(() => app.state.runs.find(row => row.id === selected.value) ?? app.state.runs[0])
const signed = computed(() => app.state.handoffs.find(item => item.runId === run.value?.id))
function choose(id: string) {
  selected.value = id
  note.value = ''
  error.value = ''
}
</script>

<template>
  <main>
    <SectionHead :title="meta.modules[3]" hint="凭已签的齿孔复核单领取原片：同组孔心共用一盒，整单齐套才到柜台取片，并发交片同一盒只给一张单，归还按借据幂等。" />

    <BoxCounter />

    <section class="panel cert-section" aria-labelledby="cert-title">
      <div class="actions cert-section-head">
        <h2 id="cert-title">齿孔复核单签发与凭证</h2>
        <StatusPill :tone="signed ? 'good' : 'neutral'">{{ signed ? '当前快照已签发' : '演算快照待签发' }}</StatusPill>
      </div>
      <p class="cert-intro">领片台账中的复核单为已签凭证；这里仍可对片段量测的演算快照由复核员签发齿孔复核单，并导出 JSON 交接凭证。</p>
      <div v-if="run" class="work-grid cert-grid">
        <div class="result-stack">
          <section class="panel"><h2>演算历史</h2><div class="run-list">
            <button v-for="row in app.state.runs" :key="row.id" class="run-choice" :aria-pressed="run.id === row.id" @click="choose(row.id)">
              <strong>{{ row.scenario }}</strong><small>{{ rowTime(row.at) }} · {{ row.inputs.length }} 条输入</small>
            </button>
          </div></section>
          <section class="panel">
            <div class="actions"><h2>交接凭证</h2><StatusPill :tone="signed ? 'good' : 'neutral'">{{ signed ? '已签发' : '待签发' }}</StatusPill></div>
            <p v-if="signed" class="signed-note">{{ signed.note }}<br /><small>{{ rowTime(signed.at) }}</small></p>
            <label v-else class="field"><span>交接说明</span><textarea v-model="note" rows="3" :disabled="app.state.role !== 'reviewer'" /></label>
            <div class="actions action-row">
              <AppButton v-if="!signed" primary :disabled="app.state.role !== 'reviewer'" @click="error = workspace.sign(run.id, note)">{{ meta.handoff }}</AppButton>
              <AppButton :disabled="!signed || app.state.role === 'reader'" @click="exportHandoff(run, signed)">导出凭证</AppButton>
            </div>
            <p v-if="error" class="feedback" role="alert">{{ error }}</p>
            <p v-if="!signed && app.state.role !== 'reviewer'">请切换到复核员签发。</p>
          </section>
        </div>
        <ResultPanel :result="run.result" />
      </div>
      <section v-else class="empty">暂无演算结果。<RouterLink class="app-link" to="/workbench">前往{{ meta.modules[2] }}</RouterLink></section>
    </section>
  </main>
</template>

<style scoped>
.cert-section { margin-top: 24px; }
.cert-section-head { justify-content: space-between; }
.cert-section-head h2 { margin-bottom: 0; }
.cert-intro { margin: 10px 0 18px; max-width: 88ch; }
.cert-grid { margin-top: 0; }
</style>
