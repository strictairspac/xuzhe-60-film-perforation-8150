/**
 * 保管交接 · 齿孔复核单领原片 —— 盒库整单分配台账（纯状态机）。
 *
 * 业务规则（与页面演练剧本一致）：
 * 1. 一张已签齿孔复核单对应一张领片单，单上所列孔心组各共用一盒。
 * 2. 领片按“整单齐套”原子交付：所需盒全部在柜（或已由本单留盒）才一次性放出；
 *    任一盒在外（借出或被别的单留盒）则整单排队，绝不只放部分盒。
 * 3. “留盒等别的片”只表示部分盒已为该单留柜、其余盒未齐；此时单据仍是等待态，
 *    不得发出整单取片呼叫。
 * 4. 同一盒在一次提交中只能交给一张单：提交变换基于同一份台账快照做原子判定，
 *    配合 CounterSession 的串行队列，两个窗口并发提交也只有一个赢家。
 * 5. 归还按借据幂等：同一张借据（或同一归还键）的重试归还只受理一次，
 *    不会再次把盒放回、再次触发下放。
 * 6. 每次归还后重新核对队列：齐套的下一张单转为“可整单取片”，由柜台提交后借出。
 */

export const LEDGER_KIND = 'film-box-counter'
export const LEDGER_VERSION = 1

export const BOX_JIA = 'jia' // 甲盒
export const BOX_YI = 'yi' // 乙盒

export type WindowId = 'W1' | 'W2' | (string & {})
export type OrderPhase = 'queued' | 'ready' | 'picked' | 'done'
export type BoxLocation = 'cabinet' | 'lent' | 'held'
export type EventKind =
  | 'seed'
  | 'submit'
  | 'granted'
  | 'denied'
  | 'ready'
  | 'hold'
  | 'unhold'
  | 'return'
  | 'duplicate-return'
  | 'complete'
  | 'reset'

export interface BoxRecord {
  id: string
  /** 盒名，如 甲盒 */
  name: string
  /** 共用此盒的孔心组说明 */
  group: string
  note?: string
  location: BoxLocation
  /** location=lent 时的借据号 */
  loanId?: string
  /** location=held 时为该单留盒的订单号 */
  heldBy?: string
  heldNote?: string
}

export interface SlipRecord {
  /** 齿孔复核单编号 */
  no: string
  title: string
  reviewer: string
  signedAt: string
  /** 若来自演算签发凭证，关联快照 id */
  runId?: string
}

export interface OrderRecord {
  id: string
  /** 单别简称：早单 / 晚单 / 前单 … */
  code: string
  title: string
  slip: SlipRecord
  /** 整单所需盒 id（有序，交付时一次性处理） */
  required: string[]
  /** 队列序号（FIFO） */
  seq: number
  phase: OrderPhase
  registeredAt: string
  readyAt?: string
  pickedAt?: string
  completedAt?: string
  note?: string
}

export interface LoanRecord {
  id: string
  orderId: string
  boxId: string
  window: WindowId
  lentAt: string
  /** 归还幂等键（默认与借据号相同） */
  returnKey: string
  returnedAt?: string
  returnWindow?: WindowId
}

export interface LedgerEvent {
  id: number
  at: string
  kind: EventKind
  message: string
  orderId?: string
  boxIds?: string[]
  window?: WindowId
  duplicate?: boolean
}

export interface CounterLedger {
  kind: typeof LEDGER_KIND
  version: number
  boxes: BoxRecord[]
  orders: OrderRecord[]
  loans: LoanRecord[]
  events: LedgerEvent[]
  /** 已受理归还键 → 借据 */
  returnKeys: Record<string, { loanId: string; at: string }>
  nextEventId: number
  nextLoanSeq: number
  updatedAt: string
}

export interface SubmitInput {
  orderId: string
  window: WindowId
  at: string
}

export interface ReturnInput {
  /** 优先按借据号定位 */
  loanId?: string
  orderId: string
  boxId?: string
  /** 客户端生成的幂等键；缺省使用借据 returnKey */
  returnKey?: string
  window?: WindowId
  at: string
}

export interface HoldInput {
  boxId: string
  orderId: string
  at: string
  note?: string
}

export type SubmitOutcome =
  | { ok: true; orderId: string; loanIds: string[]; at: string }
  | { ok: false; code: 'unknown-order' | 'already-picked' | 'completed' | 'incomplete'; message: string; missing?: string[] }

