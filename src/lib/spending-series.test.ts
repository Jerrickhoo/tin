import { expect, it } from 'vitest'
import { ledgerRow } from './test-support/financial-fixtures'
import { spendingDays, runningSpend, spendLevel, usualSpend } from './spending-series'

it('uses Manila days, includes negative returns and skips future, voided and non-purchase movements', () => {
  const now = new Date('2026-11-01T03:00:00Z')
  const rows = [
    ledgerRow('purchase', { occurred_at: '2026-10-31T15:59:59Z' }),
    ledgerRow('refund', {
      occurred_at: '2026-10-31T16:00:00Z',
      amount_centavos: 7000,
      financial: {
        version: 1,
        intent: 'merchant_refund',
        operation_id: 'f',
        chain_id: 'f',
        recorded_at: now.toISOString(),
      },
    }),
    ledgerRow('future', { occurred_at: '2026-11-01T03:00:01Z' }),
    ledgerRow('void', { occurred_at: now.toISOString(), voided_at: now.toISOString() }),
    ledgerRow('transfer', { kind: 'transfer', occurred_at: '2026-10-30T04:00:00Z' }),
    ledgerRow('income', {
      kind: 'income',
      amount_centavos: 18000,
      occurred_at: '2026-10-30T04:00:00Z',
    }),
  ]
  expect(runningSpend(spendingDays(rows, now, 3))).toEqual([
    { date: '2026-10-30', net: 0, total: 0, activity: false },
    { date: '2026-10-31', net: 5000, total: 5000, activity: true },
    { date: '2026-11-01', net: -7000, total: -2000, activity: true },
  ])
})

const days = (...nets: number[]) =>
  nets.map((net, i) => ({ date: '2026-10-0' + (i + 1), net, activity: net !== 0 }))

it('takes the middle spending day as usual, ignoring empty and refund days', () => {
  expect(usualSpend(days(0, 100, -500, 300, 200))).toBe(200)
  expect(usualSpend(days(100, 200, 300, 400))).toBe(200)
  expect(usualSpend(days(0, -500))).toBe(0)
  expect(usualSpend([])).toBe(0)
})

it('shades days against a usual day, so one huge purchase does not fade the rest', () => {
  const month = days(100, 200, 200, 300, 400, 900000)
  const usual = usualSpend(month)
  expect(usual).toBe(200)
  expect(month.map((day) => spendLevel(day.net, usual))).toEqual([1, 2, 2, 2, 3, 4])
  expect(spendLevel(101, usual)).toBe(2)
  expect(spendLevel(301, usual)).toBe(3)
  expect(spendLevel(600, usual)).toBe(3)
  expect(spendLevel(601, usual)).toBe(4)
  expect(spendLevel(0, usual)).toBe(0)
  expect(spendLevel(-500, usual)).toBe(0)
  expect(spendLevel(500, 0)).toBe(0)
})
