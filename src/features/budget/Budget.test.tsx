// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { Budget } from './Budget'
import { AddSheetContext, LedgerContext } from '../../app-context'
import { localDb, openForUser, setFinancialCapability, wipeLocalDb } from '../../db/dexie'
import { addIncome } from '../../db/entries'
import { saveBudgetEvent } from '../../db/budget'
import { envelopeAvailability, scheduleFor } from '../../lib/budget'
const { now } = vi.hoisted(() => ({ now: new Date('2026-10-25T04:00:00Z') }))
vi.mock('../../lib/reporting-clock', () => ({ useReportingClock: () => now }))
const env = {
  id: crypto.randomUUID(),
  name: 'School',
  share_bp: 10000,
  sort_order: 0,
  color: null,
  archived_at: null,
}
beforeEach(async () => {
  await wipeLocalDb()
  await openForUser('render-owner')
  await setFinancialCapability(true)
  const db = await localDb()
  await db.meta.put({ key: 'budget_version', value: '1' })
  await db.envelopes.put({ ...env })
})
afterEach(async () => {
  vi.useRealTimers()
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 30))
  await wipeLocalDb()
})
function open(path = '/budget', openSheet = vi.fn()) {
  function Harness() {
    const [version, setVersion] = useState(0)
    return (
      <LedgerContext.Provider value={{ version, bump: () => setVersion((v) => v + 1) }}>
        <button onClick={() => setVersion((v) => v + 1)}>Simulate sync</button>
        <Routes>
          <Route path="/budget" element={<Budget />} />
          <Route path="/history" element={<p>Actual receipt page</p>} />
        </Routes>
      </LedgerContext.Provider>
    )
  }
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AddSheetContext.Provider value={{ open: openSheet }}>
        <Harness />
      </AddSheetContext.Provider>
    </MemoryRouter>,
  )
}
it('opens income entry directly and scopes a new allowance to the chosen envelope', async () => {
  const openSheet = vi.fn()
  open('/budget', openSheet)
  fireEvent.click(await screen.findByRole('button', { name: 'Add income' }))
  expect(openSheet).toHaveBeenCalledWith({ mode: 'income' })
  fireEvent.click(screen.getByRole('button', { name: /School 7 days left/ }))
  expect(screen.getByRole('group', { name: 'Spending weekdays' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Expecting money?' }))
  expect((screen.getByLabelText('Where should it go?') as HTMLSelectElement).value).toBe(env.id)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('link', { name: 'All envelopes' }))
  expect(screen.queryByRole('group', { name: 'Spending weekdays' })).toBeNull()
  expect(await (await localDb()).entries.count()).toBe(0)
})

it('previews the envelope amounts and keeps the draft when going back', async () => {
  const db = await localDb()
  await db.envelopes.bulkPut([
    { ...env, share_bp: 7000 },
    { ...env, id: crypto.randomUUID(), name: 'Travel', share_bp: 3000, sort_order: 1 },
  ])
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'Expecting money?' }))
  const amount = screen.getByLabelText('How much do you expect? (₱)') as HTMLInputElement
  fireEvent.change(amount, { target: { value: '0' } })
  expect((screen.getByRole('button', { name: 'Review plan' }) as HTMLButtonElement).disabled).toBe(
    true,
  )
  fireEvent.change(amount, { target: { value: '1000.01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Review plan' }))
  const preview = within(screen.getByRole('dialog'))
  expect(preview.getByText('School').nextElementSibling?.textContent).toBe('₱700.01')
  expect(preview.getByText('Travel').nextElementSibling?.textContent).toBe('₱300.00')
  fireEvent.click(preview.getByRole('button', { name: 'Go back' }))
  expect(amount.value).toBe('1000.01')
  expect(await db.entries.count()).toBe(0)
  expect(await db.audit.count()).toBe(0)
})

