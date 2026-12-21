import { describe, expect, it } from 'vitest'
import { allowancePerDay } from './allowance'
import { selectedDays, type ScheduleEvent } from './budget'
import { envelopePace, paceReasonText } from './envelope-month'
import type { FinancialMetadata, MovementIntent } from './financial'
import type { EntryRow } from './groups'

function row(over: Partial<EntryRow> = {}): EntryRow {
  return {
    id: crypto.randomUUID(),
    group_id: crypto.randomUUID(),
    kind: 'expense',
    envelope_id: 'needs',
    category_id: 'food',
    amount_centavos: -10_000,
    note: null,
    occurred_at: at('2026-07-24'),
    voided_at: null,
    void_reason: null,
    ...over,
  }
}

/** Manila noon on a day key — never tipped into a neighbour by the +08:00 shift. */
function at(dayKey: string) {
  return `${dayKey}T04:00:00.000Z`
}
const income = (amount_centavos: number, dayKey: string) =>
  row({ kind: 'income', amount_centavos, occurred_at: at(dayKey) })
const expense = (centavos: number, dayKey: string) =>
  row({ amount_centavos: -centavos, occurred_at: at(dayKey) })
const move = (amount_centavos: number, dayKey: string) =>
  row({ kind: 'transfer', amount_centavos, occurred_at: at(dayKey) })
function withIntent(intent: MovementIntent, amount_centavos: number, dayKey: string) {
  const id = crypto.randomUUID()
  const financial: FinancialMetadata = {
    version: 1,
    intent,
    operation_id: id,
    chain_id: id,
    recorded_at: at(dayKey),
  }
  return row({ amount_centavos, occurred_at: at(dayKey), financial })
}

/** Balance is derived from the same rows, as it is on Home. */
function paceOf(
  rows: EntryRow[],
  todayKey: string,
  carried = 0,
  schedule?: ScheduleEvent,
  bills?: ReadonlySet<string>,
) {
  const balance = rows
    .filter((r) => r.envelope_id === 'needs' && r.voided_at === null)
    .reduce((sum, r) => sum + r.amount_centavos, carried)
  const days = selectedDays(todayKey.slice(0, 7), todayKey, schedule, schedule)
  return envelopePace(rows, 'needs', balance, todayKey, days, bills)
}