export type ReturnOutcome =
  | { ok: true; duplicate: false; loanId: string; boxId: string; orderId: string; releasedBoxIds: string[]; promoted: string[]; completed: string[] }
  | { ok: true; duplicate: true; loanId: string; boxId: string; orderId: string; releasedBoxIds: []; promoted: []; completed: []; message: string }
  | { ok: false; code: 'unknown-order' | 'no-active-loan'; message: string }

export type HoldOutcome =
  | { ok: true; boxId: string; orderId: string }
  | { ok: false; code: 'unknown-box' | 'unknown-order' | 'not-required' | 'box-unavailable' | 'already-held'; message: string }

export interface Transition<T> {
  ledger: CounterLedger
  outcome: T
}

const SEED_AT = '2026-12-05T09:35:00+08:00'

function cloneLedger(ledger: CounterLedger): CounterLedger {
  return structuredClone(ledger)
}

function appendEvent(
  l: CounterLedger,
  at: string,
  kind: EventKind,
  message: string,
  extra: Partial<Pick<LedgerEvent, 'orderId' | 'boxIds' | 'window' | 'duplicate'>> = {},
): LedgerEvent {
  const event: LedgerEvent = { id: l.nextEventId, at, kind, message, ...extra }
  l.nextEventId += 1
  l.events.push(event)
  if (l.events.length > 300) l.events.splice(0, l.events.length - 300)
  l.updatedAt = at
  return event
}

export function boxName(l: CounterLedger, boxId: string): string {
  return l.boxes.find(box => box.id === boxId)?.name ?? boxId
}

export function orderById(l: CounterLedger, orderId: string): OrderRecord | undefined {
  return l.orders.find(order => order.id === orderId)
}

/** 该盒对指定订单是否可交付：在柜，或已由本单留盒。 */
export function boxPresentForOrder(l: CounterLedger, boxId: string, orderId: string): boolean {
  const box = l.boxes.find(item => item.id === boxId)
  if (!box) return false
  return box.location === 'cabinet' || (box.location === 'held' && box.heldBy === orderId)
}

/** 订单整单所需盒是否已齐（都在柜台可交付状态）。 */
export function isOrderSetPresent(l: CounterLedger, order: OrderRecord): boolean {
  return order.required.every(boxId => boxPresentForOrder(l, boxId, order.id))
}

/** 订单尚缺（不可交付）的盒 id 及原因。 */
export function missingBoxes(l: CounterLedger, order: OrderRecord): { boxId: string; reason: string }[] {
  return order.required
    .map(boxId => {
      const box = l.boxes.find(item => item.id === boxId)
      if (!box) return { boxId, reason: '盒档案缺失' }
      if (box.location === 'cabinet') return null
      if (box.location === 'held' && box.heldBy === order.id) return null
      if (box.location === 'held') {
        const holder = orderById(l, box.heldBy ?? '')
        return { boxId, reason: `已留盒给「${holder?.code ?? box.heldBy}」` }
      }
      const loan = l.loans.find(item => item.id === box.loanId && !item.returnedAt)
      const holder = loan ? orderById(l, loan.orderId) : undefined
      return { boxId, reason: `已借出给「${holder?.code ?? '某单'}」` }
    })
    .filter((item): item is { boxId: string; reason: string } => item !== null)
}

/** 当前处于“可整单取片”的订单（齐套且尚未领取），按队列序号排序。 */
export function readyOrders(l: CounterLedger): OrderRecord[] {
  return l.orders
    .filter(order => order.phase === 'ready')
    .sort((a, b) => a.seq - b.seq)
}

/**
 * 重新核对所有订单状态：
 * - picked 且全部借据已还 → done；
 * - queued/ready 且整单盒齐 → ready（产生一次“叫取”事件）；
 * - 齐套状态丢失（如留盒被改）→ 回退 queued。
 * 返回本次新转为 ready 的订单 id。
 */
