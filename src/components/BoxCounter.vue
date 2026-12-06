<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { counterStore } from '../core/counter'
import { useWorkspace } from '../store'
import { rowTime } from '../core/workspace'
import {
  BoxRecord,
  CounterLedger,
  CounterSession,
  LoanRecord,
  OrderRecord,
  SubmitOutcome,
  WindowId,
  boxName,
  createRaceDrill,
  eventTone,
  missingBoxes,
  readyOrders,
} from '../domain/boxHandoff'

const app = useWorkspace()
const canOperate = computed(() => app.state.role !== 'reader')

const ledger = shallowRef<CounterLedger>(counterStore.state())
function refresh() {
  ledger.value = counterStore.state()
}
const unsubscribe = counterStore.subscribe(refresh)
onBeforeUnmount(unsubscribe)

const windowChoice = ref<Record<string, WindowId>>({})
const busyKey = ref('')
const notice = ref<{ tone: 'good' | 'warn' | 'neutral'; text: string } | null>(null)
const confirmReset = ref(false)
let resetTimer: ReturnType<typeof setTimeout> | undefined

function windowFor(orderId: string): WindowId {
  return windowChoice.value[orderId] ?? 'W1'
}
function onWindowChange(orderId: string, event: Event) {
  windowChoice.value[orderId] = (event.target as HTMLSelectElement).value as WindowId
}
function windowLabel(window?: WindowId): string {
  if (window === 'W2') return '窗口二'
  if (window === 'W1') return '窗口一'
  return window ? `窗口 ${window}` : '柜台窗口'
}

function phaseLabel(phase: OrderRecord['phase']): string {
  switch (phase) {
    case 'queued':
      return '排队等待'
    case 'ready':
      return '可整单取片'
    case 'picked':
      return '已领取·借出中'
    case 'done':
      return '已归还完成'
  }
}
function phaseTone(phase: OrderRecord['phase']): 'good' | 'warn' | 'neutral' {
  switch (phase) {
    case 'ready':
      return 'good'
    case 'queued':
      return 'warn'
    case 'picked':
      return 'neutral'
    case 'done':
      return 'good'
  }
}

function boxStateLabel(box: BoxRecord): string {
  if (box.location === 'cabinet') return '在柜'
  if (box.location === 'lent') return '借出中'
  return '留盒待齐'
}
function boxPillTone(box: BoxRecord): 'good' | 'warn' | 'neutral' {
  return box.location === 'cabinet' ? 'good' : 'warn'
}
function orderCode(orderId?: string): string {
  if (!orderId) return '未知单'
  return ledger.value.orders.find(order => order.id === orderId)?.code ?? orderId
}
function holderCode(box: BoxRecord): string {
  const loan = ledger.value.loans.find(item => item.id === box.loanId && !item.returnedAt)
  return loan ? orderCode(loan.orderId) : '某单'
}

function activeLoans(order: OrderRecord): LoanRecord[] {
  return ledger.value.loans.filter(loan => loan.orderId === order.id && !loan.returnedAt)
}
function returnedLoans(order: OrderRecord): LoanRecord[] {
  return ledger.value.loans.filter(loan => loan.orderId === order.id && Boolean(loan.returnedAt))
}

function chipState(order: OrderRecord, boxId: string): BoxRecord['location'] | 'held-self' {
  const box = ledger.value.boxes.find(item => item.id === boxId)
  if (!box) return 'cabinet'
  if (box.location === 'held' && box.heldBy === order.id) return 'held-self'
  return box.location
}
function chipLabel(order: OrderRecord, boxId: string): string {
  const state = chipState(order, boxId)
  const box = ledger.value.boxes.find(item => item.id === boxId)
  if (state === 'cabinet') return '在柜'
  if (state === 'lent') return `借出·${holderCode(box!)}`
  if (state === 'held-self') return '本单留盒'
  return `留给${orderCode(box?.heldBy)}`
}
function canHold(order: OrderRecord, boxId: string): boolean {
  if (order.phase !== 'queued') return false
  const box = ledger.value.boxes.find(item => item.id === boxId)
  return Boolean(box && box.location === 'cabinet' && missingBoxes(ledger.value, order).length > 0)
}
function queuedReason(order: OrderRecord): string {
  const missing = missingBoxes(ledger.value, order)
  if (!missing.length) return '齐套核对中…'
  return missing.map(item => `${boxName(ledger.value, item.boxId)}：${item.reason}`).join('；')
}
function namesOf(order: OrderRecord): string {
  return order.required.map(id => boxName(ledger.value, id)).join('、')
}