async function seed() {
  await addIncome({
    totalCentavos: 1000000,
    envelopes: [env],
    moneyType: 'online',
    occurredAt: '2026-10-24T04:00:00Z',
    budgetMonth: '2026-11',
    note: 'Early allowance',
  })
}
it('navigates future months, empty states, linked actual receipt and stored far-future assignments without changing cash', async () => {
  await seed()
  await addIncome({
    totalCentavos: 1,
    envelopes: [env],
    budgetMonth: '2029-01',
    occurredAt: '2026-10-24T04:00:00Z',
  })
  open()
  await screen.findByText('Start with income')
  expect((screen.getByLabelText('Budget month') as HTMLSelectElement).value).toBe('2026-10')
  expect(screen.queryByLabelText('How much do you expect? (₱)')).toBeNull()
  expect(screen.queryByRole('group', { name: 'Spending weekdays' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Budget month'), { target: { value: '2026-11' } })
  expect((screen.getByLabelText('Budget month') as HTMLSelectElement).value).toBe('2026-11')
  fireEvent.click(screen.getByText('Income assigned'))
  expect(screen.getByText(/Early allowance · ₱10,000.00/)).toBeTruthy()
  expect(screen.getByText(/Received 2026-10-24 Manila · Budget 2026-11/)).toBeTruthy()
  expect(
    within(screen.getByLabelText('Budget month')).getByRole('option', { name: 'January 2029' }),
  ).toBeTruthy()
  fireEvent.click(screen.getByRole('link', { name: /View this actual receipt/ }))
  expect(screen.getByText('Actual receipt page')).toBeTruthy()
  expect(await (await localDb()).entries.count()).toBe(2)
})
it('reviews and cancels an expectation without creating money, then confirms receipt only once', async () => {
  // Confirming a receipt for today reads the device clock as well as the reporting clock.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  open('/budget?month=2026-11')
  fireEvent.click(await screen.findByRole('button', { name: 'Expecting money?' }))
  fireEvent.change(screen.getByLabelText('How much do you expect? (₱)'), {
    target: { value: '3200' },
  })
  fireEvent.change(screen.getByLabelText('Name (optional)'), {
    target: { value: 'School allowance' },
  })
  fireEvent.change(screen.getByLabelText('Where should it go?'), {
    target: { value: env.id },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Review plan' }))
  expect(await (await localDb()).audit.count()).toBe(0)
  expect(within(screen.getByRole('dialog')).getByText('All to School')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Save plan' }))
  await screen.findByText('School allowance · ₱3,200.00')
  expect(await (await localDb()).entries.count()).toBe(0)
  fireEvent.click(screen.getByRole('button', { name: 'Mark received' }))
  const dialog = screen.getByRole('dialog', { name: 'Confirm allowance received' })
  expect(
    (within(dialog).getByRole('button', { name: 'Add ₱3,200.00 to balance' }) as HTMLButtonElement)
      .disabled,
  ).toBe(true)
  fireEvent.change(within(dialog).getByLabelText('Where did you receive it?'), {
    target: { value: 'reallife' },
  })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Add ₱3,200.00 to balance' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Mark received' })).toBeNull())
  expect(await (await localDb()).entries.count()).toBe(1)
  const db = await localDb(),
    rows = await db.entries.toArray(),
    audit = await db.audit.toArray()
  // The receipt is held for November rather than added to October availability.
  expect(envelopeAvailability(rows, audit, env.id, new Date('2026-10-31T04:00:00Z')).held).toBe(
    320000,
  )
})
it('previews a selected-day formula and saves exceptions only after review; calculator stays separate', async () => {
  await addIncome({ totalCentavos: 320000, envelopes: [env], occurredAt: '2026-10-24T04:00:00Z' })
  open(`/budget?envelope=${env.id}`)
  await screen.findByText('School · Spending days')
  fireEvent.click(screen.getByRole('button', { name: 'Mon–Thu' }))
  fireEvent.click(screen.getByText('Set a fixed day count'))
  fireEvent.change(screen.getByLabelText('Remaining days'), {
    target: { value: '16' },
  })
  expect(screen.getByText('₱200.00')).toBeTruthy()
  expect(screen.getByText('₱3,200.00 available · 16 days left (manual)')).toBeTruthy()
  fireEvent.click(screen.getByText('Allowance calculator'))
  fireEvent.change(screen.getByLabelText('Calculator amount (₱)'), { target: { value: '3200' } })
  fireEvent.change(screen.getByLabelText('Calculator remaining days'), { target: { value: '16' } })
  expect(screen.getByRole('status').textContent).toContain('₱200.00/day')
  const count = await (await localDb()).audit.count()
  fireEvent.change(screen.getByLabelText('Remaining days'), { target: { value: '367' } })
  expect(screen.getByRole('alert').textContent).toContain('Enter a whole number')
  expect(
    (screen.getByRole('button', { name: 'Review spending days' }) as HTMLButtonElement).disabled,
  ).toBe(true)
  expect(await (await localDb()).audit.count()).toBe(count)
  fireEvent.change(screen.getByLabelText('Remaining days'), { target: { value: '' } })
  fireEvent.click(screen.getByText('Adjust individual dates'))
  const monday = screen.getByRole('button', { name: '2026-10-26' })
  const friday = screen.getByRole('button', { name: '2026-10-30' })
  expect(monday.getAttribute('aria-pressed')).toBe('true')
  expect(friday.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(monday)
  fireEvent.click(friday)
  expect(monday.getAttribute('aria-pressed')).toBe('false')
  expect(friday.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Review spending days' }))
  fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
  expect(monday.getAttribute('aria-pressed')).toBe('false')
  expect(await (await localDb()).audit.count()).toBe(count)
  fireEvent.click(screen.getByRole('button', { name: 'Review spending days' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm budget change' }))
  await waitFor(async () => expect(await (await localDb()).audit.count()).toBe(count + 1))
  const saved = scheduleFor(await (await localDb()).audit.toArray(), env.id, '2026-10')
  expect(saved.monthConfig).toMatchObject({
    weekdays: [1, 2, 3, 4],
    excluded: ['2026-10-26'],
    extra: ['2026-10-30'],
    remaining_days: null,
  })
  expect(await (await localDb()).entries.count()).toBe(1)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  fireEvent.click(screen.getByText('Adjust individual dates (2)'))
  expect(screen.getByRole('button', { name: '2026-10-26' }).getAttribute('aria-pressed')).toBe(
    'false',
  )
  expect(screen.getByRole('button', { name: '2026-10-30' }).getAttribute('aria-pressed')).toBe(
    'true',
  )
})
it('updates an expectation with a stale-aware revision and cancels it without a cash entry', async () => {
  const id = crypto.randomUUID()
  await saveBudgetEvent({
    type: 'expected',
    key: `expected:${id}`,
    plan_id: id,
    previous_event_id: null,
    month: '2026-10',
    amount_centavos: 10000,
    envelope_id: env.id,
    note: 'Old plan',
    state: 'expected',
    receipt_chain_id: null,
  })
  open()
  await screen.findByText('Old plan · ₱100.00')
  fireEvent.click(screen.getByRole('button', { name: 'Edit plan' }))
  fireEvent.change(screen.getByLabelText('How much do you expect? (₱)'), {
    target: { value: '200' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Review plan' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save plan' }))
  await screen.findByText('Old plan · ₱200.00')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel plan' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel plan' }))
  fireEvent.click(await screen.findByText('Past plans (1)'))
  expect(screen.getByText('Canceled · no money moved')).toBeTruthy()
  expect(await (await localDb()).entries.count()).toBe(0)
})
it('preserves an unfinished schedule during sync and refuses to overwrite a newer saved revision', async () => {
  const initial = {
    type: 'schedule' as const,
    key: `schedule:${env.id}`,
    envelope_id: env.id,
    month: '2026-10',
    previous_event_id: null,
    weekdays: [1, 2, 3, 4],
    remaining_days: 16,
    excluded: [],
    extra: [],
  }
  await saveBudgetEvent(initial)
  const first = (await (await localDb()).audit.toArray())[0]
  open(`/budget?envelope=${env.id}`)
  const input = (await screen.findByLabelText('Remaining days')) as HTMLInputElement
  fireEvent.change(input, { target: { value: '13' } })
  await saveBudgetEvent({ ...initial, previous_event_id: first.id, remaining_days: 15 })
  fireEvent.click(screen.getByRole('button', { name: 'Simulate sync' }))
  await waitFor(() => expect(input.value).toBe('13'))
  fireEvent.click(screen.getByRole('button', { name: 'Review spending days' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm budget change' }))
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Confirm budget change' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  )
  expect(await (await localDb()).audit.count()).toBe(2)
  expect(screen.getByRole('dialog', { name: 'Review budget change' })).toBeTruthy()
})
