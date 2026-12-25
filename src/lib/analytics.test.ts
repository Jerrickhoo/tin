import { describe, expect, it } from 'vitest'
import {
  categoryMoves,
  comparableSpanDay,
  entriesThroughDayOfMonth,
  monthPace,
  OTHER,
  PROJECTION_MIN_DAYS,
  spendBreakdown,
  spendTrend,
  splitAdherence,
  summarizeMonth,
  UNCATEGORIZED,
} from './analytics'
import type { EntryRow } from './groups'

let n = 0
function row(partial: Partial<EntryRow>): EntryRow {
  n += 1
  return {
    id: `id-${n}`,
    group_id: `g-${n}`,
    kind: 'expense',
    envelope_id: 'needs',
    category_id: null,
    amount_centavos: -100,
    note: null,
    occurred_at: '2026-07-10T04:00:00.000Z',
    voided_at: null,
    void_reason: null,
    ...partial,
  }
}

describe('summarizeMonth', () => {
  const rows: EntryRow[] = [
    // ₱1,000 income split 70/20/10
    row({ kind: 'income', envelope_id: 'needs', amount_centavos: 70000 }),
    row({ kind: 'income', envelope_id: 'savings', amount_centavos: 20000 }),
    row({ kind: 'income', envelope_id: 'wants', amount_centavos: 10000 }),
    // spending: ₱250 food (needs), ₱100 games (wants)
    row({ kind: 'expense', envelope_id: 'needs', category_id: 'food', amount_centavos: -25000 }),
    row({ kind: 'expense', envelope_id: 'wants', category_id: 'games', amount_centavos: -10000 }),
    // ₱50 transfer savings → needs: must NOT touch the top line
    row({ kind: 'transfer', envelope_id: 'savings', amount_centavos: -5000 }),
    row({ kind: 'transfer', envelope_id: 'needs', amount_centavos: 5000 }),
    // opening balance: own line
    row({ kind: 'adjustment', envelope_id: 'savings', amount_centavos: 300000 }),
    // voided expense: invisible everywhere
    row({
      kind: 'expense',
      envelope_id: 'needs',
      category_id: 'food',
      amount_centavos: -99900,
      voided_at: '2026-07-11T00:00:00.000Z',
    }),
  ]
  const s = summarizeMonth(rows)

  it('computes top-line income/spending/net with transfers excluded', () => {
    expect(s.incomeCentavos).toBe(100000)
    expect(s.spendingCentavos).toBe(35000)
    expect(s.netCentavos).toBe(65000)
  })

  it('keeps adjustments on their own line', () => {
    expect(s.adjustmentNetCentavos).toBe(300000)
  })

  it('per-envelope flows DO include transfers and adjustments', () => {
    expect(s.perEnvelope.get('needs')).toEqual({ inflowCentavos: 75000, outflowCentavos: 25000 })
    expect(s.perEnvelope.get('savings')).toEqual({
      inflowCentavos: 320000,
      outflowCentavos: 5000,
    })
  })

  it('per-category is expenses only', () => {
    expect(s.perCategory.get('food')).toBe(25000)
    expect(s.perCategory.get('games')).toBe(10000)
    expect(s.perCategory.size).toBe(2)
  })

  it('ignores voided rows everywhere', () => {
    expect(s.spendingCentavos).toBe(35000) // not 134900
  })

  it('accounts for expenses with no category instead of dropping them', () => {
    const withOrphan = summarizeMonth([
      ...rows,
      row({ kind: 'expense', category_id: null, amount_centavos: -5000 }),
    ])
    expect(withOrphan.uncategorizedCentavos).toBe(5000)
    // the invariant the old code silently broke
    const categorised = [...withOrphan.perCategory.values()].reduce((a, b) => a + b, 0)
    expect(categorised + withOrphan.uncategorizedCentavos).toBe(withOrphan.spendingCentavos)
  })
})

