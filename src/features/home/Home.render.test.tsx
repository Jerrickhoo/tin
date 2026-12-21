// @vitest-environment jsdom
import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { LedgerContext } from '../../app-context'
import { localDb, openForUser, wipeLocalDb } from '../../db/dexie'
import type { ScheduleEvent } from '../../lib/budget'
import { auditWithSchedules } from '../../lib/schedule-operations'
import { occurrenceFor, type ScheduleDefinition } from '../../lib/schedules'
import { ledgerRow } from '../../lib/test-support/financial-fixtures'
import { MONEY_TYPE_SNAPSHOT_KEY, OPENING_SKIPPED_KEY } from '../../lib/local-keys'
import { Home } from './Home'

const { now } = vi.hoisted(() => ({ now: new Date('2026-10-25T04:00:00Z') }))
vi.mock('../../lib/reporting-clock', () => ({
  useReportingClock: () => now,
  useWeekStart: () => 'monday',
}))
vi.mock('../recurring/Reminders', () => ({ ReminderHint: () => null }))
vi.mock('../entries/OpeningBalancesSheet', () => ({
  OpeningBalancesSheet: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Opening balances">
      <button onClick={onClose}>Cancel opening</button>
    </div>
  ),
}))
const env = {
  id: 'needs',
  name: 'Needs',
  share_bp: 10000,
  sort_order: 0,
  color: null,
  archived_at: null,
}
function Destination() {
  return <pre data-testid="filter">{JSON.stringify(useLocation().state)}</pre>
}
function open() {
  function Harness() {
    const [version, setVersion] = useState(0)
    return (
      <LedgerContext.Provider value={{ version, bump: () => setVersion((v) => v + 1) }}>
        <button onClick={() => setVersion((v) => v + 1)}>Refresh fixture</button>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/history" element={<Destination />} />
        </Routes>
      </LedgerContext.Provider>
    )
  }
  return render(
    <MemoryRouter>
      <Harness />
    </MemoryRouter>,
  )
}
beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now.getTime())
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  })
  await wipeLocalDb()
  await openForUser('home-render')
  await (await localDb()).envelopes.add(env)
})
afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await wipeLocalDb()
})

