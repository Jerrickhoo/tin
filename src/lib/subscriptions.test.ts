import { expect, it } from 'vitest'
import { auditWithSchedules } from './schedule-operations'
import { projectSchedules, validateScheduleHistory, type ScheduleDefinition } from './schedules'
import { combinedFunding, subscriptionSummary } from './subscriptions'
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