export function reconcile(l: CounterLedger, at: string): { promoted: string[]; completed: string[] } {
  const promoted: string[] = []
  const completed: string[] = []
  for (const order of [...l.orders].sort((a, b) => a.seq - b.seq)) {
    if (order.phase === 'picked') {
      const loans = l.loans.filter(loan => loan.orderId === order.id)
      if (loans.length > 0 && loans.every(loan => Boolean(loan.returnedAt))) {
        order.phase = 'done'
        order.completedAt = at
        appendEvent(l, at, 'complete', `「${order.code}」的 ${order.required.length} 盒已全部归还入柜，整单交接完成。`, {
          orderId: order.id,
          boxIds: [...order.required],
        })
        completed.push(order.id)
      }
      continue
    }
    if (order.phase === 'done') continue
    if (isOrderSetPresent(l, order)) {
      if (order.phase !== 'ready') {
        order.phase = 'ready'
        order.readyAt = at
        const names = order.required.map(id => boxName(l, id)).join('、')
        appendEvent(
          l,
          at,
          'ready',
          `「${order.code}」凭 ${order.slip.no} 所需 ${names} 已整单齐套，可到柜台整单取片（发出叫取）。`,
          { orderId: order.id, boxIds: [...order.required] },
        )
        promoted.push(order.id)
      }
    } else if (order.phase === 'ready') {
      order.phase = 'queued'
    }
  }
  return { promoted, completed }
}

/** 两个窗口并发提交领片：整单原子判定，同盒只可能交给一张单。 */
export function submitPickup(prev: CounterLedger, input: SubmitInput): Transition<SubmitOutcome> {
  const order = orderById(prev, input.orderId)
  if (!order) {
    return { ledger: prev, outcome: { ok: false, code: 'unknown-order', message: '这张领片单不存在，请刷新台账。' } }
  }
  if (order.phase === 'picked') {
    return {
      ledger: prev,
      outcome: { ok: false, code: 'already-picked', message: `「${order.code}」已在窗口领取，借据在案，不重复放出盒片。` },
    }
  }
  if (order.phase === 'done') {
    return { ledger: prev, outcome: { ok: false, code: 'completed', message: `「${order.code}」已完成交接，无需再次领片。` } }
  }

  const l = cloneLedger(prev)
  const targetOrder = orderById(l, order.id)!
  const missing = missingBoxes(l, targetOrder)
  const windowLabel = input.window === 'W1' ? '窗口一' : input.window === 'W2' ? '窗口二' : `窗口 ${input.window}`
  appendEvent(l, input.at, 'submit', `${windowLabel}提交「${targetOrder.code}」整单领片（复核单 ${targetOrder.slip.no}）。`, {
    orderId: targetOrder.id,
    boxIds: [...targetOrder.required],
    window: input.window,
  })

  if (missing.length > 0) {
    targetOrder.phase = 'queued'
    const detail = missing.map(item => `${boxName(l, item.boxId)}（${item.reason}）`).join('；')
    appendEvent(
      l,
      input.at,
      'denied',
      `「${targetOrder.code}」整单未齐，本次提交不放片：缺 ${detail}。单据留在队列等待，留盒待片期间不叫人来取。`,
      { orderId: targetOrder.id, boxIds: missing.map(item => item.boxId), window: input.window },
    )
    return {
      ledger: l,
      outcome: {
        ok: false,
        code: 'incomplete',
        missing: missing.map(item => item.boxId),
        message: `整单缺盒，不能取片：${detail}`,
      },
    }
  }

  // 全部盒可交付：在同一同步变换内一次性建借据、改盒态，原子完成整单交付。
  const loanIds: string[] = []
  for (const boxId of targetOrder.required) {
    const box = l.boxes.find(item => item.id === boxId)!
    const loanId = `L-${String(l.nextLoanSeq).padStart(3, '0')}`
    l.nextLoanSeq += 1
    const loan: LoanRecord = {
      id: loanId,
      orderId: targetOrder.id,
      boxId,
      window: input.window,
      lentAt: input.at,
      returnKey: `RET-${loanId}`,
    }
    l.loans.push(loan)
    loanIds.push(loanId)
    box.location = 'lent'
    box.loanId = loan.id
    box.heldBy = undefined
    box.heldNote = undefined
  }
  targetOrder.phase = 'picked'
  targetOrder.pickedAt = input.at
  appendEvent(
    l,
    input.at,
    'granted',
    `${windowLabel}凭 ${targetOrder.slip.no} 向「${targetOrder.code}」整单交付 ${targetOrder.required.length} 盒：${targetOrder.required
      .map(id => boxName(l, id))
      .join('、')}。同一盒本次只交给这一张单。`,
    { orderId: targetOrder.id, boxIds: [...targetOrder.required], window: input.window },
  )
  return { ledger: l, outcome: { ok: true, orderId: targetOrder.id, loanIds, at: input.at } }
}