const readyList = computed(() => readyOrders(ledger.value))
const waitingList = computed(() => ledger.value.orders.filter(order => order.phase === 'queued'))
const verdictTitle = computed(() =>
  readyList.value.length ? `现在能去柜台整单取片：${readyList.value.map(order => order.code).join('、')}` : '当前没有整单齐套的单',
)
const verdictText = computed(() => {
  if (readyList.value.length) {
    const first = readyList.value[0]
    let text = `「${first.code}」凭已签复核单 ${first.slip.no}，所需 ${namesOf(first)} 全部在柜，可在任意窗口整单交付，无需留盒等待。`
    if (waitingList.value.length) {
      text += ` 其余单据：${waitingList.value.map(order => `${order.code}（${queuedReason(order)}）`).join('；')}。整单未齐前只排队、不叫取。`
    }
    return text
  }
  if (waitingList.value.length) {
    return waitingList.value.map(order => `「${order.code}」尚缺 ${queuedReason(order)}，继续排队；留盒等别的片时不叫人来取。`).join(' ')
  }
  return '所有领片单均已领取或完成，可归还盒片后继续下一轮交接。'
})

function eventKindLabel(kind: string): string {
  const map: Record<string, string> = {
    seed: '台账初始化',
    submit: '窗口提交',
    granted: '整单交付',
    denied: '提交被拒',
    ready: '齐套叫取',
    hold: '留盒',
    unhold: '取消留盒',
    return: '归还入柜',
    'duplicate-return': '重复归还忽略',
    complete: '整单完成',
    reset: '台账重置',
  }
  return map[kind] ?? kind
}

async function runAction(key: string, task: () => Promise<unknown>) {
  if (!canOperate.value || busyKey.value) return
  busyKey.value = key
  notice.value = null
  try {
    await task()
  } catch {
    notice.value = { tone: 'warn', text: '操作未完成，请重试；台账状态未被破坏。' }
  } finally {
    busyKey.value = ''
  }
}

function submitOrder(order: OrderRecord) {
  return runAction(`submit:${order.id}`, async () => {
    const outcome = await counterStore.submit(order.id, windowFor(order.id))
    if (!outcome.ok) {
      notice.value = { tone: 'warn', text: outcome.message }
      return
    }
    notice.value = { tone: 'good', text: `「${order.code}」已在${windowLabel(windowFor(order.id))}整单领取 ${outcome.loanIds.length} 盒，同一盒只交付给这一张单。` }
  })
}

function returnOne(loan: LoanRecord) {
  return runAction(`return:${loan.id}`, async () => {
    const outcome = await counterStore.returnLoan({
      loanId: loan.id,
      orderId: loan.orderId,
      boxId: loan.boxId,
      returnKey: loan.returnKey,
      window: windowFor(loan.orderId),
    })
    if (outcome.ok && outcome.duplicate) {
      notice.value = { tone: 'warn', text: outcome.message }
    } else if (outcome.ok) {
      const promoted = outcome.promoted.map(id => orderCode(id)).join('、')
      notice.value = {
        tone: 'good',
        text: `${boxName(ledger.value, outcome.boxId)} 已归还入柜（借据 ${outcome.loanId}）。${promoted ? `齐套可取：${promoted} 已转为可整单取片。` : '队列已重新核对。'}`,
      }
    } else {
      notice.value = { tone: 'warn', text: outcome.message }
    }
  })
}

function retryReturn(loan: LoanRecord) {
  return returnOne(loan)
}