describe('spendBreakdown', () => {
  function summary(perCategory: [string, number][], uncategorized = 0) {
    const map = new Map(perCategory)
    const spendingCentavos = [...map.values()].reduce((a, b) => a + b, 0) + uncategorized
    return { perCategory: map, uncategorizedCentavos: uncategorized, spendingCentavos }
  }

  it('scales against TOTAL spending, not the biggest category', () => {
    // The regression this whole change exists for: under max-scaling both of
    // these render an identical full-width top bar.
    const dominant = spendBreakdown(
      summary([
        ['food', 400000],
        ['fare', 10000],
      ]),
    )
    const even = spendBreakdown(
      summary([
        ['food', 100000],
        ['fare', 90000],
        ['load', 90000],
      ]),
    )
    expect(dominant.slices[0].shareBp).toBe(9756) // 97.56% of the month
    expect(even.slices[0].shareBp).toBe(3572) // 35.72% — a visibly different bar
  })

  it('always sums to exactly 100%', () => {
    // thirds: naive rounding gives 3333*3 = 9999
    const b = spendBreakdown(
      summary([
        ['a', 1000],
        ['b', 1000],
        ['c', 1000],
      ]),
    )
    expect(b.slices.reduce((sum, s) => sum + s.shareBp, 0)).toBe(10000)
    expect(b.slices.map((s) => s.percent)).toEqual([34, 33, 33])
  })

  it('folds the long tail into one Other row, counting what it hid', () => {
    const many: [string, number][] = Array.from({ length: 11 }, (_, i) => [
      `cat-${String(i).padStart(2, '0')}`,
      (11 - i) * 1000,
    ])
    const b = spendBreakdown(summary(many), 7)
    expect(b.slices).toHaveLength(8)
    const other = b.slices.at(-1)!
    expect(other.key).toBe(OTHER)
    expect(other.rolledUp).toBe(4)
    expect(other.centavos).toBe(4000 + 3000 + 2000 + 1000)
  })

  it('keeps uncategorized as its own row, never inside Other', () => {
    const many: [string, number][] = Array.from({ length: 9 }, (_, i) => [`cat-${i}`, 1000])
    const b = spendBreakdown(summary(many, 5000), 7)
    const uncategorized = b.slices.find((s) => s.key === UNCATEGORIZED)
    expect(uncategorized?.centavos).toBe(5000)
    expect(b.slices.find((s) => s.key === OTHER)?.rolledUp).toBe(2)
    expect(b.slices.reduce((sum, s) => sum + s.shareBp, 0)).toBe(10000)
  })

  it('never changes a percent when the tail is folded or opened', () => {
    const amounts = [12346, 11046, 9746, 8446, 7146, 5846, 4546, 3246]
    const month = summary(amounts.map((centavos, i) => ['cat-' + i, centavos]))
    const open = spendBreakdown(month, Infinity).slices.map((s) => s.percent)
    const folded = spendBreakdown(month, 4).slices.map((s) => s.percent)
    expect(open).toEqual([20, 18, 16, 14, 11, 9, 7, 5])
    expect(folded).toEqual([20, 18, 16, 14, 11 + 9 + 7 + 5])
  })

  it('is empty and safe on a month with no spending', () => {
    const b = spendBreakdown(summary([]))
    expect(b.slices).toEqual([])
    expect(b.totalCentavos).toBe(0)
  })

  it('orders ties deterministically so bars do not swap between renders', () => {
    const a = spendBreakdown(
      summary([
        ['zeta', 1000],
        ['alpha', 1000],
      ]),
    )
    expect(a.slices.map((s) => s.key)).toEqual(['alpha', 'zeta'])
  })
})

describe('categoryMoves', () => {
  it('ranks by absolute change and includes categories that dropped to zero', () => {
    const current = new Map([
      ['food', 30000],
      ['games', 5000],
    ])
    const previous = new Map([
      ['food', 20000],
      ['fare', 40000],
    ])
    const moves = categoryMoves(current, previous)
    expect(moves[0]).toMatchObject({ categoryId: 'fare', deltaCentavos: -40000 })
    expect(moves[1]).toMatchObject({ categoryId: 'food', deltaCentavos: 10000 })
    expect(moves[2]).toMatchObject({ categoryId: 'games', deltaCentavos: 5000 })
  })

  it('drops unchanged categories — a flat line is not a move', () => {
    const same = new Map([['food', 20000]])
    expect(categoryMoves(same, new Map(same))).toEqual([])
  })
})

