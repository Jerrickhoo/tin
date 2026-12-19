import { formatPHP } from './money'
import { manilaDayKey, manilaMonthKey, shiftDayKey } from './dates'
import { sumCentavos, type LedgerAudit } from './financial'
import type { EntryRow } from './groups'
import { scheduleFunds } from './schedule-operations'
import type { DueItem, ScheduleDefinition } from './schedules'

export function isOutstanding(item: DueItem) {
  return !['paid', 'canceled', 'skipped'].includes(item.status)
}
export function planPrice(plan: ScheduleDefinition) {
  return sumCentavos([plan.amounts[0], plan.fees[0]])
}
export function estimatedYear(plan: ScheduleDefinition) {
  const cycles = { weekly: 52, monthly: 12, quarterly: 4, yearly: 1 }
  return planPrice(plan) * cycles[plan.cycle ?? 'monthly']
}

export function subscriptionSummary(plans: ScheduleDefinition[], items: DueItem[], now: Date) {
  const subscriptions = plans.filter((d) => d.kind === 'subscription')
  const active = subscriptions.filter((d) => d.state === 'active')
  const yearly = sumCentavos(active.map(estimatedYear))
  const today = manilaDayKey(now)
  const bills = items.filter((i) => i.definition.kind === 'subscription')
  const current = bills.filter((i) => i.occurrence.due_on.startsWith(manilaMonthKey(now)))
  const unpaid = bills.filter(isOutstanding)
  const week = unpaid.filter((i) => i.occurrence.due_on <= shiftDayKey(today, 7))
  const month = unpaid.filter((i) => i.occurrence.due_on <= shiftDayKey(today, 30))
  return {
    active: active.length,
    paused: subscriptions.filter((d) => d.state === 'paused').length,
    monthly: Math.round(yearly / 12),
    yearly,
    week,
    month,
    dueSoon: new Set(week.map((i) => i.definition.schedule_id)).size,
    paid: sumCentavos(current.map((i) => i.paid)),
    remaining: sumCentavos(current.filter(isOutstanding).map((i) => i.remaining)),
    completed: current.filter((i) => i.status === 'paid').length,
    count: current.filter((i) => isOutstanding(i) || i.status === 'paid').length,
  }
}

// Account balances and envelope budgets constrain the same payments independently.
// Reservations already reduced available budget. Only the uncovered part uses free funds.
export function combinedFunding(
  items: DueItem[],
  rows: readonly EntryRow[],
  audit: readonly LedgerAudit[],
  now: Date,
  funds = scheduleFunds(rows, audit, now),
) {
  const accounts = new Map<string, number>(),
    budgets = new Map<string, number>()
  const due = items.filter(isOutstanding)
  for (const i of due) {
    const { money_type, envelope_id } = i.definition
    accounts.set(money_type, sumCentavos([accounts.get(money_type) ?? 0, i.remaining]))
    budgets.set(
      envelope_id,
      sumCentavos([budgets.get(envelope_id) ?? 0, i.remaining, -funds.backed(i)]),
    )
  }
  const accountShortfall = sumCentavos(
    [...accounts].map(([account, needed]) => {
      return Math.max(0, needed - funds.balance(account))
    }),
  )
  const budgetShortfall = sumCentavos(
    [...budgets].map(([envelope, needed]) => {
      return Math.max(0, needed - Math.max(0, funds.free(envelope)))
    }),
  )
  return {
    accountShortfall,
    budgetShortfall,
    needed: sumCentavos(due.map((i) => i.remaining)),
    reserved: sumCentavos(due.map((i) => i.reserved)),
    backed: sumCentavos(due.map(funds.backed)),
  }
}

export function shortDate(date: string) {
  return new Intl.DateTimeFormat('en-PH', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(date + 'T00:00:00Z'))
}
export function costLabel(plan: ScheduleDefinition) {
  const annual = estimatedYear(plan)
  return formatPHP(Math.round(annual / 12)) + ' / mo · ' + formatPHP(annual) + ' / yr'
}
