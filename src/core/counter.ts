import { meta } from './workspace'
import {
  CounterSession,
  createSeedLedger,
  LEDGER_KIND,
  LEDGER_VERSION,
  type CounterLedger,
  type HoldOutcome,
  type ReturnOutcome,
  type SubmitOutcome,
  type WindowId,
} from '../domain/boxHandoff'

const key = meta.slug + ':box-counter:v1'

function isValidLedger(data: unknown): data is CounterLedger {
  if (!data || typeof data !== 'object') return false
  const ledger = data as Partial<CounterLedger>
  return (
    ledger.kind === LEDGER_KIND &&
    ledger.version === LEDGER_VERSION &&
    Array.isArray(ledger.boxes) &&
    Array.isArray(ledger.orders) &&
    Array.isArray(ledger.loans) &&
    Array.isArray(ledger.events) &&
    Boolean(ledger.returnKeys)
  )
}

function readCounter(): CounterLedger | undefined {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null')
    return isValidLedger(data) ? data : undefined
  } catch {
    return undefined
  }
}

function writeCounter(ledger: CounterLedger): string {
  try {
    localStorage.setItem(key, JSON.stringify(ledger))
    return ''
  } catch {
    return '浏览器无法保存交接台账，请释放存储空间后重试。'
  }
}

export interface CounterStore {
  state: () => CounterLedger
  subscribe: (refresh: () => void) => () => void
  submit: (orderId: string, window: WindowId) => Promise<SubmitOutcome>
  returnLoan: (input: { loanId?: string; orderId: string; boxId?: string; returnKey?: string; window?: WindowId }) => Promise<ReturnOutcome>
  holdBox: (boxId: string, orderId: string) => Promise<HoldOutcome>
  unholdBox: (boxId: string) => Promise<HoldOutcome>
  reset: () => void
}

export function createCounterStore(): CounterStore {
  const stored = readCounter()
  let current: CounterLedger = stored ?? createSeedLedger()
  if (!stored) writeCounter(current)
  const observers = new Set<() => void>()

  const session = new CounterSession(current, next => {
    const error = writeCounter(next)
    if (!error) {
      current = next
      for (const refresh of observers) refresh()
    }
  })

  function now() {
    return new Date().toISOString()
  }

  return {
    state: () => session.ledger,
    subscribe(refresh) {
      observers.add(refresh)
      return () => {
        observers.delete(refresh)
      }
    },
    async submit(orderId, window) {
      return session.submit({ orderId, window, at: now() })
    },
    async returnLoan(input) {
      return session.returnLoan({ ...input, at: now() })
    },
    async holdBox(boxId, orderId) {
      return session.holdBox({ boxId, orderId, at: now() })
    },
    async unholdBox(boxId) {
      return session.unholdBox(boxId, now())
    },
    reset() {
      session.replace(createSeedLedger())
    },
  }
}

export const counterStore = createCounterStore()