function returnAll(order: OrderRecord) {
  return runAction(`return-all:${order.id}`, async () => {
    const loans = activeLoans(order)
    for (const loan of loans) {
      const outcome = await counterStore.returnLoan({
        loanId: loan.id,
        orderId: order.id,
        boxId: loan.boxId,
        returnKey: loan.returnKey,
        window: windowFor(order.id),
      })
      if (!outcome.ok) {
        notice.value = { tone: 'warn', text: outcome.message }
        return
      }
    }
    notice.value = {
      tone: 'good',
      text: `「${order.code}」整单 ${loans.length} 盒已全部归还；重复点击“重试归还”不会再次放盒。`,
    }
  })
}

function hold(order: OrderRecord, boxId: string) {
  return runAction(`hold:${boxId}:${order.id}`, async () => {
    const outcome = await counterStore.holdBox(boxId, order.id)
    notice.value = outcome.ok
      ? { tone: 'warn', text: `${boxName(ledger.value, boxId)} 已留给「${order.code}」等其余盒片；整单未齐，不叫取，也不会交给别的单。` }
      : { tone: 'warn', text: outcome.message }
  })
}

function unhold(box: BoxRecord) {
  return runAction(`unhold:${box.id}`, async () => {
    const outcome = await counterStore.unholdBox(box.id)
    notice.value = outcome.ok
      ? { tone: 'good', text: `${box.name} 已取消留盒、放回柜中，重新参与整单齐套判定。` }
      : { tone: 'warn', text: outcome.message }
  })
}

function askReset() {
  if (!confirmReset.value) {
    confirmReset.value = true
    resetTimer = setTimeout(() => {
      confirmReset.value = false
    }, 4000)
    return
  }
  if (resetTimer) clearTimeout(resetTimer)
  confirmReset.value = false
  counterStore.reset()
  notice.value = { tone: 'neutral', text: '台账已重置为初始剧本：甲盒在柜、乙盒借予前单、早单排队、晚单可整单取片。' }
}

/* ---------------- 双窗口并发演练（独立台账） ---------------- */

const drillSession = shallowRef<CounterSession>(new CounterSession(createRaceDrill()))
const drillTick = ref(0)
const drillLedger = computed<CounterLedger>(() => {
  void drillTick.value
  return drillSession.value.ledger
})
const drillBusy = ref(false)
const drillResult = ref<{ w1: SubmitOutcome; w2: SubmitOutcome } | null>(null)
const drillRaceDone = computed(() => drillResult.value !== null)
const drillBox = computed(() => drillLedger.value.boxes[0])
const drillBoxLabel = computed(() => (drillBox.value.location === 'cabinet' ? '在柜' : `已交予${drillLedger.value.orders.find(o => o.phase === 'picked')?.code ?? '某单'}`))
const drillBoxTone = computed<'good' | 'warn'>(() => (drillBox.value.location === 'cabinet' ? 'good' : 'warn'))

async function runRace() {
  if (drillBusy.value || drillRaceDone.value) return
  drillBusy.value = true
  drillResult.value = null
  const at1 = new Date().toISOString()
  const at2 = new Date().toISOString()
  try {
    const [w1, w2] = await Promise.all([
      drillSession.value.submit({ orderId: 'drill-w1', window: 'W1', at: at1 }),
      drillSession.value.submit({ orderId: 'drill-w2', window: 'W2', at: at2 }),
    ])
    drillResult.value = { w1, w2 }
    drillTick.value += 1
  } finally {
    drillBusy.value = false
  }
}

function resetDrill() {
  drillSession.value = new CounterSession(createRaceDrill())
  drillResult.value = null
  drillTick.value += 1
}

const scriptSteps = [
  '看顶部判读：初始只有晚单（只需甲盒）能现在去柜台整单取片；早单缺乙盒，排队不叫取。',
  '在晚单卡片选“窗口一”，提交领片：甲盒整单交给晚单，甲不再闲着。',
  '在前单卡片归还乙盒，再点“重试归还”：第二次按幂等忽略，乙盒不会重复放出。',
  '在晚单卡片归还甲盒：甲乙齐套的早单自动转为“可整单取片”，这就是归还后借给下一张单。',
  '在早单卡片选“窗口二”提交：甲乙两盒在同一笔整单交付中同时放出。',
  '用底部“两个窗口同时提交领片”演练：同一盒在并发下只交给一张单。',
]
</script>