/** 归还一盒（按借据）。重复归还幂等：不重复放盒、不重复触发队列下放。 */
export function returnLoan(prev: CounterLedger, input: ReturnInput): Transition<ReturnOutcome> {
  const order = orderById(prev, input.orderId)
  if (!order) {
    return { ledger: prev, outcome: { ok: false, code: 'unknown-order', message: '这张领片单不存在，无法登记归还。' } }
  }
  const loan =
    (input.loanId ? prev.loans.find(item => item.id === input.loanId) : undefined) ??
    prev.loans.find(item => item.orderId === input.orderId && (!input.boxId || item.boxId === input.boxId) && !item.returnedAt) ??
    prev.loans.find(item => item.orderId === input.orderId && (!input.boxId || item.boxId === input.boxId))

  if (!loan) {
    return { ledger: prev, outcome: { ok: false, code: 'no-active-loan', message: `「${order.code}」没有在借的盒可归还。` } }
  }

  const key = input.returnKey ?? loan.returnKey
  const alreadyReturned = Boolean(loan.returnedAt) || Boolean(prev.returnKeys[key])
  if (alreadyReturned) {
    const l = cloneLedger(prev)
    if (!l.returnKeys[key]) l.returnKeys[key] = { loanId: loan.id, at: loan.returnedAt ?? input.at }
    appendEvent(
      l,
      input.at,
      'duplicate-return',
      `「${order.code}」重试归还 ${boxName(prev, loan.boxId)}：该归还（${key}）已受理，重复请求忽略，盒片不重复放出、队列不重复下放。`,
      { orderId: order.id, boxIds: [loan.boxId], duplicate: true },
    )
    return {
      ledger: l,
      outcome: {
        ok: true,
        duplicate: true,
        loanId: loan.id,
        boxId: loan.boxId,
        orderId: order.id,
        releasedBoxIds: [],
        promoted: [],
        completed: [],
        message: `重复归还已忽略：${boxName(prev, loan.boxId)} 仍只归还一次。`,
      },
    }
  }

  const l = cloneLedger(prev)
  const target = l.loans.find(item => item.id === loan.id)!
  target.returnedAt = input.at
  target.returnWindow = input.window
  l.returnKeys[target.returnKey] = { loanId: target.id, at: input.at }
  const box = l.boxes.find(item => item.id === target.boxId)!
  box.location = 'cabinet'
  box.loanId = undefined
  appendEvent(
    l,
    input.at,
    'return',
    `收回「${order.code}」归还的 ${boxName(l, target.boxId)}（借据 ${target.id}），盒已回柜，可供下一张齐套单领取。`,
    { orderId: order.id, boxIds: [target.boxId], window: input.window },
  )
  const { promoted, completed } = reconcile(l, input.at)
  return {
    ledger: l,
    outcome: {
      ok: true,
      duplicate: false,
      loanId: target.id,
      boxId: target.boxId,
      orderId: order.id,
      releasedBoxIds: [target.boxId],
      promoted,
      completed,
    },
  }
}

/** 柜台把一只在柜盒留给某张等待单（留盒等别的片）。留盒期间该单仍不叫取。 */
export function holdBox(prev: CounterLedger, input: HoldInput): Transition<HoldOutcome> {
  const box = prev.boxes.find(item => item.id === input.boxId)
  const order = orderById(prev, input.orderId)
  if (!box) return { ledger: prev, outcome: { ok: false, code: 'unknown-box', message: '盒档案不存在。' } }
  if (!order) return { ledger: prev, outcome: { ok: false, code: 'unknown-order', message: '领片单不存在。' } }
  if (!order.required.includes(box.id)) {
    return { ledger: prev, outcome: { ok: false, code: 'not-required', message: `「${order.code}」不需要 ${box.name}，不能为其留盒。` } }
  }
  if (box.location === 'held' && box.heldBy === order.id) {
    return { ledger: prev, outcome: { ok: false, code: 'already-held', message: `${box.name} 已经留给「${order.code}」。` } }
  }
  if (box.location !== 'cabinet') {
    return { ledger: prev, outcome: { ok: false, code: 'box-unavailable', message: `${box.name} 当前不在柜（${box.location === 'lent' ? '借出中' : '已留给他单'}），无法留盒。` } }
  }
  const l = cloneLedger(prev)
  const targetBox = l.boxes.find(item => item.id === input.boxId)!
  targetBox.location = 'held'
  targetBox.heldBy = order.id
  targetBox.heldNote = input.note ?? '留盒等待本单其余盒片齐套'
  appendEvent(
    l,
    input.at,
    'hold',
    `${boxName(l, box.id)} 留柜给「${order.code}」，等待本单其余盒片；整单未齐，不发出取片呼叫，也不把该盒交给他单。`,
    { orderId: order.id, boxIds: [box.id] },
  )
  // 留盒改变了盒的可交付性：重新核对所有订单（被挡住的 ready 单回退排队）。
  reconcile(l, input.at)
  return { ledger: l, outcome: { ok: true, boxId: box.id, orderId: order.id } }
}