it('waits for the ledger before suggesting a backup', async () => {
  await (await localDb()).entries.add(ledgerRow('coffee', { occurred_at: now.toISOString() }))
  open()
  expect(screen.getByText('Loading your budget…')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Export now' })).toBeNull()
  expect(await screen.findByRole('button', { name: 'Export now' })).toBeTruthy()
})

it('offers opening balances after a first expense, opens/cancels without money changes, and remembers Skip', async () => {
  const db = await localDb()
  await db.entries.add(ledgerRow('coffee', { occurred_at: now.toISOString() }))
  const view = open()
  fireEvent.click(await screen.findByRole('button', { name: 'Record opening balances' }))
  expect(screen.getByRole('dialog', { name: 'Opening balances' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel opening' }))
  expect(await db.entries.count()).toBe(1)
  expect(await db.outbox.count()).toBe(0)
  fireEvent.click(screen.getByRole('button', { name: /Skip/ }))
  expect(localStorage.getItem(OPENING_SKIPPED_KEY + '.home-render')).toBeTruthy()
  view.unmount()
  open()
  await screen.findByRole('button', { name: /Needs: .*show these entries/ })
  expect(screen.queryByRole('button', { name: 'Record opening balances' })).toBeNull()
})

it('retires the rendered offer for recorded openings and after three logged days', async () => {
  const db = await localDb()
  await db.entries.add(
    ledgerRow('opening', { kind: 'adjustment', amount_centavos: 10000, note: 'Opening balance' }),
  )
  open()
  await screen.findByRole('button', { name: /Needs: .*show these entries/ })
  expect(screen.queryByRole('button', { name: 'Record opening balances' })).toBeNull()
  await db.entries.clear()
  await db.entries.bulkAdd(
    [19, 20, 21].map((day) => ledgerRow(`day-${day}`, { occurred_at: `2026-10-${day}T04:00:00Z` })),
  )
  fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture' }))
  await screen.findByRole('button', { name: 'Needs: -₱150.00 — show these entries' })
  expect(screen.queryByRole('button', { name: 'Record opening balances' })).toBeNull()
})

it('renders actual Cash/Online/untagged funds, excludes voids and future money, and links the envelope filter', async () => {
  const db = await localDb()
  await db.entries.bulkAdd([
    ledgerRow('cash', { kind: 'income', amount_centavos: 10001, category_id: null }),
    ledgerRow('online', {
      kind: 'income',
      amount_centavos: 20002,
      money_type: 'online',
      category_id: null,
    }),
    ledgerRow('unknown', {
      kind: 'income',
      amount_centavos: 30003,
      money_type: null,
      category_id: null,
    }),
    ledgerRow('void', { amount_centavos: -99999, voided_at: now.toISOString() }),
    ledgerRow('future', {
      kind: 'income',
      amount_centavos: 99999,
      occurred_at: '2026-11-01T04:00:00Z',
    }),
  ])
  localStorage.setItem(
    MONEY_TYPE_SNAPSHOT_KEY,
    JSON.stringify({ reallife: 999999, online: 888888 }),
  )
  open()
  await screen.findByRole('button', { name: 'Needs: ₱600.06 — show these entries' })
  expect(screen.getAllByText('₱100.01').length).toBeGreaterThan(0)
  expect(screen.getAllByText('₱200.02').length).toBeGreaterThan(0)
  expect(screen.getAllByText('₱300.03').length).toBeGreaterThan(0)
  expect(screen.queryByText('₱9,999.99')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Needs: .*show these entries/ }))
  expect((await screen.findByTestId('filter')).textContent).toContain('"envelopeIds":["needs"]')
})

it('shows the active spending envelope rate and keeps untouched savings out of the allowance', async () => {
  const db = await localDb()
  await db.envelopes.add({ ...env, id: 'reserve', name: 'Savings', sort_order: 1 })
  await db.entries.bulkAdd([
    ledgerRow('income', { kind: 'income', amount_centavos: 75000, category_id: null }),
    ledgerRow('purchase', { occurred_at: now.toISOString() }),
    ledgerRow('reserve', {
      kind: 'income',
      envelope_id: 'reserve',
      category_id: null,
      amount_centavos: 500000,
    }),
  ])
  open()
  const selector = await screen.findByLabelText('Allowance envelope')
  expect(screen.getByText('Daily allowance').nextElementSibling?.textContent).toBe('₱100.00')
  expect(screen.getByRole('img', { name: '₱700.00 free of ₱750.00 set aside' })).toBeTruthy()
  const daily = screen.getByText('Daily allowance').closest('details')!
  expect(daily.open).toBe(false)
  fireEvent.click(daily.querySelector('summary')!)
  expect(daily.open).toBe(true)
  expect(daily.textContent).toContain('₱700.00 available ÷ 7 spending days')
  expect(screen.getByRole('link', { name: 'Edit spending days' }).getAttribute('href')).toBe(
    '/budget?envelope=needs',
  )
  const disclosure = screen.getByRole('button', { name: 'Needs details' })
  expect(disclosure.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('link', { name: 'Goals' })).toBeNull()
  fireEvent.click(disclosure)
  expect(screen.getByRole('link', { name: 'Goals' }).getAttribute('href')).toBe(
    '/goals?envelope=needs',
  )
  fireEvent.change(selector, { target: { value: 'reserve' } })
  expect(screen.getByText('Available balance').nextElementSibling?.textContent).toBe('₱5,000.00')
  expect(screen.queryByText('Daily allowance')).toBeNull()
  fireEvent.click(screen.getByRole('link', { name: 'Savings net spending today ₱0.00' }))
  expect(JSON.parse(screen.getByTestId('filter').textContent!)).toEqual({
    from: '2026-10-25',
    to: '2026-10-25',
    envelopeIds: ['reserve'],
  })
})
it('captions and paces the Needs bar, and leaves the Wants and Savings bars bare', async () => {
  const db = await localDb()
  await db.envelopes.bulkAdd([
    { ...env, id: 'reserve', name: 'Savings', sort_order: 1 },
    { ...env, id: 'wants', name: 'Wants', sort_order: 2 },
  ])
  const income = { kind: 'income', category_id: null, occurred_at: '2026-10-01T04:00:00Z' } as const
  await db.entries.bulkAdd([
    ledgerRow('needs-in', { ...income, amount_centavos: 310000 }),
    ledgerRow('needs-out', { amount_centavos: -110000 }),
    ledgerRow('reserve-in', { ...income, envelope_id: 'reserve', amount_centavos: 500000 }),
    ledgerRow('wants-in', { ...income, envelope_id: 'wants', amount_centavos: 310000 }),
    ledgerRow('wants-out', { envelope_id: 'wants', amount_centavos: -300000 }),
  ])
  open()
  const card = async (name: string) =>
    (await screen.findByRole('button', { name: `${name} details` })).closest('article')!
  const needs = await card('Needs')
  expect(needs.textContent).toContain('₱1,100.00 used of ₱3,100.00')
  expect(needs.textContent).toContain('On pace')
  expect(needs.querySelector('.meter-pace')).not.toBeNull()
  expect(needs.querySelector('[role=img]')?.getAttribute('aria-label')).toBe(
    'Needs: ₱2,000.00 left of ₱3,100.00 this month',
  )
  for (const [name, balance, label] of [
    ['Wants', '₱100.00', 'Wants: ₱100.00 left of ₱3,100.00 this month'],
    ['Savings', '₱5,000.00', 'Savings: ₱5,000.00 left of ₱5,000.00 this month'],
  ]) {
    const bare = await card(name)
    expect(bare.textContent).toBe(name + balance)
    expect(bare.querySelector('.meter-pace')).toBeNull()
    expect(bare.querySelector('[role=img]')?.getAttribute('aria-label')).toBe(label)
  }
  // Renaming changes the name and nothing else on any card.
  const text = async (name: string) => (await card(name)).textContent!.split(name).join('')
  const before = [await text('Needs'), await text('Wants'), await text('Savings')]
  await db.envelopes.update('needs', { name: 'Kailangan' })
  await db.envelopes.update('wants', { name: 'Luho' })
  await db.envelopes.update('reserve', { name: 'Ipon' })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture' }))
  expect([await text('Kailangan'), await text('Luho'), await text('Ipon')]).toEqual(before)
  expect((await card('Kailangan')).querySelector('.meter-pace')).not.toBeNull()
  expect((await card('Luho')).querySelector('.meter-pace')).toBeNull()

  // A choice belongs to the envelope too, and is remembered.
  fireEvent.click(screen.getByRole('button', { name: 'Luho details' }))
  fireEvent.click(within(await card('Luho')).getByRole('button', { name: 'Show pace' }))
  expect((await card('Luho')).querySelector('.meter-pace')).not.toBeNull()
  await db.envelopes.update('wants', { name: 'Gusto' })
  cleanup()
  open()
  expect((await card('Gusto')).querySelector('.meter-pace')).not.toBeNull()
})
it('says how far over pace an envelope is', async () => {
  const db = await localDb()
  await db.entries.bulkAdd([
    ledgerRow('in', {
      kind: 'income',
      category_id: null,
      amount_centavos: 310000,
      occurred_at: '2026-10-01T04:00:00Z',
    }),
    ledgerRow('out', { amount_centavos: -300000 }),
  ])
  open()
  // 6 of 31 days remain after the 25th: ₱600.00 should be left, ₱100.00 is.
  expect(await screen.findByText('₱500.00 over pace')).toBeTruthy()
  // And says where the gap came from.
  expect(screen.getByText('Mostly from ₱3,000.00 spent on Oct 19')).toBeTruthy()
})
it('does not call a paid scheduled bill overspending', async () => {
  const db = await localDb()
  // Schedules name their envelope by uuid, which the shared fixture is not.
  const envelope = crypto.randomUUID()
  const schedule = crypto.randomUUID()
  const chain = crypto.randomUUID()
  const definition: ScheduleDefinition = {
    id: crypto.randomUUID(),
    key: `schedule:${schedule}`,
    previous_event_id: null,
    type: 'schedule',
    schedule_id: schedule,
    name: 'Rent',
    kind: 'subscription',
    envelope_id: envelope,
    category_id: crypto.randomUUID(),
    money_type: 'online',
    start_on: '2026-10-01',
    day: 1,
    effective_month: '2026-10',
    state: 'active',
    amounts: [300000],
    fees: [0],
    purchase_reviewed: false,
    legacy_template_id: null,
    cutover_on: null,
  }
  const occurrence = { ...occurrenceFor(definition, '2026-10'), id: crypto.randomUUID() }
  await db.envelopes.clear()
  await db.envelopes.add({ ...env, id: envelope })
  await db.entries.bulkAdd([
    ledgerRow('in', {
      kind: 'income',
      envelope_id: envelope,
      category_id: null,
      amount_centavos: 610000,
      occurred_at: '2026-10-01T04:00:00Z',
    }),
    ledgerRow(chain, {
      envelope_id: envelope,
      amount_centavos: -300000,
      occurred_at: '2026-10-01T05:00:00Z',
    }),
    // 25 days at ₱100.00, the even rate for what the rent left over.
    ledgerRow('daily', { envelope_id: envelope, amount_centavos: -250000 }),
  ])
  const unlinked = open()
  expect(await screen.findByText('₱580.64 over pace')).toBeTruthy()
  unlinked.unmount()
  await db.audit.bulkAdd(
    auditWithSchedules(
      [],
      [
        definition,
        occurrence,
        {
          id: crypto.randomUUID(),
          type: 'payment',
          key: `payment:${chain}`,
          previous_event_id: null,
          purchase_chain_id: chain,
          allocations: [{ occurrence_key: occurrence.key, amount_centavos: 300000 }],
        },
      ],
    ),
  )
  open()
  expect(await screen.findByText('On pace')).toBeTruthy()
  expect(screen.getByText('₱5,500.00 used of ₱6,100.00')).toBeTruthy()
})
it('gives no pace verdict against a typed days-left count', async () => {
  const db = await localDb()
  const envelope = crypto.randomUUID()
  const event: ScheduleEvent = {
    type: 'schedule',
    key: `schedule:${envelope}`,
    previous_event_id: null,
    envelope_id: envelope,
    month: '2026-10',
    weekdays: null,
    remaining_days: 16,
    excluded: [],
    extra: [],
  }
  await db.envelopes.clear()
  await db.envelopes.add({ ...env, id: envelope })
  await db.entries.bulkAdd([
    ledgerRow('in', {
      kind: 'income',
      envelope_id: envelope,
      category_id: null,
      amount_centavos: 310000,
      occurred_at: '2026-10-01T04:00:00Z',
    }),
    ledgerRow('out', { envelope_id: envelope, amount_centavos: -300000 }),
  ])
  const counted = open()
  expect(await screen.findByText('₱500.00 over pace')).toBeTruthy()
  counted.unmount()
  const id = crypto.randomUUID()
  await db.audit.add({
    id,
    operation_id: id,
    group_id: null,
    action: 'post',
    recorded_at: '2026-10-16T04:00:00Z',
    details: { budget: event },
  })
  const view = open()
  // The bar, its caption and the allowance stay; only the comparison goes.
  expect(await screen.findByText('₱3,000.00 used of ₱3,100.00')).toBeTruthy()
  expect(screen.getByText('16 days left')).toBeTruthy()
  expect(screen.queryByText(/pace$/)).toBeNull()
  expect(view.container.querySelector('.meter-pace')).toBeNull()
})
it('inspects spending days and opens only the selected Manila date in History', async () => {
  const db = await localDb()
  await db.entries.add(ledgerRow('purchase'))
  open()
  fireEvent.click(await screen.findByRole('button', { name: '30D' }))
  expect(screen.getByRole('slider').getAttribute('max')).toBe('29')
  fireEvent.click(screen.getByRole('button', { name: 'Month' }))
  const slider = screen.getByRole('slider')
  expect(slider.getAttribute('max')).toBe('24')
  fireEvent.change(slider, { target: { value: '18' } })
  expect(slider.getAttribute('aria-valuetext')).toContain('2026-10-19, net ₱50.00')
  fireEvent.click(screen.getByRole('link', { name: /Day’s entries/ }))
  expect(JSON.parse(screen.getByTestId('filter').textContent!)).toEqual({
    from: '2026-10-19',
    to: '2026-10-19',
  })
})

it('keeps the chart scope, selected day and History drilldown together', async () => {
  const db = await localDb()
  await db.envelopes.add({ ...env, id: 'wants', name: 'Wants', sort_order: 1 })
  await db.entries.bulkAdd([
    ledgerRow('food', { occurred_at: now.toISOString() }),
    ledgerRow('fare', { amount_centavos: -1200 }),
    ledgerRow('books', {
      envelope_id: 'wants',
      occurred_at: now.toISOString(),
      amount_centavos: -2000,
    }),
  ])
  open()
  const selector = await screen.findByLabelText('Allowance envelope')
  expect(screen.getByRole('link', { name: 'View entries, ₱82.00' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Needs' }))
  expect(screen.getByRole('link', { name: 'View entries, ₱62.00' })).toBeTruthy()
  fireEvent.change(selector, { target: { value: 'wants' } })
  expect(screen.getByRole('link', { name: 'View entries, ₱20.00' })).toBeTruthy()
  fireEvent.click(screen.getByRole('slider', { name: 'Inspect spending by day' }))
  fireEvent.click(screen.getByRole('link', { name: 'Day’s entries, ₱20.00' }))
  expect(JSON.parse(screen.getByTestId('filter').textContent!)).toEqual({
    from: '2026-10-25',
    to: '2026-10-25',
    envelopeIds: ['wants'],
  })
})
