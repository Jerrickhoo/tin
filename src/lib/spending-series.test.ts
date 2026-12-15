import { expect, it } from 'vitest'
import { ledgerRow } from './test-support/financial-fixtures'
import { spendingDays, runningSpend } from './spending-series'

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