/** 取消留盒，把盒放回柜中重新参与齐套判定。 */
export function unholdBox(prev: CounterLedger, boxId: string, at: string): Transition<HoldOutcome> {
  const box = prev.boxes.find(item => item.id === boxId)
  if (!box) return { ledger: prev, outcome: { ok: false, code: 'unknown-box', message: '盒档案不存在。' } }
  if (box.location !== 'held') {
    return { ledger: prev, outcome: { ok: false, code: 'box-unavailable', message: `${box.name} 当前不是留盒状态。` } }
  }
  const l = cloneLedger(prev)
  const targetBox = l.boxes.find(item => item.id === boxId)!
  const holderId = targetBox.heldBy
  targetBox.location = 'cabinet'
  targetBox.heldBy = undefined
  targetBox.heldNote = undefined
  appendEvent(l, at, 'unhold', `${boxName(l, boxId)} 取消留盒、放回柜中，重新参与整单齐套判定。`, {
    orderId: holderId,
    boxIds: [boxId],
  })
  reconcile(l, at)
  return { ledger: l, outcome: { ok: true, boxId, orderId: holderId ?? '' } }
}

/** 初始演练台账：严格对应题面场景。 */
export function createSeedLedger(at: string = SEED_AT): CounterLedger {
  const ledger: CounterLedger = {
    kind: LEDGER_KIND,
    version: LEDGER_VERSION,
    boxes: [
      {
        id: BOX_JIA,
        name: '甲盒',
        group: '孔心组甲 · H01–H04（首段原片 4 个孔心共用）',
        note: '柜中在位，可整单交付。',
        location: 'cabinet',
      },
      {
        id: BOX_YI,
        name: '乙盒',
        group: '孔心组乙 · H05–H08（补片接缝与尾部回收片 4 个孔心共用）',
        note: '已于 08:52 借予前一张单，尚未归还。',
        location: 'lent',
        loanId: 'L-001',
      },
    ],
    orders: [
      {
        id: 'prev',
        code: '前单',
        title: '前一张领片单 · 乙组原片',
        slip: { no: 'FC-20261205-前01', title: '乙组齿孔复核单（已签）', reviewer: '复核员·林屿', signedAt: '2026-12-05T07:58:00+08:00' },
        required: [BOX_YI],
        seq: 1,
        phase: 'picked',
        registeredAt: '2026-12-05T07:59:00+08:00',
        pickedAt: '2026-12-05T08:52:00+08:00',
        note: '乙盒当前借据持有人；用于演示归还与重试归还幂等。',
      },
      {
        id: 'early',
        code: '早单',
        title: '早场领片单 · 甲、乙两盒',
        slip: { no: 'FC-20261205-早01', title: '早场齿孔复核单（甲乙两组 8 孔心 · 已签）', reviewer: '复核员·林屿', signedAt: '2026-12-05T08:40:00+08:00' },
        required: [BOX_JIA, BOX_YI],
        seq: 2,
        phase: 'queued',
        registeredAt: '2026-12-05T09:05:00+08:00',
        note: '要甲乙两盒整单取片；乙盒已借出，整单未齐，不能现在叫取。',
      },
      {
        id: 'late',
        code: '晚单',
        title: '晚场领片单 · 只要柜里的甲',
        slip: { no: 'FC-20261205-晚01', title: '晚场齿孔复核单（甲组 4 孔心 · 已签）', reviewer: '复核员·沈砚', signedAt: '2026-12-05T09:12:00+08:00' },
        required: [BOX_JIA],
        seq: 3,
        phase: 'queued',
        registeredAt: '2026-12-05T09:20:00+08:00',
        note: '只需甲盒；甲盒在柜，整单即可取片，不应让甲盒闲着等早单。',
      },
    ],
    loans: [
      {
        id: 'L-001',
        orderId: 'prev',
        boxId: BOX_YI,
        window: 'W1',
        lentAt: '2026-12-05T08:52:00+08:00',
        returnKey: 'RET-L-001',
      },
    ],
    returnKeys: {},
    events: [],
    nextEventId: 1,
    nextLoanSeq: 2,
    updatedAt: at,
  }
  appendEvent(
    ledger,
    at,
    'seed',
    '台账初始化：甲盒在柜；乙盒已由窗口一借予前单（L-001）。早单需甲乙两盒、排队等齐；晚单只需甲盒。默认不为早单留甲等乙，避免甲盒闲置。',
    { boxIds: [BOX_JIA, BOX_YI] },
  )
  reconcile(ledger, at)
  return ledger
}