describe('the bar: what is left of this month’s money', () => {
  it('is full when nothing has been used', () => {
    const pace = paceOf([income(70_000, '2026-07-01')], '2026-07-15')
    expect(pace).toMatchObject({ setAsideCentavos: 70_000, usedCentavos: 0, leftPct: 100 })
  })

  it('counts money carried in from last month', () => {
    const pace = paceOf([expense(20_000, '2026-07-04')], '2026-07-10', 80_000)
    expect(pace).toMatchObject({ setAsideCentavos: 80_000, usedCentavos: 20_000, leftPct: 75 })
  })

  it('does not refill because a small amount came in', () => {
    const before = [income(500_000, '2026-07-01'), expense(400_000, '2026-07-08')]
    expect(paceOf(before, '2026-07-10').leftPct).toBe(20)
    const after = paceOf([...before, income(2_000, '2026-07-10')], '2026-07-10')
    expect(after.leftPct).toBeCloseTo(20.32, 2)
    expect(after.usedCentavos).toBe(400_000)
  })

  it('drops when money is moved out, so a raided envelope does not read as full', () => {
    const pace = paceOf([income(500_000, '2026-07-01'), move(-400_000, '2026-07-08')], '2026-07-10')
    expect(pace).toMatchObject({ setAsideCentavos: 500_000, usedCentavos: 400_000, leftPct: 20 })
  })

  it('nets money moved out and back again', () => {
    const rows = [
      income(500_000, '2026-07-01'),
      move(-100_000, '2026-07-05'),
      move(100_000, '2026-07-06'),
    ]
    expect(paceOf(rows, '2026-07-10')).toMatchObject({ usedCentavos: 0, leftPct: 100 })
  })

  it('treats lent money as used until it is paid back', () => {
    const lent = [
      income(100_000, '2026-07-01'),
      withIntent('lend_principal', -60_000, '2026-07-03'),
    ]
    expect(paceOf(lent, '2026-07-10').leftPct).toBe(40)
    const repaid = [...lent, withIntent('principal_received', 60_000, '2026-07-09')]
    expect(paceOf(repaid, '2026-07-10').leftPct).toBe(100)
  })

  it('treats a balance correction as neither a top-up nor spending', () => {
    const correction = row({
      kind: 'adjustment',
      amount_centavos: -5_000,
      occurred_at: at('2026-07-09'),
    })
    const pace = paceOf([income(70_000, '2026-07-01'), correction], '2026-07-10')
    expect(pace).toMatchObject({ setAsideCentavos: 65_000, usedCentavos: 0, leftPct: 100 })
  })

  it('lets a refund lower what was used, and never below zero', () => {
    const bought = [income(100_000, '2026-07-01'), expense(30_000, '2026-07-03')]
    const partly = [...bought, withIntent('merchant_refund', 10_000, '2026-07-05')]
    expect(paceOf(partly, '2026-07-10').usedCentavos).toBe(20_000)
    const older = [
      income(100_000, '2026-07-01'),
      withIntent('merchant_refund', 10_000, '2026-07-05'),
    ]
    expect(paceOf(older, '2026-07-10')).toMatchObject({
      setAsideCentavos: 110_000,
      usedCentavos: 0,
      leftPct: 100,
    })
  })

  it('reports what was used when the envelope is drawn to exactly zero', () => {
    const pace = paceOf([income(70_000, '2026-07-01'), expense(70_000, '2026-07-10')], '2026-07-16')
    expect(pace).toMatchObject({ setAsideCentavos: 70_000, usedCentavos: 70_000, leftPct: 0 })
  })

  it('is empty, not backwards, when overdrawn', () => {
    const pace = paceOf([income(70_000, '2026-07-01'), expense(80_000, '2026-07-10')], '2026-07-16')
    expect(pace).toMatchObject({
      setAsideCentavos: 70_000,
      usedCentavos: 80_000,
      leftCentavos: -10_000,
      leftPct: 0,
    })
  })

  it('returns zeroes when there is nothing to measure', () => {
    const zeroes = { setAsideCentavos: 0, leftPct: 0, paceCentavos: 0, pacePct: 0 }
    expect(paceOf([], '2026-07-16')).toMatchObject(zeroes)
    expect(paceOf([], '2026-07-16', -5_000)).toMatchObject(zeroes)
  })

  it('ignores voids, other envelopes, other months and unreadable timestamps', () => {
    const rows = [
      income(70_000, '2026-07-01'),
      { ...expense(25_000, '2026-07-10'), voided_at: at('2026-07-11') },
      { ...expense(9_000, '2026-07-10'), envelope_id: 'wants' },
    ]
    const noise = [expense(5_000, '2026-06-30'), row({ occurred_at: 'not a date' })]
    const days = selectedDays('2026-07', '2026-07-16')
    const pace = envelopePace([...rows, ...noise], 'needs', 70_000, '2026-07-16', days)
    expect(pace).toMatchObject({ setAsideCentavos: 70_000, usedCentavos: 0 })
  })
})