describe('monthPace', () => {
  it('projects a straight line from the days elapsed', () => {
    const pace = monthPace(150000, 10, 31)
    expect(pace.perDayCentavos).toBe(15000)
    expect(pace.projectedCentavos).toBe(465000)
    expect(pace.isPartial).toBe(true)
  })

  it('stops projecting once the month is complete', () => {
    expect(monthPace(150000, 31, 31).isPartial).toBe(false)
  })

  it('never divides by zero on day one', () => {
    expect(monthPace(5000, 0, 31).perDayCentavos).toBe(5000)
  })

  it('flags the first days of a month as too early to project', () => {
    // One ₱3,000 purchase on the 2nd projects ₱46,500 — arithmetically correct
    // and worthless. The flag is what lets the UI decline to print it.
    expect(monthPace(300000, 2, 31)).toMatchObject({ isEarly: true, isPartial: true })
    expect(monthPace(300000, PROJECTION_MIN_DAYS, 31).isEarly).toBe(false)
  })

  it('never calls a finished month early, however short', () => {
    // A 3-day month is impossible, but a complete month is never projected at
    // all — calling it unreliable would disclaim a number nobody is shown.
    expect(monthPace(150000, 3, 3).isEarly).toBe(false)
    expect(monthPace(150000, 28, 28).isEarly).toBe(false)
  })
})

describe('comparableSpanDay', () => {
  it('trims to today when the previous month is long enough to reach', () => {
    expect(comparableSpanDay(8, 30)).toBe(8)
  })

  it('gives up the trim when the previous month is SHORTER than today', () => {
    // 29 March against February: there is no 29th to trim to. Unguarded, the
    // panel labelled itself "Feb 1–29" — a day that does not exist — over a
    // comparison of 29 days against 28 that still claimed to be like for like.
    expect(comparableSpanDay(29, 28)).toBeNull()
    expect(comparableSpanDay(31, 30)).toBeNull()
  })

  it('gives up on the exact day the previous month runs out', () => {
    // Day 28 of a 28-day February is the whole month, so there is nothing left
    // to trim and the panel should name February in full rather than "Feb 1–28".
    expect(comparableSpanDay(28, 28)).toBeNull()
  })
})

describe('entriesThroughDayOfMonth', () => {
  it('keeps only the days up to and including the cutoff', () => {
    const rows = [
      row({ occurred_at: '2026-06-01T04:00:00.000Z' }),
      row({ occurred_at: '2026-06-08T04:00:00.000Z' }),
      row({ occurred_at: '2026-06-20T04:00:00.000Z' }),
    ]
    expect(entriesThroughDayOfMonth(rows, 8)).toHaveLength(2)
    expect(entriesThroughDayOfMonth(rows, 31)).toHaveLength(3)
  })

  it('cuts on the MANILA day, not the UTC one', () => {
    // 16:00Z is midnight in Manila — the row belongs to the 9th, so a cutoff of
    // 8 must drop it. Cutting on the UTC date would have kept it, and the
    // comparison it feeds would count a day the other side of the window does
    // not have.
    const justOver = row({ occurred_at: '2026-06-08T16:00:00.000Z' })
    const justUnder = row({ occurred_at: '2026-06-08T15:59:00.000Z' })
    expect(entriesThroughDayOfMonth([justOver, justUnder], 8)).toEqual([justUnder])
  })

  it('keeps a row whose timestamp will not parse rather than dropping it', () => {
    const bad = row({ occurred_at: 'not-a-date' })
    expect(entriesThroughDayOfMonth([bad], 5)).toEqual([bad])
  })
})

