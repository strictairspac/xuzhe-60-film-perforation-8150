import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BOX_JIA,
  BOX_YI,
  CounterSession,
  createRaceDrill,
  createSeedLedger,
  missingBoxes,
  readyOrders,
  submitPickup,
  returnLoan,
  holdBox,
  unholdBox,
  reconcile,
  type CounterLedger,
  type SubmitOutcome,
} from '../src/domain/boxHandoff.ts'

const T0 = '2026-12-05T10:00:00.000Z'
const T1 = '2026-12-05T10:01:00.000Z'
const T2 = '2026-12-05T10:02:00.000Z'
const T3 = '2026-12-05T10:03:00.000Z'
const T4 = '2026-12-05T10:04:00.000Z'
const T5 = '2026-12-05T10:05:00.000Z'
const T6 = '2026-12-05T10:06:00.000Z'
const T7 = '2026-12-05T10:07:00.000Z'
const T8 = '2026-12-05T10:08:00.000Z'

function countKinds(l: CounterLedger) {
  const counts: Record<string, number> = {}
  for (const e of l.events) counts[e.kind] = (counts[e.kind] ?? 0) + 1
  return counts
}

/** 不变量：每只盒在任意时刻至多有一张未归还借据。 */
function assertOneActiveLoanPerBox(l: CounterLedger) {
  for (const box of l.boxes) {
    const active = l.loans.filter(loan => loan.boxId === box.id && !loan.returnedAt)
    assert.ok(active.length <= 1, `${box.name} 出现 ${active.length} 张在借借据`)
    if (box.location === 'lent') assert.equal(active.length, 1, `${box.name} 标记借出但无唯一借据`)
    if (box.location === 'cabinet') assert.equal(active.length, 0, `${box.name} 在柜却有在借借据`)
  }
}

test('初始剧本：只有晚单（只需甲）现在可整单取片，早单因乙借出排队', () => {
  const l = createSeedLedger()
  const ready = readyOrders(l).map(o => o.id)
  assert.deepEqual(ready, ['late'], '横幅答案必须是晚单')

  const early = l.orders.find(o => o.id === 'early')!
  const late = l.orders.find(o => o.id === 'late')!
  const prev = l.orders.find(o => o.id === 'prev')!
  assert.equal(early.phase, 'queued')
  assert.equal(late.phase, 'ready')
  assert.equal(prev.phase, 'picked')

  const jia = l.boxes.find(b => b.id === BOX_JIA)!
  const yi = l.boxes.find(b => b.id === BOX_YI)!
  assert.equal(jia.location, 'cabinet')
  assert.equal(yi.location, 'lent')
  assert.equal(yi.loanId, 'L-001')

  const missing = missingBoxes(l, early).map(m => m.boxId)
  assert.deepEqual(missing, [BOX_YI], '早单只缺乙；甲在柜但不构成整单齐套')
  assert.equal(missingBoxes(l, late).length, 0)

  const readyEvent = l.events.find(e => e.kind === 'ready' && e.orderId === 'late')
  assert.ok(readyEvent && readyEvent.message.includes('晚单'))
  assert.ok(!l.events.some(e => e.kind === 'ready' && e.orderId === 'early'), '早单初始不得发出叫取事件')
  assertOneActiveLoanPerBox(l)
})

