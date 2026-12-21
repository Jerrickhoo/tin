// "How much of this month's money is left here, and will it last?" — the bar
// under every envelope on Home.
//
//   full bar = everything the envelope had to work with THIS MONTH
//   fill     = what is left of it (always exactly the balance on the card)
//   mark     = how low the fill can go by tonight and still last the month
//
// THE WINDOW IS THE MONTH, NOT THE LAST TOP-UP. An earlier version restarted the
// bar at every income entry, which broke in both directions:
//
//   - Spend ₱4,000 of ₱5,000 and the bar read 20%. Log ₱20 of income and it
//     jumped to 100%, because the ₱4,000 now sat before the new starting line.
//     Income is split across every envelope, so one small entry refilled them
//     all at once.
//   - Money transferred out left no trace. Moving ₱4,000 of ₱5,000 out of
//     Savings shrank the full bar along with the fill, so a raided envelope
//     still read 100%.
//
// The daily allowance and "days left" beside the bar both run to the end of the
// calendar month, so the bar now measures the same stretch of time they do.
//
// Mid-month money still gets a fair mark: each amount is paced from the day IT
// arrived (see `paceCentavos`). A payday on the 12th is not expected to be half
// gone by the 15th, and a ₱20 top-up moves the mark by about ₱20.
//
// Scheduled bills are used money but not paced money. Rent paid on the 1st is
// the plan working, so counting it against a daily rate called a perfect month
// "over pace" until the 30th. The mark spreads only what the bills left over.
//
// Money moved out (to Savings, or to cover another envelope) leaves the mark on
// the day it leaves. It shrinks the budget from then on; it is not overspending.
// An overdraft carried in from last month is paid from the first money in.
//
// The fill is never a share of ALL money against the 70/20/10 plan. That was the
// first version, and it punished a textbook month — see roadmap §11.1.
//
// Pure — no React, no IO, no clock of its own.

import { manilaDayKey, shiftDayKey } from './dates'
import type { EntryRow } from './groups'
import { intentOf, projectFinancial, sumCentavos } from './financial'
import { formatPHP } from './money'

/**
 * How far back `hasSpending` looks for evidence that an envelope gets spent
 * from. Deliberately NOT the caller's read window and NOT the month.
 *
 * The read window is ~13 months, sized for the streak, and scanning all of it
 * made this flag nearly always true: one ₱200 withdrawal from Savings eleven
 * months ago switched on a daily rate that then never went away — the exact
 * invitation the flag exists to withhold.
 *
 * Scoping it to the month instead would fail the other way: on the 1st nothing
 * has been spent yet, so Needs would hide its daily rate and its mark on the day
 * they are most worth having.
 *
 * Sixty days is about two income cycles: long enough that a frugal month cannot
 * make a spending envelope look like a savings one, short enough that a single
 * old raid stops speaking for the envelope forever.
 */
export const SPENDING_LOOKBACK_DAYS = 60

export interface EnvelopePace {
  /** everything the envelope had to work with this month; the full bar */
  setAsideCentavos: number
  /** what is left of it — always exactly the current balance */
  leftCentavos: number
  /** net spending plus net money moved out this month, never negative */
  usedCentavos: number
  /** `left / setAside` as 0–100; the fill */
  leftPct: number
  /** the lowest level for tonight that still lasts the month at an even rate */
  paceCentavos: number
  /** `pace / setAside` as 0–100; the mark */
  pacePct: number
  /**
   * Whether money has been spent from this envelope in the last
   * `SPENDING_LOOKBACK_DAYS`.
   *
   * The one honest way to tell a spending envelope from a savings one without
   * asking. Home uses it to suppress the daily allowance and the mark, because
   * "₱82.66/day" on an envelope you never spend from is an invitation to start.
   * Category presence cannot stand in for this — the starter seed gives Savings
   * a "Stash" category, so every envelope looks spendable from the schema.
   */
  hasSpending: boolean
  /** Why the envelope is over pace, or null when it is not. */
  behind: PaceReason | null
}

/**
 * The reason shown under "over pace".
 *
 * `day`: one day's spending explains at least half of the gap.
 * `steady`: no single day does, so it compares the daily average with the
 * even pace, both counted from the day the envelope first had money to pace.
 */
export type PaceReason =
  | { kind: 'day'; dayKey: string; spentCentavos: number }
  | { kind: 'steady'; averageCentavos: number; paceCentavos: number }

/** The month's spendable days — `selectedDays()` in lib/budget.ts, unchanged. */
export interface SpendingDays {
  /** every spendable day key in the month, ascending */
  dates: readonly string[]
  /**
   * How many are left, today included. May be a count the user typed in, which
   * stays put until they change it. That still divides a balance, but it cannot
   * be compared with the days already gone, so Home draws no mark for one.
   */
  remaining: number
}

