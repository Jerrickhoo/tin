// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { Upcoming } from './Upcoming'
import { LedgerContext, ToastContext } from '../../app-context'
import { localDb, openForUser, setFinancialCapability, wipeLocalDb } from '../../db/dexie'
import { addIncome } from '../../db/entries'
import { saveScheduleEvents, scheduleBase } from '../../db/schedules'
import { scheduleEvents } from '../../lib/schedules'
import {
  manilaDayKey,
  manilaMonthKey,
  monthLabel,
  nextMonthKey,
  shiftDayKey,
} from '../../lib/dates'
import { projectSchedules } from '../../lib/schedules'
const { now } = vi.hoisted(() => ({ now: new Date() }))
vi.mock('../../lib/reporting-clock', () => ({ useReportingClock: () => now }))
const env = {
    id: crypto.randomUUID(),
    name: 'Needs',
    share_bp: 10000,
    sort_order: 0,
    color: null,
    archived_at: null,
  },
  cat = {
    id: crypto.randomUUID(),
    envelope_id: env.id,
    name: 'Bills',
    emoji: null,
    archived_at: null,
  },
  show = vi.fn()
beforeEach(async () => {
  await wipeLocalDb()
  await openForUser('upcoming-render')
  await setFinancialCapability(true)
  const db = await localDb()
  await db.meta.bulkPut([
    { key: 'schedules_version', value: '1' },
    { key: 'subscription_cycles_version', value: '1' },
    { key: 'goals_version', value: '1' },
  ])
  await db.envelopes.put(env)
  await db.categories.put(cat)
  await addIncome({ totalCentavos: 100000, envelopes: [env], moneyType: 'online' })
  show.mockClear()
})
afterEach(async () => {
  cleanup()
  await new Promise((r) => setTimeout(r, 20))
  await wipeLocalDb()
})
function open() {
  function Harness() {
    const [version, setVersion] = useState(0)
    return (
      <LedgerContext.Provider value={{ version, bump: () => setVersion((v) => v + 1) }}>
        <ToastContext.Provider value={{ show }}>
          <Upcoming />
        </ToastContext.Provider>
      </LedgerContext.Provider>
    )
  }
  render(
    <MemoryRouter initialEntries={['/recurring']}>
      <Harness />
    </MemoryRouter>,
  )
}
async function definition(
  kind: 'subscription' | 'installment' = 'subscription',
  start = manilaDayKey(now),
) {
  const id = crypto.randomUUID()
  await saveScheduleEvents([
    {
      ...scheduleBase(`schedule:${id}`),
      type: 'schedule',
      schedule_id: id,
      name: kind === 'installment' ? 'Phone' : 'Music',
      kind,
      envelope_id: env.id,
      category_id: cat.id,
      money_type: 'online',
      start_on: start,
      day: Number(start.slice(8)),
      effective_month: start.slice(0, 7),
      state: 'active',
      amounts: kind === 'installment' ? [100000, 100000, 100000] : [29900],
      fees: kind === 'installment' ? [0, 0, 0] : [0],
      purchase_reviewed: kind === 'installment',
      legacy_template_id: null,
      cutover_on: null,
    },
  ])
}
it('keeps creation drafts through review cancellation and creates reminders without cash', async () => {
  open()
  await screen.findByRole('heading', { name: 'Upcoming' })
  expect(screen.queryByRole('button', { name: 'New subscription' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add a bill' }))
  fireEvent.click(screen.getByRole('button', { name: 'New subscription' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Music' } })
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: cat.id } })
  fireEvent.click(screen.getByRole('button', { name: 'Online' }))
  fireEvent.change(screen.getByLabelText('Monthly amount'), { target: { value: '299' } })
  fireEvent.click(screen.getByRole('button', { name: 'Review schedule' }))
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(scheduleEvents(await (await localDb()).audit.toArray())).toHaveLength(0)
  fireEvent.click(await screen.findByRole('button', { name: 'Back to draft' }))
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Music')
  fireEvent.click(screen.getByRole('button', { name: 'Review schedule' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm reviewed change' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await (await localDb()).entries.count()).toBe(1)
  fireEvent.click(screen.getByRole('link', { name: /Subscriptions/ }))
  expect(await screen.findByRole('button', { name: /Music/ })).toBeTruthy()
})
it('blocks an already-expensed upfront purchase before saving installment plans', async () => {
  open()
  await screen.findByRole('heading', { name: 'Upcoming' })
  fireEvent.click(screen.getByRole('button', { name: 'Add a bill' }))
  fireEvent.click(screen.getByRole('button', { name: 'New installment plan' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Phone' } })
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: cat.id } })
  fireEvent.click(screen.getByRole('button', { name: 'Cash' }))
  fireEvent.change(screen.getByLabelText(/Principal amounts/), {
    target: { value: '1000\n1000\n1000' },
  })
  fireEvent.change(
    screen.getByLabelText('Did you already record the full purchase price as an expense?'),
    {
      target: { value: 'upfront' },
    },
  )
  fireEvent.click(screen.getByRole('button', { name: 'Review schedule' }))
  expect(screen.queryByRole('dialog', { name: 'Save schedule?' })).toBeNull()
  expect(scheduleEvents(await (await localDb()).audit.toArray())).toHaveLength(0)
})
it('shows separate funds and budget, confirms actual dates/accounts, and voids the same linked expense', async () => {
  await definition()
  open()
  const next = await screen.findByRole('link', { name: /Music.*299.00.*Review/ })
  fireEvent.click(next)
  const section = await screen.findByRole('region', { name: 'Music' })
  await waitFor(() => expect(section.querySelector('details')?.open).toBe(true))
  expect(next.getAttribute('href')).toBe('/recurring#' + section.querySelector('details')?.id)
  expect(within(section).getAllByText(/Account funds \(Online\)/).length).toBeGreaterThan(0)
  expect(within(section).getAllByText(/Budget after reservations/).length).toBeGreaterThan(0)
  fireEvent.click(within(section).getAllByRole('button', { name: 'Confirm payment' })[0])
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cash' }))
  fireEvent.click(screen.getByRole('button', { name: 'Review payment' }))
  expect(await (await localDb()).entries.count()).toBe(1)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm reviewed change' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const db = await localDb()
  expect((await db.entries.toArray()).find((r) => r.kind === 'expense')?.money_type).toBe(
    'reallife',
  )
  fireEvent.click(screen.getByRole('link', { name: /Subscriptions/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Music.*Paid this month/ }))
  const history = screen.getByRole('region', { name: 'Music' })
  const paid = [...history.querySelectorAll('details')].find((d) =>
    d.querySelector('summary')?.textContent?.includes('paid'),
  )!
  fireEvent.click(paid.querySelector('summary')!)
  await screen.findByRole('link', { name: 'Open payment in History' })
  fireEvent.click(screen.getByRole('button', { name: 'Void linked payment' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm reviewed change' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect((await db.entries.toArray()).find((r) => r.kind === 'expense')?.voided_at).toBeTruthy()
})

it('keeps finite obligations visible without subscription pause, cancel or skip controls', async () => {
  await definition('installment')
  open()
  const section = await screen.findByRole('region', { name: 'Phone' })
  expect(within(section).queryByRole('button', { name: 'Stop renewals' })).toBeNull()
  fireEvent.click(section.querySelector('summary')!)
  expect(
    within(section.querySelector('details')!).getByRole('button', { name: 'Confirm payment' }),
  ).toBeTruthy()
  expect(within(section).queryByRole('button', { name: 'Skip occurrence' })).toBeNull()
  expect(within(section).getByText(/remaining obligation .3,000.00/)).toBeTruthy()
})

it('leads with the next subscription even when it starts beyond next month', async () => {
  const start = nextMonthKey(nextMonthKey(manilaMonthKey(now))) + '-03'
  await definition('subscription', start)
  open()
  const next = await screen.findByRole('link', { name: /Music.*Review/ })
  expect(next.textContent).toContain(start)
  expect(await (await localDb()).entries.count()).toBe(1)
})

it('creates a weekly subscription with its first reservation in one review, then stops it and filters', async () => {
  open()
  fireEvent.click(await screen.findByRole('link', { name: /Subscriptions/ }))
  fireEvent.click(screen.getByRole('button', { name: /Add subscription/ }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Streaming' } })
  fireEvent.change(screen.getByLabelText('Billing cycle'), { target: { value: 'weekly' } })
  fireEvent.change(screen.getByLabelText('Weekly amount'), { target: { value: '125' } })
  fireEvent.change(screen.getByLabelText('Category'), { target: { value: cat.id } })
  fireEvent.click(screen.getByRole('button', { name: 'Online' }))
  fireEvent.click(screen.getByLabelText(/Reserve funds for the first renewal/))
  fireEvent.click(screen.getByRole('button', { name: 'Review schedule' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm reviewed change' }))
  const db = await localDb()
  const card = await screen.findByRole('button', { name: /Streaming.*Reserved/ })
  expect(scheduleEvents(await db.audit.toArray()).map((e) => e.type)).toEqual([
    'schedule',
    'occurrence',
    'reservation',
  ])
  expect(await db.entries.count()).toBe(1)
  fireEvent.click(card)
  fireEvent.click(screen.getByRole('button', { name: 'Stop renewals' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm reviewed change' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const month = monthLabel(nextMonthKey(manilaMonthKey(now)))
  // Wait for the refreshed card. The old one is still there for a moment.
  const stopping = new RegExp(`Streaming.*Stops ${month}.*Reserved`)
  expect(await screen.findByRole('button', { name: stopping })).toBeTruthy()
  // It is still active this month, so nothing is listed as stopped yet.
  fireEvent.click(screen.getByRole('button', { name: 'Stopped' }))
  expect(await screen.findByText('No subscriptions match this filter.')).toBeTruthy()
  expect(await db.entries.count()).toBe(1)
})

it('keeps every unpaid bill when renewals stop, except the ones ticked as no longer owed', async () => {
  const firstOfMonth = manilaMonthKey(now) + '-01'
  const lastMonth = shiftDayKey(firstOfMonth, -1).slice(0, 7) + '-01'
  await definition('subscription', lastMonth)
  open()
  fireEvent.click(await screen.findByRole('link', { name: /Subscriptions/ }))
  const bills = async () => {
    const db = await localDb()
    return projectSchedules(await db.entries.toArray(), await db.audit.toArray(), now).map((i) => [
      i.occurrence.due_on,
      i.status,
    ])
  }
  const stop = async (tick: boolean) => {
    fireEvent.click(await screen.findByRole('button', { name: /Music/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop renewals' }))
    const sheet = await screen.findByRole('dialog', { name: 'Stop renewals?' })
    const owed = within(sheet).getAllByRole('checkbox', {
      name: /No longer owed/,
    }) as HTMLInputElement[]
    expect(owed.map((box) => box.checked)).toEqual([false, false])
    if (tick) fireEvent.click(owed[1])
    return sheet
  }
  // Going back after ticking changes nothing, and the tick is not remembered.
  fireEvent.click(within(await stop(true)).getByRole('button', { name: 'Back to draft' }))
  expect((await bills()).slice(0, 2).every(([, status]) => status !== 'skipped')).toBe(true)
  fireEvent.click(await screen.findByRole('button', { name: 'Close subscription' }))
  fireEvent.click(within(await stop(true)).getByRole('button', { name: 'Confirm reviewed change' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(await bills()).toEqual([
    [lastMonth, 'overdue'],
    [firstOfMonth, 'skipped'],
  ])
  fireEvent.click(await screen.findByRole('button', { name: /Music/ }))
  expect(await screen.findByRole('button', { name: 'Restart renewals' })).toBeTruthy()
  expect(await (await localDb()).entries.count()).toBe(1)
})
