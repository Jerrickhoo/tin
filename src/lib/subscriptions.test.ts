import { expect, it } from 'vitest'
import { auditWithSchedules } from './schedule-operations'
import { projectSchedules, validateScheduleHistory, type ScheduleDefinition } from './schedules'
import {
  changeLabel,
  combinedFunding,
  planPrice,
  planTimeline,
  subscriptionsPaidOut,
  subscriptionSummary,
} from './subscriptions'
import {
  reminderCandidates,
  defaultReminderPreferences,
  defaultSubscriptionPreference,
} from './reminders'
import { ledgerRow } from './test-support/financial-fixtures'
const now = new Date('2028-01-28T04:00:00Z')
const env = crypto.randomUUID()
function plan(cycle?: ScheduleDefinition['cycle'], start = '2028-01-31'): ScheduleDefinition {
  const id = crypto.randomUUID()
  return {
    id: crypto.randomUUID(),
    type: 'schedule',
    key: 'schedule:' + id,
    schedule_id: id,
    previous_event_id: null,
    name: 'Music',
    kind: 'subscription',
    envelope_id: env,
    category_id: crypto.randomUUID(),
    money_type: 'online',
    start_on: start,
    day: Number(start.slice(8)),
    effective_month: start.slice(0, 7),
    state: 'active',
    amounts: [5900],
    fees: [100],
    purchase_reviewed: false,
    legacy_template_id: null,
    cutover_on: null,
    ...(cycle ? { cycle } : {}),
  }
}
it('anchors weekly keys to distinct Manila dates and validates saved dates', () => {
  const d = plan('weekly')
  const audit = auditWithSchedules([], [d])
  const bills = projectSchedules([], audit, now, '2028-02')
  expect(bills.map((i) => i.occurrence.period)).toEqual([
    '2028-01-31',
    '2028-02-07',
    '2028-02-14',
    '2028-02-21',
    '2028-02-28',
  ])
  const bill = { ...bills[1].occurrence, id: crypto.randomUUID() }
  expect(() =>
    validateScheduleHistory(auditWithSchedules(audit, [bill]), [], new Set([env])),
  ).not.toThrow()
  expect(() =>
    validateScheduleHistory(
      auditWithSchedules(audit, [{ ...bill, due_on: '2028-02-08' }]),
      [],
      new Set([env]),
    ),
  ).toThrow()
})
it('keeps quarterly and yearly anchors after short months and projects the next long-cycle renewal', () => {
  const quarterly = plan('quarterly'),
    yearly = plan('yearly', '2028-02-29')
  const dates = (d: ScheduleDefinition, end: string) =>
    projectSchedules([], auditWithSchedules([], [d]), now, end).map((i) => i.occurrence.due_on)
  expect(dates(quarterly, '2028-07')).toEqual(['2028-01-31', '2028-04-30', '2028-07-31'])
  expect(dates(yearly, '2032-02')).toEqual([
    '2028-02-29',
    '2029-02-28',
    '2030-02-28',
    '2031-02-28',
    '2032-02-29',
  ])
  const future = plan('yearly', '2029-11-01')
  expect(
    projectSchedules([], auditWithSchedules([], [future]), now, undefined, true)[0].occurrence
      .due_on,
  ).toBe('2029-11-01')
})
it('normalizes recurring costs with fees and excludes paused plans and skipped bills', () => {
  const plans = [
    plan(),
    plan('quarterly'),
    plan('weekly'),
    plan('yearly'),
    { ...plan(), state: 'paused' as const },
  ]
  const bills = projectSchedules([], auditWithSchedules([], plans), now)
  const stats = subscriptionSummary(
    plans,
    bills.map((b, i) => (i ? b : { ...b, status: 'skipped' })),
    now,
  )
  expect(stats).toMatchObject({
    yearly: 69 * 6000,
    monthly: 34500,
    active: 4,
    paused: 1,
    remaining: 18000,
    count: 3,
    dueSoon: 3,
  })
})
it('counts shared accounts and budgets once, including the first bill’s existing hold', () => {
  const plans = [plan(), plan()]
  const rows = [
    ledgerRow('income', {
      envelope_id: env,
      money_type: 'online',
      kind: 'income',
      amount_centavos: 10000,
    }),
  ]
  let audit = auditWithSchedules([], plans)
  const o = { ...projectSchedules(rows, audit, now)[0].occurrence, id: crypto.randomUUID() }
  audit = auditWithSchedules(audit, [
    o,
    {
      type: 'reservation',
      amount_centavos: 6000,
      key: 'reservation:' + o.key,
      occurrence_key: o.key,
      id: crypto.randomUUID(),
      previous_event_id: null,
    },
  ])
  const stats = subscriptionSummary(plans, projectSchedules(rows, audit, now), now)
  expect(combinedFunding(stats.week, rows, audit, now)).toEqual({
    accountShortfall: 2000,
    budgetShortfall: 2000,
    needed: 12000,
    reserved: 6000,
    backed: 6000,
  })
})
it('applies local per-service timing without changing global reminders', () => {
  const a = plan(),
    b = plan('weekly')
  const prefs = defaultReminderPreferences()
  prefs.daysBefore = 1
  prefs.subscriptions[a.schedule_id] = { ...defaultSubscriptionPreference, timing: '7 days before' }
  prefs.subscriptions[b.schedule_id] = { ...defaultSubscriptionPreference, timing: 'Off' }
  const audit = auditWithSchedules([], [a, b])
  expect(reminderCandidates([], [], audit, now, prefs).map((r) => r.id)).toEqual([
    'due:' + a.schedule_id + ':2028-01',
  ])
  expect(reminderCandidates([], [], audit, new Date('2028-01-31T02:00:00Z'), prefs)).toHaveLength(1)
})

