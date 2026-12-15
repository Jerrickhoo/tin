import { manilaDayKey, shiftDayKey } from './dates'
import { projectFinancial, sumCentavos } from './financial'
import type { EntryRow } from './groups'

export type SpendingDay = { date: string; net: number; activity: boolean }

// Keep the ledger's definition of net spending, including negative days after refunds.
export function spendingDays(rows: readonly EntryRow[], now: Date, count = 62): SpendingDay[] {
  const today = manilaDayKey(now)
  const start = shiftDayKey(today, 1 - count)
  const groups = new Map<string, EntryRow[]>()
  for (const row of rows) {
    const at = new Date(row.occurred_at)
    if (row.voided_at || !(at <= now)) continue
    const key = manilaDayKey(at)
    if (key < start) continue
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  return Array.from({ length: count }, (_, i) => {
    const date = shiftDayKey(start, i)
    const { grossSpendingCentavos, returnedCentavos, netSpendingCentavos } = projectFinancial(
      groups.get(date) ?? [],
    )
    return {
      date,
      net: netSpendingCentavos,
      activity: !!(grossSpendingCentavos || returnedCentavos),
    }
  })
}

export function runningSpend(days: SpendingDay[]) {
  let total = 0
  return days.map((day) => {
    total = sumCentavos([total, day.net])
    return { ...day, total }
  })
}