/** 双窗口并发抢同一盒的独立演练台账。 */
export function createRaceDrill(): CounterLedger {
  const at = '2026-12-05T16:00:00+08:00'
  const ledger: CounterLedger = {
    kind: LEDGER_KIND,
    version: LEDGER_VERSION,
    boxes: [
      { id: 'drill-jia', name: '演练甲盒', group: '并发演练用 · 同一孔心组', note: '两个窗口同时提交时的争抢盒。', location: 'cabinet' },
    ],
    orders: [
      {
        id: 'drill-w1',
        code: '窗口甲单',
        title: '窗口一受理的领片单',
        slip: { no: 'FC-DRILL-W1', title: '演练复核单（已签）', reviewer: '演练员', signedAt: at },
        required: ['drill-jia'],
        seq: 1,
        phase: 'queued',
        registeredAt: at,
      },
      {
        id: 'drill-w2',
        code: '窗口乙单',
        title: '窗口二受理的领片单',
        slip: { no: 'FC-DRILL-W2', title: '演练复核单（已签）', reviewer: '演练员', signedAt: at },
        required: ['drill-jia'],
        seq: 2,
        phase: 'queued',
        registeredAt: at,
      },
    ],
    loans: [],
    returnKeys: {},
    events: [],
    nextEventId: 1,
    nextLoanSeq: 1,
    updatedAt: at,
  }
  appendEvent(ledger, at, 'seed', '并发演练就绪：演练甲盒在柜，窗口甲单、窗口乙单同时需要它。', { boxIds: ['drill-jia'] })
  reconcile(ledger, at)
  return ledger
}

/**
 * 串行化会话：所有变换经同一条 Promise 链排队；临界区内是纯同步原子变换。
 * 两个窗口的并发提交（Promise.all）会被线性化，且始终基于最新台账判定。
 */
export class CounterSession {
  ledger: CounterLedger
  private chain: Promise<unknown> = Promise.resolve()
  private readonly onChange?: (ledger: CounterLedger) => void

  constructor(ledger: CounterLedger, onChange?: (ledger: CounterLedger) => void) {
    this.ledger = ledger
    this.onChange = onChange
  }

  replace(ledger: CounterLedger) {
    this.ledger = ledger
    this.onChange?.(ledger)
  }

  private enqueue<T>(task: () => Transition<T>): Promise<T> {
    const run = this.chain.then(() => {
      const result = task()
      this.ledger = result.ledger
      this.onChange?.(result.ledger)
      return result.outcome
    })
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  submit(input: SubmitInput): Promise<SubmitOutcome> {
    return this.enqueue(() => submitPickup(this.ledger, input))
  }

  returnLoan(input: ReturnInput): Promise<ReturnOutcome> {
    return this.enqueue(() => returnLoan(this.ledger, input))
  }

  holdBox(input: HoldInput): Promise<HoldOutcome> {
    return this.enqueue(() => holdBox(this.ledger, input))
  }

  unholdBox(boxId: string, at: string): Promise<HoldOutcome> {
    return this.enqueue(() => unholdBox(this.ledger, boxId, at))
  }
}

/** 事件色调，供界面着色。 */
export function eventTone(kind: EventKind): 'good' | 'warn' | 'neutral' {
  switch (kind) {
    case 'granted':
    case 'ready':
    case 'return':
    case 'complete':
      return 'good'
    case 'denied':
    case 'duplicate-return':
    case 'hold':
      return 'warn'
    default:
      return 'neutral'
  }
}