describe('the mark: how low it can go tonight and still last the month', () => {
  it('leaves today’s share spendable, so a payday purchase is not already behind', () => {
    const rows = [income(310_000, '2026-07-01'), expense(10_000, '2026-07-01')]
    const pace = paceOf(rows, '2026-07-01')
    expect(pace.paceCentavos).toBe(300_000)
    expect(pace.leftCentavos).toBe(300_000)
  })

  it('agrees with the daily allowance: spending exactly that lands on the mark', () => {
    const rows = [income(310_000, '2026-07-01'), expense(150_000, '2026-07-10')]
    const pace = paceOf(rows, '2026-07-16')
    const allowance = allowancePerDay(pace.leftCentavos, 16)
    expect(pace.leftCentavos - allowance).toBe(pace.paceCentavos)
  })

  it('paces mid-month money from the day it arrived', () => {
    // 20 days from the 12th to the 31st; after the 15th, 16 of them remain.
    const pace = paceOf([income(200_000, '2026-07-12')], '2026-07-15')
    expect(pace.paceCentavos).toBe(160_000)
  })

  it('still reads behind after a small top-up', () => {
    const rows = [
      income(500_000, '2026-07-01'),
      expense(400_000, '2026-07-08'),
      income(2_000, '2026-07-10'),
    ]
    const pace = paceOf(rows, '2026-07-10')
    expect(pace.leftCentavos).toBeLessThan(pace.paceCentavos)
  })

  it('cannot be laundered by covering an overdraft from another envelope', () => {
    const rows = [
      income(500_000, '2026-07-01'),
      expense(520_000, '2026-07-18'),
      move(120_000, '2026-07-20'),
    ]
    const pace = paceOf(rows, '2026-07-20')
    expect(pace.leftPct).toBeCloseTo(16.13, 2)
    expect(pace.leftCentavos).toBeLessThan(pace.paceCentavos)
  })

  it('reaches zero on the last day, when everything left is spendable', () => {
    expect(paceOf([income(70_000, '2026-07-01')], '2026-07-31').paceCentavos).toBe(0)
  })

  it('follows the envelope’s own spending days, as its daily allowance does', () => {
    // July 2026 has 23 weekdays. After Friday the 10th, 15 of them remain, and
    // the weekend that follows asks for nothing.
    const weekdays: ScheduleEvent = {
      type: 'schedule',
      key: 'schedule:needs',
      previous_event_id: null,
      envelope_id: 'needs',
      month: '2026-07',
      weekdays: [1, 2, 3, 4, 5],
      remaining_days: null,
      excluded: [],
      extra: [],
    }
    const rows = [income(230_000, '2026-07-01')]
    expect(paceOf(rows, '2026-07-10', 0, weekdays).paceCentavos).toBe(150_000)
    expect(paceOf(rows, '2026-07-12', 0, weekdays).paceCentavos).toBe(150_000)
    const noneLeft = { ...weekdays, remaining_days: 0 }
    expect(paceOf(rows, '2026-07-10', 0, noneLeft).paceCentavos).toBe(0)
  })

  it('stays inside the bar when last month ended overdrawn', () => {
    const pace = paceOf([income(500_000, '2026-07-30')], '2026-07-30', -50_000)
    expect(pace.paceCentavos).toBeGreaterThanOrEqual(0)
    expect(pace.paceCentavos).toBeLessThanOrEqual(pace.setAsideCentavos)
  })
})

/**
 * Spend exactly the daily allowance every day from `from` to `to`, adding
 * `extra` rows on their day first. Returns the biggest "over pace" seen.
 */
function worstOverPace(
  start: EntryRow[],
  from: number,
  to: number,
  carried = 0,
  extra: Record<number, EntryRow[]> = {},
) {
  const rows = [...start]
  let worst = 0
  for (let day = from; day <= to; day++) {
    const today = `2026-07-${String(day).padStart(2, '0')}`
    rows.push(...(extra[day] ?? []))
    const morning = paceOf(rows, today, carried)
    const allowance = allowancePerDay(Math.max(0, morning.leftCentavos), 32 - day)
    if (allowance > 0) rows.push(expense(allowance, today))
    const night = paceOf(rows, today, carried)
    worst = Math.max(worst, night.paceCentavos - night.leftCentavos)
  }
  return { rows, worst }
}

describe('moving money out: a smaller budget, not overspending', () => {
  // ₱1,000 a day for the first 14 days of a ₱31,000 month is exactly on pace.
  const onPace = () => [
    income(3_100_000, '2026-07-01'),
    ...Array.from({ length: 14 }, (_, i) =>
      expense(100_000, `2026-07-${String(i + 1).padStart(2, '0')}`),
    ),
  ]

  it('stays on pace after moving spare money to Savings', () => {
    const { worst } = worstOverPace(onPace(), 15, 31, 0, {
      15: [move(-200_000, '2026-07-15')],
    })
    expect(worst).toBeLessThanOrEqual(0)
  })

  it('stays on pace after covering another envelope', () => {
    const cover = withIntent('envelope_transfer', -500_000, '2026-07-20')
    const { worst } = worstOverPace([income(3_100_000, '2026-07-01')], 1, 31, 0, { 20: [cover] })
    expect(worst).toBeLessThanOrEqual(0)
  })

  it('still counts the money moved out as used on the bar', () => {
    const rows = [...onPace(), move(-200_000, '2026-07-15')]
    expect(paceOf(rows, '2026-07-15').usedCentavos).toBe(1_600_000)
  })

  it('still catches spending faster than the new allowance', () => {
    const rows = [...onPace(), move(-200_000, '2026-07-15'), expense(300_000, '2026-07-15')]
    const pace = paceOf(rows, '2026-07-15')
    expect(pace.leftCentavos).toBeLessThan(pace.paceCentavos)
  })
})

