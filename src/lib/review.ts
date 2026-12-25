import { scheduleFunds } from './schedule-operations'
import { envelopeAvailability } from './budget'
import {
  daysInMonth,
  manilaDayKey,
  manilaMonthKey,
  nextMonthKey,
  prevMonthKey,
  recentMonthKeys,
} from './dates'
import { projectDebts } from './debts'
import { sumCentavos } from './financial'
import { entriesThroughDayOfMonth, summarizeMonth } from './analytics'
import { projectSchedules } from './schedules'
import type { ReviewSnapshot } from '../db/review'

/** Sorts every entry that has happened into its month, in one pass. */
export function rowsByMonth(rows: ReviewSnapshot['rows'], now: Date) {
  const months = new Map<string, ReviewSnapshot['rows']>()
  for (const row of rows) {
    const at = new Date(row.occurred_at)
    if (!(at <= now)) continue
    const key = manilaMonthKey(at)
    const list = months.get(key)
    if (list) list.push(row)
    else months.set(key, [row])
  }
  return months
}

/** The six months on the chart. They stay put while you pick between them. */
export function reviewWindow(month: string, current: string): string[] {
  let months = recentMonthKeys(current, 6)
  while (month < months[0]) months = recentMonthKeys(prevMonthKey(months[0]), 6)
  return months
}

/** While a month is still running, every month is cut to the same dates. */
export function comparableReview(
  byMonth: ReturnType<typeof rowsByMonth>,
  month: string,
  now: Date,
  months = recentMonthKeys(month, 6),
) {
  const current = manilaMonthKey(now)
  const elapsed = Number(manilaDayKey(now).slice(8))
  return months.map((key) => {
    const days = daysInMonth(key)
    const through = [month, key].includes(current) ? Math.min(elapsed, days) : days
    const rows = byMonth.get(key) ?? []
    return {
      month: key,
      through,
      shorter: month === current && days < elapsed,
      summary: summarizeMonth(entriesThroughDayOfMonth(rows, through)),
      /** Every day of the month so far, for showing how it ended. */
      full: summarizeMonth(rows),
    }
  })
}
/** Current funds remain current when the report month changes. */
export function currentFunds(data: ReviewSnapshot, now: Date) {
  const ids = [
    ...new Set([...data.envelopes.map((e) => e.id), ...data.rows.map((r) => r.envelope_id)]),
  ]
  const availability = ids.map((id) => ({
    id,
    ...envelopeAvailability(data.rows, data.audit, id, now),
  }))
  const through = nextMonthKey(manilaMonthKey(now))
  const due = projectSchedules(data.rows, data.audit, now, through).filter(
    (i) =>
      i.occurrence.due_on.slice(0, 7) <= through &&
      !['paid', 'skipped', 'canceled'].includes(i.status),
  )
  const snapshot = scheduleFunds(data.rows, data.audit, now)
  const funded = sumCentavos(due.map(snapshot.backed))
  const signedFree = sumCentavos(availability.map((a) => a.available - a.shortfall))
  const debts = projectDebts(
    data.obligations,
    data.rows.filter((r) => Date.parse(r.occurred_at) <= now.getTime()),
  ).filter(
    (d) =>
      d.obligation.type === 'payable_principal' &&
      d.remaining &&
      d.obligation.due_on &&
      d.obligation.due_on.slice(0, 7) <= through,
  )
  const dueTotal = sumCentavos([...due.map((i) => i.remaining), ...debts.map((d) => d.remaining)])
  return {
    cash: sumCentavos(availability.map((a) => a.balance)),
    held: sumCentavos(availability.map((a) => a.held)),
    reserved: sumCentavos(availability.map((a) => a.reserved ?? 0)),
    free: Math.max(0, signedFree),
    signedFree,
    shortfall: sumCentavos(availability.map((a) => a.shortfall)),
    funded,
    unfunded: sumCentavos([dueTotal, -funded]),
    through,
  }
}