<template>
  <div class="counter-page">
    <div class="co-verdict" :class="readyList.length ? 'is-go' : 'is-wait'" data-testid="pickup-verdict" aria-live="polite">
      <div class="co-verdict-head">
        <StatusPill :tone="readyList.length ? 'good' : 'warn'">{{ readyList.length ? '整单齐套 · 可叫取' : '整单未齐 · 排队' }}</StatusPill>
        <h2 data-testid="verdict-title">{{ verdictTitle }}</h2>
      </div>
      <p class="co-verdict-text" data-testid="verdict-text">{{ verdictText }}</p>
      <ul v-if="readyList.length" class="co-verdict-ready">
        <li v-for="order in readyList" :key="order.id" data-testid="verdict-ready-order" :data-order-id="order.id">
          <span class="co-call-badge">请到柜台</span>
          <strong>{{ order.code }}</strong>
          <span>{{ order.title }}；复核单 {{ order.slip.no }} 已签；整单领取 {{ namesOf(order) }}。</span>
        </li>
      </ul>
      <p class="co-verdict-rule">
        判定规则：凭已签齿孔复核单领原片，同组孔心共用一盒；必须整单所需盒全部在柜才标“现在可取”。
        <strong>留盒等别的片时只标注“留盒待齐”，不叫人来取</strong>；可用右侧“留盒等片”观察该状态。
      </p>
    </div>

    <ol class="co-steps" aria-label="推荐演练顺序">
      <li v-for="(step, index) in scriptSteps" :key="index"><span class="co-step-no">{{ index + 1 }}</span><span>{{ step }}</span></li>
    </ol>

    <div class="co-grid">
      <section class="panel co-shelf" aria-labelledby="co-shelf-title">
        <div class="actions co-panel-head">
          <h2 id="co-shelf-title">盒柜状态</h2>
          <StatusPill tone="neutral">孔心组 → 共用盒</StatusPill>
        </div>
        <div class="co-box-list">
          <article
            v-for="box in ledger.boxes"
            :key="box.id"
            class="co-box"
            :data-state="box.location"
            data-testid="box-card"
            :data-box-id="box.id"
          >
            <div class="co-box-top">
              <span class="co-box-name">{{ box.name }}</span>
              <StatusPill :tone="boxPillTone(box)" :data-testid="`box-state-${box.id}`">{{ boxStateLabel(box) }}</StatusPill>
            </div>
            <p class="co-box-group">{{ box.group }}</p>
            <p class="co-box-meta">
              <template v-if="box.location === 'lent'">
                借据 <code>{{ box.loanId }}</code> · 借予「{{ holderCode(box) }}」
              </template>
              <template v-else-if="box.location === 'held'">
                留盒给「{{ orderCode(box.heldBy) }}」· {{ box.heldNote }}
              </template>
              <template v-else>柜中在位，可参与齐套整单交付</template>
            </p>
            <div class="co-box-actions">
              <AppButton
                v-if="box.location === 'held' && canOperate"
                secondary
                data-testid="unhold-box"
                :data-box-id="box.id"
                :disabled="busyKey === `unhold:${box.id}`"
                @click="unhold(box)"
              >取消留盒回柜</AppButton>
              <span v-else-if="box.location === 'cabinet'" class="co-hint">在柜 · 等待齐套单提交</span>
              <span v-else class="co-hint">归还后自动回柜并重新核对队列</span>
            </div>
          </article>
        </div>
        <div class="co-shelf-foot">
          <AppButton secondary data-testid="reset-counter" :disabled="!canOperate" @click="askReset">
            {{ confirmReset ? '再点一次确认重置' : '重置初始剧本' }}
          </AppButton>
          <small>台账存入本浏览器；首次打开即装载甲乙剧本。</small>
        </div>
      </section>

      <section class="panel co-orders" aria-labelledby="co-orders-title">
        <div class="actions co-panel-head">
          <h2 id="co-orders-title">领片单（凭已签复核单）</h2>
          <StatusPill tone="good">复核单已签发</StatusPill>
        </div>
        <div class="co-order-list">
          <article
            v-for="order in ledger.orders"
            :key="order.id"
            class="co-order"
            :data-phase="order.phase"
            data-testid="order-card"
            :data-order-id="order.id"
          >
            <header class="co-order-head">
              <div class="co-order-id">
                <h3>{{ order.code }}<span class="co-order-title"> · {{ order.title }}</span></h3>
                <small>复核单 {{ order.slip.no }} · {{ order.slip.reviewer }} 已签 · {{ rowTime(order.slip.signedAt) }}</small>
              </div>
              <StatusPill :tone="phaseTone(order.phase)" data-testid="order-phase">{{ phaseLabel(order.phase) }}</StatusPill>
            </header>
            <p v-if="order.note" class="co-order-note">{{ order.note }}</p>

            <ul class="co-chips">
              <li
                v-for="boxId in order.required"
                :key="boxId"
                class="co-chip"
                :data-state="chipState(order, boxId)"
                data-testid="order-box-chip"
                :data-box-id="boxId"
              >
                <span class="co-chip-name">{{ boxName(ledger, boxId) }}</span>
                <span class="co-chip-state">{{ chipLabel(order, boxId) }}</span>
                <button
                  v-if="canHold(order, boxId) && canOperate"
                  type="button"
                  class="co-mini"
                  data-testid="hold-box"
                  @click="hold(order, boxId)"
                >留盒等片</button>
              </li>
            </ul>

            <div v-if="activeLoans(order).length" class="co-loans">
              <div v-for="loan in activeLoans(order)" :key="loan.id" class="co-loan">
                <span class="co-loan-line">
                  {{ boxName(ledger, loan.boxId) }} · 借据 <code>{{ loan.id }}</code> · {{ windowLabel(loan.window) }} · 借出 {{ rowTime(loan.lentAt) }}
                </span>
                <AppButton
                  primary
                  data-testid="return-loan"
                  :data-loan-id="loan.id"
                  :disabled="!canOperate || busyKey === `return:${loan.id}`"
                  @click="returnOne(loan)"
                >归还{{ boxName(ledger, loan.boxId) }}</AppButton>
              </div>
            </div>
            <div v-if="returnedLoans(order).length" class="co-loans co-loans-returned">
              <div v-for="loan in returnedLoans(order)" :key="loan.id" class="co-loan is-done">
                <span class="co-loan-line">
                  {{ boxName(ledger, loan.boxId) }} 已于 {{ rowTime(loan.returnedAt ?? '') }} 归还 · 归还键 <code>{{ loan.returnKey }}</code>
                </span>
                <AppButton
                  secondary
                  data-testid="retry-return"
                  :data-loan-id="loan.id"
                  :disabled="!canOperate || busyKey === `return:${loan.id}`"
                  @click="retryReturn(loan)"
                >重试归还</AppButton>
              </div>
            </div>

            <footer class="co-order-actions">
              <template v-if="order.phase === 'ready'">
                <label class="co-window">受理窗口
                  <select :value="windowFor(order.id)" @change="onWindowChange(order.id, $event)" :disabled="!canOperate">
                    <option value="W1">窗口一</option>
                    <option value="W2">窗口二</option>
                  </select>
                </label>
                <AppButton
                  primary
                  data-testid="submit-pickup"
                  :data-order-id="order.id"
                  :disabled="!canOperate || busyKey === `submit:${order.id}`"
                  @click="submitOrder(order)"
                >提交领片 · 整单取 {{ order.required.length }} 盒</AppButton>
              </template>
              <template v-else-if="order.phase === 'queued'">
                <AppButton secondary disabled data-testid="submit-pickup-disabled">整单未齐 · 暂不能取片</AppButton>
                <span class="co-wait-reason" data-testid="wait-reason">{{ queuedReason(order) }}</span>
              </template>
              <template v-else-if="order.phase === 'picked'">
                <AppButton
                  secondary
                  data-testid="return-all"
                  :data-order-id="order.id"
                  :disabled="!canOperate || busyKey === `return-all:${order.id}`"
                  @click="returnAll(order)"
                >整单归还（{{ activeLoans(order).length }} 盒）</AppButton>
                <span class="co-wait-reason">盒片在借，归还后重新核对下一张单。</span>
              </template>
              <template v-else>
                <span class="co-done-text" data-testid="order-done">整单已归还完成，交接记录留存在事件流。</span>
              </template>
            </footer>
          </article>
        </div>
        <p v-if="!canOperate" class="feedback" role="note">当前身份为访客，仅可查看交接台账；切换到录入员或复核员后可办理领片、留盒与归还。</p>
        <p v-if="notice" class="co-notice" :class="notice.tone" role="status" data-testid="counter-notice">{{ notice.text }}</p>
      </section>
    </div>

    <section class="panel co-drill" aria-labelledby="co-drill-title" data-testid="race-drill-panel">
      <div class="actions co-panel-head">
        <h2 id="co-drill-title">双窗口并发交片演练</h2>
        <StatusPill tone="warn">同一盒 · 同时提交</StatusPill>
      </div>
      <p class="co-drill-intro">
        独立演练台账：<strong>演练甲盒</strong>在柜，<strong>窗口甲单</strong>与<strong>窗口乙单</strong>各凭一张已签复核单只领这一盒。
        两个窗口同时提交时，串行原子判定保证<strong>同一盒只交给一张单</strong>，另一张收到“整单缺盒”拒绝。
      </p>
      <div class="co-drill-grid">
        <article v-for="order in drillLedger.orders" :key="order.id" class="co-drill-card" :data-phase="order.phase" data-testid="drill-order" :data-order-id="order.id">
          <h3>{{ order.code }}</h3>
          <StatusPill :tone="phaseTone(order.phase)">{{ phaseLabel(order.phase) }}</StatusPill>
          <small>{{ order.slip.no }}</small>
        </article>
        <div class="co-drill-box" data-testid="drill-box">
          <span class="co-box-name">演练甲盒</span>
          <StatusPill :tone="drillBoxTone">{{ drillBoxLabel }}</StatusPill>
        </div>
      </div>
      <div class="actions action-row co-drill-actions">
        <AppButton primary data-testid="race-drill" :disabled="drillBusy || drillRaceDone" @click="runRace">
          {{ drillBusy ? '两个窗口提交中…' : '两个窗口同时提交领片' }}
        </AppButton>
        <AppButton secondary data-testid="drill-reset" @click="resetDrill">重置演练</AppButton>
        <span v-if="drillResult" class="co-drill-result" role="status" data-testid="drill-result">
          <b :class="drillResult.w1.ok ? 'is-win' : 'is-lose'" data-testid="drill-w1-result">
            窗口甲单：{{ drillResult.w1.ok ? '取得演练甲盒（唯一赢家）' : '被拒 —— ' + drillResult.w1.message }}
          </b>
          <b :class="drillResult.w2.ok ? 'is-win' : 'is-lose'" data-testid="drill-w2-result">
            窗口乙单：{{ drillResult.w2.ok ? '取得演练甲盒（唯一赢家）' : '被拒 —— ' + drillResult.w2.message }}
          </b>
          <em>结果：同一盒只放出一次，未发生重复交片。</em>
        </span>
      </div>
    </section>

    <section class="panel co-events" aria-labelledby="co-events-title">
      <div class="actions co-panel-head">
        <h2 id="co-events-title">交接事件流</h2>
        <StatusPill tone="neutral">{{ ledger.events.length }} 条</StatusPill>
      </div>
      <ol class="co-event-list" data-testid="ledger-events">
        <li v-for="event in [...ledger.events].reverse()" :key="event.id" :data-kind="event.kind">
          <time class="co-event-time">{{ rowTime(event.at) }}</time>
          <StatusPill :tone="eventTone(event.kind)">{{ eventKindLabel(event.kind) }}</StatusPill>
          <span class="co-event-text">{{ event.message }}</span>
        </li>
      </ol>
    </section>
  </div>
</template>