describe('starting the month overdrawn', () => {
  it('pays the overdraft from the payday, then stays on pace', () => {
    // Red until the 10th, so Home shows no mark before then.
    const { worst } = worstOverPace([], 10, 31, -500_000, {
      10: [income(4_000_000, '2026-07-10')],
    })
    expect(worst).toBeLessThanOrEqual(0)
  })

  it('paces only what the payday left after the overdraft', () => {
    // ₱35,000 left over, 22 days from the 10th; after the 10th, 21 remain.
    const pace = paceOf([income(4_000_000, '2026-07-10')], '2026-07-10', -500_000)
    expect(pace.paceCentavos).toBe(Math.floor((3_500_000 * 21) / 22))
  })

  it('still catches overspending after the payday', () => {
    const rows = [income(4_000_000, '2026-07-10'), expense(500_000, '2026-07-11')]
    const pace = paceOf(rows, '2026-07-11', -500_000)
    expect(pace.leftCentavos).toBeLessThan(pace.paceCentavos)
  })
})

describe('the reason shown under "over pace"', () => {
  const july = (day: number) => `2026-07-${String(day).padStart(2, '0')}`
  const dailySpend = (centavos: number, from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => expense(centavos, july(from + i)))

  it('names one big day, even weeks later when every day since was in budget', () => {
    // ₱1,000 a day, then ₱5,000 on the 5th, then exactly the allowance.
    const start = [
      income(3_100_000, july(1)),
      ...dailySpend(100_000, 1, 4),
      expense(500_000, july(5)),
    ]
    const { rows } = worstOverPace(start, 6, 20)
    const pace = paceOf(rows, july(20))
    expect(pace.leftCentavos).toBeLessThan(pace.paceCentavos)
    expect(pace.behind).toEqual({ kind: 'day', dayKey: july(5), spentCentavos: 500_000 })
  })

  it('gives the daily average when the overspending is spread out', () => {
    // ₱1,200 a day against an even ₱1,000.
    const rows = [income(3_100_000, july(1)), ...dailySpend(120_000, 1, 10)]
    expect(paceOf(rows, july(10)).behind).toEqual({
      kind: 'steady',
      averageCentavos: 120_000,
      paceCentavos: 100_000,
    })
  })

  it('counts the even pace from payday, not from the 1st', () => {
    // Nothing until a ₱22,000 payday on the 10th: ₱1,000 a day from then.
    const rows = [income(2_200_000, july(10)), ...dailySpend(120_000, 10, 14)]
    expect(paceOf(rows, july(14)).behind).toEqual({
      kind: 'steady',
      averageCentavos: 120_000,
      paceCentavos: 100_000,
    })
  })

  it('never blames a scheduled bill', () => {
    const bill = expense(1_000_000, july(1))
    const rows = [income(4_100_000, july(1)), bill, ...dailySpend(120_000, 1, 10)]
    const pace = paceOf(rows, july(10), 0, undefined, new Set([bill.group_id]))
    expect(pace.behind).toMatchObject({ kind: 'steady', averageCentavos: 120_000 })
  })

  it('is empty when on pace', () => {
    const rows = [income(3_100_000, july(1)), ...dailySpend(100_000, 1, 10)]
    expect(paceOf(rows, july(10)).behind).toBeNull()
  })

  it('reads as one plain line', () => {
    const day = { kind: 'day', dayKey: july(5), spentCentavos: 500_000 } as const
    expect(paceReasonText(day, july(20))).toBe('Mostly from ₱5,000.00 spent on Jul 5')
    expect(paceReasonText(day, july(5))).toBe('Mostly from ₱5,000.00 spent today')
    expect(
      paceReasonText({ kind: 'steady', averageCentavos: 120_000, paceCentavos: 100_000 }, july(10)),
    ).toBe('Averaging ₱1,200.00 a day; the pace is ₱1,000.00')
  })
})