const SPENDING = new Set(['purchase', 'merchant_refund', 'expense_reimbursement'])

/**
 * Money that moves in or out without being income or spending. Account transfers
 * are absent on purpose: Cash ↔ Online is two legs inside one envelope, so it
 * never changes what the envelope holds.
 */
const MOVES = new Set([
  'envelope_transfer',
  'lend_principal',
  'borrow_principal',
  'principal_received',
  'principal_paid',
])

function isNewMoney(row: EntryRow): boolean {
  const intent = intentOf(row)
  return (
    intent === 'ordinary_income' ||
    intent === 'opening_balance' ||
    // Opening balances recorded before entries carried financial metadata.
    (row.kind === 'adjustment' && !row.financial && row.note === 'Opening balance')
  )
}

/**
 * The envelope's month so far.
 *
 * `setAside = balance + used` is an identity rather than a second measurement,
 * so `left + used = setAside` can never drift and the fill cannot leave its own
 * track. Whatever was carried in from last month falls out of the same sum.
 * Balance corrections land there too, as if the money had always been (or never
 * been) there: a correction is not a top-up and not spending.
 *
 * Moves are netted over the month, so money moved out and back again leaves the
 * bar where it started instead of reading as used.
 *
 * An overdrawn envelope keeps its real `setAside` with an empty fill. One with
 * nothing to measure (never funded, or still underwater from last month) returns
 * zeroes, because 0/0 is not a width.
 *
 * `billChains` are the purchases that paid a scheduled bill, from
 * `billPaymentChains()` in lib/schedules.ts. They count as used and leave the
 * mark alone.
 */
export function envelopePace(
  rows: readonly EntryRow[],
  envelopeId: string,
  balanceCentavos: number,
  todayKey: string,
  days: SpendingDays,
  billChains: ReadonlySet<string> = new Set(),
): EnvelopePace {
  const monthStart = `${todayKey.slice(0, 7)}-01`
  const spendingSince = shiftDayKey(todayKey, -SPENDING_LOOKBACK_DAYS)

  const isBill = (row: EntryRow) => billChains.has(row.financial?.chain_id ?? row.group_id)
  // A return names the group it came from, not the chain, and the bill may have
  // been paid in an earlier month, so this looks at every row.
  const billGroups = new Set(rows.filter(isBill).map((row) => row.group_id))

  let hasSpending = false
  const spending: EntryRow[] = []
  const newMoney: { dayKey: string; centavos: number }[] = []
  const moves: { dayKey: string; centavos: number }[] = []
  for (const row of rows) {
    if (row.envelope_id !== envelopeId || row.voided_at !== null) continue
    const at = new Date(row.occurred_at)
    if (Number.isNaN(at.getTime())) continue
    const dayKey = manilaDayKey(at)
    if (dayKey > todayKey) continue
    const intent = intentOf(row)
    if (intent === 'purchase' && dayKey >= spendingSince) hasSpending = true
    if (dayKey < monthStart) continue
    if (SPENDING.has(intent)) spending.push(row)
    else if (MOVES.has(intent)) moves.push({ dayKey, centavos: row.amount_centavos })
    else if (isNewMoney(row) && row.amount_centavos > 0)
      newMoney.push({ dayKey, centavos: row.amount_centavos })
  }

  const netMoved = sumCentavos(moves.map((move) => move.centavos))
  // Returns can exceed the month's purchases (a refund for something bought last
  // month). That is extra money to work with, not negative spending.
  const netSpent = (of: EntryRow[]) => Math.max(0, projectFinancial(of).netSpendingCentavos)
  const spentCentavos = netSpent(spending)
  const usedCentavos = sumCentavos([spentCentavos, Math.max(0, -netMoved)])
  // Bills net of their own returns: whatever everyday spending does not explain.
  const everyday = spending.filter(
    (row) => !isBill(row) && !billGroups.has(row.financial?.origin_group_id ?? ''),
  )
  const billsCentavos = Math.max(0, spentCentavos - netSpent(everyday))
  const setAsideCentavos = sumCentavos([balanceCentavos, usedCentavos])
  if (setAsideCentavos <= 0) {
    return {
      setAsideCentavos: 0,
      leftCentavos: balanceCentavos,
      usedCentavos,
      leftPct: 0,
      paceCentavos: 0,
      pacePct: 0,
      hasSpending,
      behind: null,
    }
  }

  // The share of money that arrived on `dayKey` which should outlast today.
  // Counted to TONIGHT, not this morning: today's share is yours to spend, so
  // buying lunch on payday must not read as already behind. It also makes the
  // mark agree with the daily allowance — spend exactly today's allowance while
  // on pace and the fill lands on the mark.
  const isSpendingDay = days.dates.includes(todayKey)
  const afterToday = Math.max(0, days.remaining - (isSpendingDay ? 1 : 0))
  const shareLeft = (dayKey: string) => {
    const before = days.dates.filter((date) => date >= dayKey && date < todayKey).length
    const run = before + days.remaining
    return run > 0 ? afterToday / run : 0
  }

  // What the envelope started the month with (negative if it began overdrawn).
  const arrivedLater = sumCentavos([...newMoney, ...moves].map((money) => money.centavos))
  const startedWith = balanceCentavos + spentCentavos - arrivedLater
  // Money moved in or out counts from the day it moved. Moving money out lowers
  // what has to last from then on, so it is not read as spending too fast.
  const arrivals = [
    { dayKey: monthStart, centavos: Math.max(0, startedWith) },
    ...newMoney,
    ...moves,
  ].sort((a, b) => a.dayKey.localeCompare(b.dayKey))
  // Bills, and any overdraft carried in, are paid from the first money that
  // comes in. A payday after the rent, or after a red month, is paced in full
  // for whatever is left of it.
  let toCover = billsCentavos + Math.max(0, -startedWith)
  let pace = 0
  let paced = 0
  let firstDay: string | null = null
  for (const { dayKey, centavos } of arrivals) {
    const covered = Math.min(toCover, Math.max(0, centavos))
    toCover -= covered
    pace += (centavos - covered) * shareLeft(dayKey)
    paced += centavos - covered
    if (firstDay === null && centavos - covered > 0) firstDay = dayKey
  }
  const paceCentavos = Math.min(setAsideCentavos, Math.max(0, Math.floor(pace)))

  // The even pace let you use this much by tonight.
  const allowedCentavos = paced - pace
  const daysCounted = days.dates.filter(
    (date) => date >= (firstDay ?? todayKey) && date <= todayKey,
  ).length

  return {
    setAsideCentavos,
    leftCentavos: balanceCentavos,
    usedCentavos,
    leftPct: (Math.max(0, balanceCentavos) / setAsideCentavos) * 100,
    paceCentavos,
    pacePct: (paceCentavos / setAsideCentavos) * 100,
    hasSpending,
    behind: whyBehind(
      everyday,
      paceCentavos - balanceCentavos,
      allowedCentavos,
      daysCounted,
      netSpent,
    ),
  }
}

