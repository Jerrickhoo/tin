// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { LedgerContext, ToastContext } from '../../app-context'
import { localDb, openForUser, setFinancialCapability, wipeLocalDb } from '../../db/dexie'
import { projectFinancial } from '../../lib/financial'
import { summarizeMoneyTypeTotals } from '../../lib/money-type'
import { OpeningBalancesSheet } from './OpeningBalancesSheet'

const envelopes = ['Needs', 'Savings'].map((name, i) => ({
  id: crypto.randomUUID(),
  name,
  share_bp: 5000,
  sort_order: i,
  color: null,
  archived_at: null,
}))
const close = vi.fn(),
  show = vi.fn()
beforeEach(async () => {
  vi.clearAllMocks()
  await wipeLocalDb()
  await openForUser('opening')
  await setFinancialCapability(true)
  await (await localDb()).envelopes.bulkAdd(envelopes)
})
afterEach(async () => {
  cleanup()
  await wipeLocalDb()
})
function open(alreadyRecorded = false) {
  render(
    <MemoryRouter>
      <LedgerContext.Provider value={{ version: 0, bump: vi.fn() }}>
        <ToastContext.Provider value={{ show }}>
          <OpeningBalancesSheet
            open
            envelopes={envelopes}
            alreadyRecorded={alreadyRecorded}
            onClose={close}
          />
        </ToastContext.Provider>
      </LedgerContext.Provider>
    </MemoryRouter>,
  )
}
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const save = () => screen.getByRole('button', { name: /Record/ }) as HTMLButtonElement
const rows = async () => (await localDb()).entries.toArray()

it('records 2,000 cash and 3,000 online in one review, once, with no income', async () => {
  open()
  expect(save().disabled).toBe(true)
  type('Needs Cash', '2,000')
  type('Needs Online', '1000')
  type('Savings Online', '2000')
  expect(screen.getByLabelText('Review').textContent).toBe(
    'Cash₱2,000.00Online₱3,000.00Total₱5,000.00',
  )
  fireEvent.click(save())
  fireEvent.click(save())
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  const saved = await rows()
  expect(saved).toHaveLength(3)
  expect(new Set(saved.map((r) => r.group_id)).size).toBe(1)
  expect(summarizeMoneyTypeTotals(saved)).toEqual({ online: 300000, reallife: 200000, untagged: 0 })
  expect(projectFinancial(saved)).toMatchObject({
    incomeCentavos: 0,
    netSpendingCentavos: 0,
    adjustmentCentavos: 500000,
  })
})
it('keeps an amount of unknown place separate, and refuses a malformed one', async () => {
  open()
  fireEvent.click(screen.getByRole('button', { name: /not sure where/ }))
  type('Needs Not sure', '1,50')
  expect(screen.getByRole('alert').textContent).toContain('two decimals')
  expect(save().disabled).toBe(true)
  type('Needs Not sure', '150')
  fireEvent.click(save())
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect((await rows()).map((r) => [r.amount_centavos, r.money_type ?? null])).toEqual([
    [15000, null],
  ])
})
it('keeps the amounts on screen when saving fails, then saves them once', async () => {
  open()
  type('Needs Cash', '500')
  const db = await localDb()
  const fail = vi.spyOn(db.entries, 'bulkPut').mockRejectedValueOnce(new Error('disk full'))
  fireEvent.click(save())
  await waitFor(() => expect(show).toHaveBeenCalledWith(expect.any(String), 'error'))
  fail.mockRestore()
  expect(await rows()).toHaveLength(0)
  expect((screen.getByLabelText('Needs Cash') as HTMLInputElement).value).toBe('500')
  await waitFor(() => expect(save().disabled).toBe(false))
  fireEvent.click(save())
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(await rows()).toHaveLength(1)
})
it('asks whether to add or correct once balances are recorded', async () => {
  open()
  type('Needs Cash', '2000')
  fireEvent.click(save())
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  cleanup()
  open(true)
  expect(await screen.findByText(/Already recorded: Cash ₱2,000\.00/)).toBeTruthy()
  expect(screen.queryByLabelText('Needs Cash')).toBeNull()
  expect(screen.getByRole('link', { name: 'Correct a balance' }).getAttribute('href')).toBe(
    '/settings/balances#current-money',
  )
  fireEvent.click(screen.getByRole('button', { name: 'Add money I left out' }))
  type('Needs Online', '3000')
  expect(screen.getByLabelText('Review').textContent).toContain('Total to add₱3,000.00')
  fireEvent.click(save())
  await waitFor(() => expect(close).toHaveBeenCalledTimes(2))
  expect(summarizeMoneyTypeTotals(await rows())).toEqual({
    online: 300000,
    reallife: 200000,
    untagged: 0,
  })
})