describe('scheduled bills: used, but not paced', () => {
  /** ₱6,100 in, a ₱3,000 bill, and ₱100 a day for the remaining ₱3,100. */
  const bill = expense(300_000, '2026-07-01')
  const bills = new Set([bill.group_id])
  const days = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      expense(10_000, `2026-07-${String(i + 1).padStart(2, '0')}`),
    )

  it.each([1, 15, 25, 31])('is exactly on the mark on day %i of a perfect month', (day) => {
    const rows = [income(610_000, '2026-07-01'), bill, ...days(day)]
    const today = `2026-07-${String(day).padStart(2, '0')}`
    const pace = paceOf(rows, today, 0, undefined, bills)
    expect(pace.paceCentavos).toBe(pace.leftCentavos)
    // The bar still shows the bill as used.
    expect(pace).toMatchObject({
      setAsideCentavos: 610_000,
      usedCentavos: 300_000 + day * 10_000,
    })
  })

  it('still catches everyday overspending on top of the bill', () => {
    const rows = [income(610_000, '2026-07-01'), bill, ...days(15), expense(50_000, '2026-07-15')]
    const pace = paceOf(rows, '2026-07-15', 0, undefined, bills)
    expect(pace.paceCentavos - pace.leftCentavos).toBe(50_000)
  })

  it('counts an unlinked purchase of the same size', () => {
    const pace = paceOf([income(610_000, '2026-07-01'), bill], '2026-07-01')
    expect(pace.leftCentavos).toBeLessThan(pace.paceCentavos)
  })

  it('takes the bill from money already there, so a later payday is paced in full', () => {
    // Nothing of the ₱3,000 carried in survives the bill. After the 15th, 16 of
    // the payday's 20 days remain.
    const rows = [bill, income(200_000, '2026-07-12')]
    expect(paceOf(rows, '2026-07-15', 300_000, undefined, bills).paceCentavos).toBe(160_000)
  })

  it('follows a corrected payment through its chain', () => {
    const fixed = withIntent('purchase', -300_000, '2026-07-01')
    fixed.financial!.chain_id = bill.group_id
    const rows = [
      income(610_000, '2026-07-01'),
      { ...bill, voided_at: at('2026-07-02') },
      fixed,
      ...days(10),
    ]
    const pace = paceOf(rows, '2026-07-10', 0, undefined, bills)
    expect(pace.paceCentavos).toBe(pace.leftCentavos)
  })

  it('paces money refunded from a bill, and only that', () => {
    const refund = withIntent('merchant_refund', 100_000, '2026-07-05')
    refund.financial!.origin_group_id = bill.group_id
    // ₱6,100 in and ₱2,000 of bills leaves ₱4,100 for the month.
    const rows = [income(610_000, '2026-07-01'), bill, refund]
    const pace = paceOf(rows, '2026-07-10', 0, undefined, bills)
    expect(pace.paceCentavos).toBe(Math.floor((410_000 * 21) / 31))
  })

  it('does not let a bill refund hide everyday spending', () => {
    const refund = withIntent('merchant_refund', 300_000, '2026-07-05')
    refund.financial!.origin_group_id = bill.group_id
    const rows = [income(310_000, '2026-07-01'), bill, refund, expense(200_000, '2026-07-06')]
    const pace = paceOf(rows, '2026-07-10', 0, undefined, bills)
    expect(pace).toMatchObject({ usedCentavos: 200_000, leftCentavos: 110_000 })
    expect(pace.paceCentavos).toBe(210_000)
  })
})

describe('hasSpending', () => {
  it('holds across the turn of the month, when nothing has been spent yet', () => {
    const pace = paceOf([expense(5_000, '2026-06-20')], '2026-07-01', 70_000)
    expect(pace.hasSpending).toBe(true)
    expect(pace.usedCentavos).toBe(0)
  })

  it('forgets spending older than the lookback, so one old raid stops speaking', () => {
    expect(paceOf([expense(20_000, '2026-04-02')], '2026-07-16', 70_000).hasSpending).toBe(false)
  })

  it('is not set by a transfer or a voided purchase', () => {
    const rows = [
      move(-5_000, '2026-07-05'),
      { ...expense(5_000, '2026-07-10'), voided_at: at('2026-07-11') },
    ]
    expect(paceOf(rows, '2026-07-16', 70_000).hasSpending).toBe(false)
  })
})