const december = new Date('2026-12-20T04:00:00Z')
function revise(d: ScheduleDefinition, change: Partial<ScheduleDefinition>): ScheduleDefinition {
  return {
    ...d,
    id: crypto.randomUUID(),
    previous_event_id: d.id,
    effective_month: '2027-01',
    ...change,
  }
}
it('keeps December active and priced as it is until a January stop or price change', () => {
  const d = { ...plan(undefined, '2026-12-28'), amounts: [30000], fees: [0] }
  const stop = revise(d, { state: 'paused' })
  let audit = auditWithSchedules([], [d, stop])
  let timeline = planTimeline(stop, audit, december)
  expect(timeline.plan.state).toBe('active')
  expect(changeLabel(timeline.plan, timeline.next!)).toBe('Stops January 2027')
  expect(
    subscriptionSummary([timeline.plan], projectSchedules([], audit, december), december),
  ).toMatchObject({ active: 1, paused: 0, monthly: 30000, remaining: 30000, count: 1 })
  timeline = planTimeline(stop, audit, new Date('2027-01-05T04:00:00Z'))
  expect(timeline).toMatchObject({ plan: { state: 'paused' }, next: null })

  const dearer = revise(d, { amounts: [35000] })
  audit = auditWithSchedules([], [d, dearer])
  timeline = planTimeline(dearer, audit, december)
  expect(planPrice(timeline.plan)).toBe(30000)
  expect(changeLabel(timeline.plan, timeline.next!)).toBe('₱350.00 from January 2027')
})
it('uses the latest terms for a plan that has not started, and ends old cancellations at once', () => {
  const d = plan('yearly', '2027-03-31')
  const edited = revise(d, { effective_month: '2027-03', amounts: [9900] })
  expect(planTimeline(edited, auditWithSchedules([], [d, edited]), december)).toMatchObject({
    plan: { amounts: [9900] },
    next: null,
  })
  const canceled = revise(d, { effective_month: '2027-03', state: 'canceled' })
  expect(planTimeline(canceled, auditWithSchedules([], [d, canceled]), december).plan.state).toBe(
    'canceled',
  )
})
it.each([undefined, 'weekly', 'quarterly', 'yearly'] as const)(
  'separates 600 paid out in December from 300 due in December (%s)',
  (cycle) => {
    // Two bills from different months, both paid in December. Fees are included.
    const d = { ...plan(cycle, '2026-12-31'), amounts: [29000], fees: [1000] }
    let audit = auditWithSchedules([], [d])
    const bills = projectSchedules([], audit, december, '2027-12')
    const first = bills[0]
    const later = bills.find((i) => !i.occurrence.due_on.startsWith('2026-12'))!
    const rows = [crypto.randomUUID(), crypto.randomUUID()].map((id) =>
      ledgerRow(id, {
        envelope_id: env,
        amount_centavos: -30000,
        occurred_at: '2026-12-19T04:00:00Z',
      }),
    )
    for (const [i, item] of [first, later].entries())
      audit = auditWithSchedules(audit, [
        { ...item.occurrence, id: crypto.randomUUID() },
        {
          type: 'payment',
          id: crypto.randomUUID(),
          key: 'payment:' + rows[i].group_id,
          previous_event_id: null,
          purchase_chain_id: rows[i].group_id,
          allocations: [{ occurrence_key: item.occurrence.key, amount_centavos: 30000 }],
        },
      ] as never)
    const items = projectSchedules(rows, audit, december, '2027-12')
    expect(subscriptionsPaidOut(rows, audit, december)).toBe(60000)
    expect(subscriptionSummary([d], items, december).paid).toBe(30000)
    // Nothing more leaves in January, though that bill shows as paid.
    expect(subscriptionsPaidOut(rows, audit, new Date('2027-01-20T04:00:00Z'))).toBe(0)
    // A voided payment is not money out.
    const voided = rows.map((r) => ({ ...r, voided_at: '2026-12-20T00:00:00Z' }))
    expect(subscriptionsPaidOut(voided, audit, december)).toBe(0)
  },
)