describe('splitAdherence', () => {
  const envelopes = [
    { id: 'needs', share_bp: 7000 },
    { id: 'savings', share_bp: 2000 },
    { id: 'wants', share_bp: 1000 },
  ]

  it('compares actual spending mix against the plan in basis points', () => {
    const spending = new Map([
      ['needs', 25000],
      ['wants', 10000],
    ])
    const rows = splitAdherence(spending, envelopes)
    expect(rows[0]).toEqual({ envelopeId: 'needs', planBp: 7000, actualBp: 7143 })
    expect(rows[1]).toEqual({ envelopeId: 'savings', planBp: 2000, actualBp: 0 })
    expect(rows[2]).toEqual({ envelopeId: 'wants', planBp: 1000, actualBp: 2857 })
  })

  it('reports null mix when nothing was spent (no fake 0% bars)', () => {
    const rows = splitAdherence(new Map(), envelopes)
    expect(rows.every((r) => r.actualBp === null)).toBe(true)
  })
})

describe('spendTrend', () => {
  const month = (monthKey: string, byEnvelope: [string, number][], total?: number) => ({
    monthKey,
    summary: {
      spendingCentavos: total ?? byEnvelope.reduce((s, [, n]) => s + n, 0),
      spendingByEnvelope: new Map(byEnvelope),
    },
  })

  it('aligns each month to the envelope ids given', () => {
    const trend = spendTrend(
      [
        month('2026-06', [
          ['needs', 700_00],
          ['wants', 100_00],
        ]),
        month('2026-07', [
          ['needs', 500_00],
          ['wants', 300_00],
        ]),
      ],
      ['needs', 'savings', 'wants'],
    )
    expect(trend.months[0].perEnvelopeCentavos).toEqual([700_00, 0, 100_00])
    expect(trend.months[1].perEnvelopeCentavos).toEqual([500_00, 0, 300_00])
  })

  it('keeps a month with no entries as a zero rather than dropping it', () => {
    const trend = spendTrend([month('2026-06', []), month('2026-07', [['needs', 100]])], ['needs'])
    expect(trend.months.map((m) => m.monthKey)).toEqual(['2026-06', '2026-07'])
    expect(trend.months[0].totalCentavos).toBe(0)
  })

  it('parks spending on an unlisted envelope in `other`, so the parts sum to the total', () => {
    // an archived envelope is not in the id list, but its expenses are real
    const trend = spendTrend(
      [
        month(
          '2026-07',
          [
            ['needs', 700_00],
            ['retired', 50_00],
          ],
          750_00,
        ),
      ],
      ['needs'],
    )
    const [m] = trend.months
    expect(m.perEnvelopeCentavos).toEqual([700_00])
    expect(m.otherCentavos).toBe(50_00)
    expect(m.perEnvelopeCentavos[0] + m.otherCentavos).toBe(m.totalCentavos)
  })

  it('never reports a negative remainder', () => {
    const trend = spendTrend([month('2026-07', [['needs', 900_00]], 100_00)], ['needs'])
    expect(trend.months[0].otherCentavos).toBe(0)
  })

  it('reports a peak per row, because each row is scaled to its own', () => {
    const trend = spendTrend(
      [
        month('2026-06', [
          ['needs', 700_00],
          ['wants', 900_00],
        ]),
        month('2026-07', [
          ['needs', 800_00],
          ['wants', 100_00],
        ]),
      ],
      ['needs', 'wants'],
    )
    expect(trend.peakPerEnvelopeCentavos).toEqual([800_00, 900_00])
    expect(trend.peakTotalCentavos).toBe(1_600_00)
  })

  it('reports a zero peak for a ledger with no spending at all', () => {
    const trend = spendTrend([month('2026-07', [])], ['needs'])
    expect(trend.peakTotalCentavos).toBe(0)
    expect(trend.peakPerEnvelopeCentavos).toEqual([0])
  })

  it('carries the envelope ids back out so labels cannot drift off the values', () => {
    // The renderer used to pair its own envelope list against these arrays by
    // index. Both are filled in by different async effects, so a mid-flight
    // envelope change drew every row under the wrong name; resolving through
    // these ids is what makes that unrepresentable.
    const ids = ['needs', 'savings', 'wants']
    const trend = spendTrend([month('2026-07', [['needs', 500_00]])], ids)
    expect(trend.envelopeIds).toEqual(ids)
    // A copy, not the caller's array: the caller's list is React state and must
    // not be reachable for mutation through a derived result.
    expect(trend.envelopeIds).not.toBe(ids)
  })
})