/**
 * Find the plainest true reason for being over pace.
 *
 * A day gets the blame only if it ran at least half the gap above an ordinary
 * day. Otherwise the spending is spread out, so the average says it better.
 */
function whyBehind(
  everyday: readonly EntryRow[],
  gapCentavos: number,
  allowedCentavos: number,
  daysCounted: number,
  netSpent: (rows: EntryRow[]) => number,
): PaceReason | null {
  if (gapCentavos <= 0 || daysCounted < 1) return null

  const byDay = new Map<string, EntryRow[]>()
  for (const row of everyday) {
    const dayKey = manilaDayKey(new Date(row.occurred_at))
    byDay.set(dayKey, [...(byDay.get(dayKey) ?? []), row])
  }
  const perDay = [...byDay].map(([dayKey, rows]) => ({ dayKey, centavos: netSpent(rows) }))
  const total = sumCentavos(perDay.map((day) => day.centavos))

  // Biggest day first; the earlier one wins a tie.
  const biggest = perDay.sort(
    (a, b) => b.centavos - a.centavos || a.dayKey.localeCompare(b.dayKey),
  )[0]
  if (biggest && biggest.centavos > 0) {
    const ordinaryDay = daysCounted > 1 ? (total - biggest.centavos) / (daysCounted - 1) : 0
    if (biggest.centavos - ordinaryDay >= gapCentavos / 2)
      return { kind: 'day', dayKey: biggest.dayKey, spentCentavos: biggest.centavos }
  }
  const averageCentavos = Math.floor(total / daysCounted)
  const paceCentavos = Math.max(0, Math.floor(allowedCentavos / daysCounted))
  // Rounding can make the two look equal; then there is nothing honest to say.
  if (averageCentavos <= paceCentavos) return null
  return { kind: 'steady', averageCentavos, paceCentavos }
}

const shortDay = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  month: 'short',
  day: 'numeric',
})

/** The reason as one plain line, e.g. "Mostly from ₱5,000.00 spent on Jul 5". */
export function paceReasonText(reason: PaceReason, todayKey: string): string {
  if (reason.kind === 'steady')
    return `Averaging ${formatPHP(reason.averageCentavos)} a day; the pace is ${formatPHP(
      reason.paceCentavos,
    )}`
  const when =
    reason.dayKey === todayKey
      ? 'today'
      : `on ${shortDay.format(new Date(`${reason.dayKey}T12:00:00+08:00`))}`
  return `Mostly from ${formatPHP(reason.spentCentavos)} spent ${when}`
}