test('完整剧本：晚单取甲 → 前单还乙并重试 → 晚单还甲 → 早单齐套 → 整单取甲乙 → 归还', () => {
  let l = createSeedLedger()

  // 1) 晚单在窗口一整单领取甲
  let r = submitPickup(l, { orderId: 'late', window: 'W1', at: T0 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok) assert.deepEqual(r.outcome.loanIds.length, 1)
  l = r.ledger
  assert.equal(l.boxes.find(b => b.id === BOX_JIA)!.location, 'lent')
  assert.equal(l.orders.find(o => o.id === 'late')!.phase, 'picked')
  assertOneActiveLoanPerBox(l)

  // 2) 早单此刻提交：甲在晚单借期、乙在前单借期 → 整单拒绝，不放任何盒
  const loansBefore = l.loans.length
  r = submitPickup(l, { orderId: 'early', window: 'W2', at: T1 })
  assert.equal(r.outcome.ok, false)
  if (!r.outcome.ok) {
    assert.equal(r.outcome.code, 'incomplete')
    assert.deepEqual(r.outcome.missing?.sort(), [BOX_JIA, BOX_YI])
  }
  l = r.ledger
  assert.equal(l.loans.length, loansBefore, '被拒提交不得新增借据')
  assert.equal(l.orders.find(o => o.id === 'early')!.phase, 'queued')
  assert.ok(l.events.some(e => e.kind === 'denied' && e.orderId === 'early'))
  assertOneActiveLoanPerBox(l)

  // 3) 前单第一次归还乙：乙回柜，前单完成；早单仍缺甲，不被提升
  r = returnLoan(l, { loanId: 'L-001', orderId: 'prev', boxId: BOX_YI, returnKey: 'RET-L-001', window: 'W1', at: T2 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok && !r.outcome.duplicate) {
    assert.deepEqual(r.outcome.releasedBoxIds, [BOX_YI])
    assert.deepEqual(r.outcome.promoted, [], '甲仍在晚单手上，早单不能齐套')
    assert.deepEqual(r.outcome.completed, ['prev'])
  }
  l = r.ledger
  assert.equal(l.boxes.find(b => b.id === BOX_YI)!.location, 'cabinet')
  assert.equal(l.orders.find(o => o.id === 'prev')!.phase, 'done')
  const returnCountAfterFirst = countKinds(l)['return'] ?? 0
  assert.equal(returnCountAfterFirst, 1)

  // 4) 前单重试归还同一借据（带同一归还键）→ 幂等忽略，不重复放盒
  r = returnLoan(l, { loanId: 'L-001', orderId: 'prev', boxId: BOX_YI, returnKey: 'RET-L-001', at: T3 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok) assert.equal(r.outcome.duplicate, true)
  l = r.ledger
  assert.equal(l.boxes.find(b => b.id === BOX_YI)!.location, 'cabinet')
  assert.equal(l.loans.find(x => x.id === 'L-001')!.returnedAt, T2)
  assert.equal(countKinds(l)['return'], 1, '不得产生第二条真实归还事件')
  assert.equal(countKinds(l)['duplicate-return'], 1)
  assertOneActiveLoanPerBox(l)

  // 5) 不带归还键、仅靠借据号再重试一次，仍然幂等
  r = returnLoan(l, { loanId: 'L-001', orderId: 'prev', boxId: BOX_YI, at: T4 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok) assert.equal(r.outcome.duplicate, true)
  l = r.ledger
  assert.equal(countKinds(l)['return'], 1)
  assert.equal(countKinds(l)['duplicate-return'], 2)

  // 6) 晚单归还甲 → 早单甲乙齐套，自动转为可整单取片（归还后借给下一张单）
  const jiaLoan = l.loans.find(x => x.orderId === 'late' && !x.returnedAt)!
  r = returnLoan(l, { loanId: jiaLoan.id, orderId: 'late', boxId: BOX_JIA, returnKey: jiaLoan.returnKey, at: T5 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok && !r.outcome.duplicate) assert.deepEqual(r.outcome.promoted, ['early'])
  l = r.ledger
  assert.equal(l.boxes.find(b => b.id === BOX_JIA)!.location, 'cabinet')
  assert.equal(l.orders.find(o => o.id === 'early')!.phase, 'ready')
  assert.deepEqual(readyOrders(l).map(o => o.id), ['early'])
  assertOneActiveLoanPerBox(l)

  // 7) 早单在窗口二整单提交：甲乙两盒在同一变换内同时放出
  r = submitPickup(l, { orderId: 'early', window: 'W2', at: T6 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok) assert.equal(r.outcome.loanIds.length, 2)
  l = r.ledger
  const early = l.orders.find(o => o.id === 'early')!
  assert.equal(early.phase, 'picked')
  for (const bid of [BOX_JIA, BOX_YI]) {
    const box = l.boxes.find(b => b.id === bid)!
    assert.equal(box.location, 'lent')
    const loan = l.loans.find(x => x.id === box.loanId)!
    assert.equal(loan.orderId, 'early')
    assert.equal(loan.window, 'W2')
  }
  const granted = l.events.filter(e => e.kind === 'granted' && e.orderId === 'early')
  assert.equal(granted.length, 1, '整单只产生一笔交付事件')
  assert.deepEqual(granted[0].boxIds?.sort(), [BOX_JIA, BOX_YI].sort())
  assertOneActiveLoanPerBox(l)

  // 8) 早单逐盒归还（整单归还按钮的底层调用）→ 完成；再次重试其中一盒 → 重复忽略
  const earlyLoans = l.loans.filter(x => x.orderId === 'early' && !x.returnedAt)
  assert.equal(earlyLoans.length, 2)
  for (const loan of earlyLoans) {
    const rr = returnLoan(l, { loanId: loan.id, orderId: 'early', boxId: loan.boxId, returnKey: loan.returnKey, at: T7 })
    assert.equal(rr.outcome.ok, true)
    l = rr.ledger
  }
  assert.equal(l.orders.find(o => o.id === 'early')!.phase, 'done')
  for (const bid of [BOX_JIA, BOX_YI]) assert.equal(l.boxes.find(b => b.id === bid)!.location, 'cabinet')
  assertOneActiveLoanPerBox(l)

  const retryAgain = returnLoan(l, { loanId: earlyLoans[0].id, orderId: 'early', boxId: earlyLoans[0].boxId, returnKey: earlyLoans[0].returnKey, at: T8 })
  assert.equal(retryAgain.outcome.ok, true)
  if (retryAgain.outcome.ok) assert.equal(retryAgain.outcome.duplicate, true)
  l = retryAgain.ledger
  assert.equal(countKinds(l)['return'], 4, '四次真实归还：前单乙、晚单甲、早单甲乙')
  assert.equal(countKinds(l)['duplicate-return'], 3, '三次重试归还（前单两次、早单一次）均被幂等忽略')
  assertOneActiveLoanPerBox(l)
})

test('两个窗口并发提交同一盒：恰好一张单拿到，另一张被拒', async () => {
  for (const order of [['drill-w1', 'drill-w2'], ['drill-w2', 'drill-w1']] as const) {
    const session = new CounterSession(createRaceDrill())
    const [a, b] = await Promise.all([
      session.submit({ orderId: order[0], window: 'W1', at: T0 }),
      session.submit({ orderId: order[1], window: 'W2', at: T1 }),
    ])
    const outcomes = [a, b]
    const wins = outcomes.filter(o => o.ok)
    const loses = outcomes.filter(o => !o.ok)
    assert.equal(wins.length, 1, '同一盒只交给一张单')
    assert.equal(loses.length, 1)
    if (!loses[0].ok) assert.equal(loses[0].code, 'incomplete')

    const l = session.ledger
    const box = l.boxes[0]
    assert.equal(box.location, 'lent')
    const activeLoans = l.loans.filter(x => !x.returnedAt)
    assert.equal(activeLoans.length, 1)
    const winOutcome = outcomes.find((o): o is Extract<SubmitOutcome, { ok: true }> => o.ok)
    assert.ok(winOutcome, '应有一个成功结果')
    assert.equal(activeLoans[0].orderId, winOutcome.orderId)
    assert.equal(l.events.filter(e => e.kind === 'granted').length, 1)
    assert.equal(l.events.filter(e => e.kind === 'denied').length, 1)
    assertOneActiveLoanPerBox(l)
  }
})

test('同一单被两个窗口重复提交：第二次按已领取拒绝，不产生第二笔借据', async () => {
  const session = new CounterSession(createSeedLedger())
  const [a, b] = await Promise.all([
    session.submit({ orderId: 'late', window: 'W1', at: T0 }),
    session.submit({ orderId: 'late', window: 'W2', at: T1 }),
  ])
  assert.equal(a.ok || b.ok, true)
  assert.equal([a, b].filter(o => o.ok).length, 1)
  const duplicateSubmit = [a, b].find(o => !o.ok)
  assert.ok(duplicateSubmit && !duplicateSubmit.ok && duplicateSubmit.code === 'already-picked')
  const lateLoans = session.ledger.loans.filter(x => x.orderId === 'late' && !x.returnedAt)
  assert.equal(lateLoans.length, 1)
  assertOneActiveLoanPerBox(session.ledger)
})

test('留盒等别的片：早单留甲期间不叫取，晚单也不能取甲；乙归还后早单才齐套叫取', () => {
  let l = createSeedLedger()
  let r = holdBox(l, { boxId: BOX_JIA, orderId: 'early', at: T0 })
  assert.equal(r.outcome.ok, true)
  l = r.ledger
  const jia = l.boxes.find(b => b.id === BOX_JIA)!
  assert.equal(jia.location, 'held')
  assert.equal(jia.heldBy, 'early')
  assert.equal(l.orders.find(o => o.id === 'early')!.phase, 'queued', '留盒等待期间保持排队，不得转为可叫取')
  assert.deepEqual(readyOrders(l).map(o => o.id), [], '甲被早单留盒后，初始晚单也不再齐套')
  assert.ok(!l.events.some(e => e.kind === 'ready' && e.orderId === 'early'))

  // 晚单提交甲 → 被拒（甲已留给他单）
  r = submitPickup(l, { orderId: 'late', window: 'W1', at: T1 })
  assert.equal(r.outcome.ok, false)
  if (!r.outcome.ok) assert.equal(r.outcome.code, 'incomplete')
  l = r.ledger
  assert.equal(l.boxes.find(b => b.id === BOX_JIA)!.location, 'held')

  // 乙盒归还：早单的甲是本单留盒、乙回柜 → 整单齐套，此时才发出叫取
  r = returnLoan(l, { loanId: 'L-001', orderId: 'prev', boxId: BOX_YI, returnKey: 'RET-L-001', at: T2 })
  assert.equal(r.outcome.ok, true)
  if (r.outcome.ok && !r.outcome.duplicate) assert.deepEqual(r.outcome.promoted, ['early'])
  l = r.ledger
  assert.equal(l.orders.find(o => o.id === 'early')!.phase, 'ready')
  assert.ok(l.events.some(e => e.kind === 'ready' && e.orderId === 'early'))
  assertOneActiveLoanPerBox(l)

  // 取消留盒的分支：全新台账上留甲又取消 → 晚单恢复可取
  l = createSeedLedger()
  r = holdBox(l, { boxId: BOX_JIA, orderId: 'early', at: T0 })
  l = r.ledger
  r = unholdBox(l, BOX_JIA, T1)
  assert.equal(r.outcome.ok, true)
  l = r.ledger
  assert.equal(l.boxes.find(b => b.id === BOX_JIA)!.location, 'cabinet')
  assert.deepEqual(readyOrders(l).map(o => o.id), ['late'])
})

test('非法留盒被拒绝：借出中的乙不能留，不属于该单的盒不能留', () => {
  const l = createSeedLedger()
  const r1 = holdBox(l, { boxId: BOX_YI, orderId: 'early', at: T0 })
  assert.equal(r1.outcome.ok, false)
  if (!r1.outcome.ok) assert.equal(r1.outcome.code, 'box-unavailable')
  const r2 = holdBox(l, { boxId: BOX_JIA, orderId: 'prev', at: T0 })
  assert.equal(r2.outcome.ok, false)
  if (!r2.outcome.ok) assert.equal(r2.outcome.code, 'not-required')
  assert.equal(l.boxes.find(b => b.id === BOX_YI)!.location, 'lent')
})

test('对没有在借盒的单执行归还是安全失败，不产生事件外的状态变化', () => {
  const l = createSeedLedger()
  const r = returnLoan(l, { orderId: 'late', boxId: BOX_JIA, at: T0 })
  assert.equal(r.outcome.ok, false)
  if (!r.outcome.ok) assert.equal(r.outcome.code, 'no-active-loan')
  assert.equal(l.loans.length, 1)
})

test('reconcile 幂等：重复核对不会重复发出叫取事件', () => {
  const l = createSeedLedger()
  const first = reconcile(l, T0)
  assert.deepEqual(first.promoted, []) // 种子构造时已核对过
  const readyEvents = l.events.filter(e => e.kind === 'ready' && e.orderId === 'late').length
  assert.equal(readyEvents, 1)
  reconcile(l, T1)
  assert.equal(l.events.filter(e => e.kind === 'ready' && e.orderId === 'late').length, 1)
})
