// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { History } from './History'
import { ledgerRow as row } from '../../lib/test-support/financial-fixtures'
import { AddSheetContext } from '../../app-context'
import type { FinancialMetadata } from '../../lib/financial'

const { page, all, envs, cats, voidGroup, financial, prepare, record } = vi.hoisted(() => ({
  prepare: vi.fn(),
  record: vi.fn(),
  page: vi.fn(),
  all: vi.fn(),
  envs: vi.fn(),
  cats: vi.fn(),
  voidGroup: vi.fn(),
  financial: vi.fn(),
}))
vi.mock('../../db/financial', () => ({
  financialRecords: financial,
}))
vi.mock('../../db/draft', async (original) => ({
  ...(await original<typeof import('../../db/draft')>()),
  prepareDraft: prepare,
  recordDraft: record,
}))
vi.mock('../../db/entries', () => ({
  fetchEntryPage: page,
  fetchAllEntriesNewestFirst: all,
  fetchEnvelopes: envs,
  fetchCategoriesIncludingArchived: cats,
  HISTORY_PAGE_ROWS: 200,
  OPENING_BALANCE_NOTE: 'Opening balance',
  voidGroup,
  unvoidGroup: vi.fn(),
}))
function open(state: unknown = null) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: '/history', state }]}>
      <History />
    </MemoryRouter>,
  )
}
beforeEach(() => {
  vi.resetAllMocks()
  financial.mockResolvedValue({ obligations: [], audit: [], conflicts: [], outstanding: {} })
  page.mockResolvedValue({ rows: [row('a')], hasMore: true })
  all.mockResolvedValue([row('a'), row('old', { note: 'old purchase' })])
  envs.mockResolvedValue([
    { id: 'needs', name: 'Needs', color: null, sort_order: 0, share_bp: 10000, archived_at: null },
  ])
  cats.mockResolvedValue([
    { id: 'food', name: 'Food', envelope_id: 'needs', emoji: null, archived_at: null },
  ])
})
afterEach(cleanup)

it('honors incoming calendar/category date bounds over the entire ledger', async () => {
  all.mockResolvedValue([
    row('oct'),
    row('sep', { occurred_at: '2026-09-19T04:00:00Z', note: 'previous month' }),
  ])
  open({ from: '2026-09-01', to: '2026-09-30', categoryIds: ['food'] })
  const results = await screen.findByRole('region', { name: 'Results' })
  await waitFor(() => expect(results.textContent).toContain('Gross spending ₱50.00'))
  expect(all).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: /Food.*previous month/ })).toBeTruthy()
  expect(results.textContent).toContain('2026-09-01')
})

function correctedPurchase() {
  const financial: FinancialMetadata = {
    version: 1,
    intent: 'purchase',
    operation_id: crypto.randomUUID(),
    recorded_at: '2026-10-02T04:00:00Z',
    chain_id: 'original',
  }
  return [
    row('replacement', {
      category_id: 'travel',
      envelope_id: 'wants',
      amount_centavos: -7700,
      note: 'corrected purchase',
      occurred_at: '2026-10-01T04:00:00Z',
      financial: { ...financial, corrects_group_id: 'original' },
    }),
    row('original', {
      note: 'original purchase',
      occurred_at: '2026-09-01T04:00:00Z',
      voided_at: '2026-10-02T04:00:00Z',
      financial: { ...financial, recorded_at: '2026-09-01T04:00:00Z' },
    }),
  ]
}

it.each([
  { from: '2026-09-01', to: '2026-09-30' },
  { categoryIds: ['food'] },
  { envelopeIds: ['needs'] },
])(
  'keeps matching prior versions as audit context without counting the replacement: %j',
  async (state) => {
    all.mockResolvedValue(correctedPurchase())
    open(state)
    const results = await screen.findByRole('region', { name: 'Results' })
    expect(results.textContent).toContain('1 record (including voided)')
    expect(results.textContent).toContain('Gross spending ₱0.00')
    expect(results.textContent).toContain('Net spending ₱0.00')
    expect(results.textContent).toContain('Cash ₱0.00')
    expect(
      screen.getByText('Current version is outside these filters; shown as audit context only.'),
    ).toBeTruthy()
    expect(screen.getByText('Previous versions (1)')).toBeTruthy()
    expect(screen.getByRole('button', { name: /corrected purchase/ })).toBeTruthy()
    expect(screen.queryByText('-₱77.00', { selector: 'span.text-xs.tabular-nums' })).toBeNull()
  },
)

it('counts a replacement once in its new period and retains its original in details', async () => {
  all.mockResolvedValue(correctedPurchase())
  open({ from: '2026-10-01', to: '2026-10-31' })
  const results = await screen.findByRole('region', { name: 'Results' })
  expect(results.textContent).toContain('1 record (including voided)')
  expect(results.textContent).toContain('Gross spending ₱77.00')
  expect(results.textContent).toContain('Cash -₱77.00')
  expect(screen.getByText('Previous versions (1)')).toBeTruthy()
  expect(
    screen.queryByText('Current version is outside these filters; shown as audit context only.'),
  ).toBeNull()
})

it('labels loading, loaded-page scope and separate financial totals; actions stay in details', async () => {
  open()
  expect(screen.getByRole('status').textContent).toContain('Reading')
  const results = await screen.findByRole('region', { name: 'Results' })
  expect(results.textContent).toContain('Loaded entries only')
  expect(results.textContent).toContain('Gross spending ₱50.00')
  expect(results.textContent).toContain('shown separately')
  expect(screen.queryByRole('button', { name: 'Fix' })).toBeNull()
  expect(screen.getByText('expense · Active')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /Food.*Active/ }))
  expect(screen.getByRole('button', { name: 'Fix' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Void…' })).toBeTruthy()
})

it.each([{ envelopeIds: ['needs'] }, { categoryIds: ['food'] }])(
  'shows incoming filters as removable chips with a collapsed picker: %j',
  async (state) => {
    open(state)
    const filters = await screen.findByRole('group', { name: 'Active filters' })
    await waitFor(() => expect(filters.textContent).toMatch(/Needs|Food/))
    expect(screen.getByRole('button', { name: /Filter/ }).getAttribute('aria-expanded')).toBe(
      'false',
    )
    expect(all).toHaveBeenCalledOnce()
    expect((await screen.findByRole('region', { name: 'Results' })).textContent).toContain(
      'All matching entries',
    )
    fireEvent.click(within(filters).getByRole('button'))
    await waitFor(() => expect(page).toHaveBeenCalled())
    expect(screen.queryByRole('group', { name: 'Active filters' })).toBeNull()
  },
)

it('searches all local rows, combines filters, removes each independently and clears everything', async () => {
  open()
  await screen.findByRole('region', { name: 'Results' })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'old purchase' } })
  await screen.findByRole('button', { name: /Food.*old purchase/ })
  fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
  fireEvent.click(screen.getByRole('button', { name: 'Purchases' }))
  fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-10-01' } })
  expect(screen.getByRole('region', { name: 'Results' }).textContent).toContain('2026-10-01')
  fireEvent.click(screen.getByRole('button', { name: 'Remove Purchases' }))
  expect(screen.getByRole('button', { name: 'Remove Search: old purchase' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('')
  expect(screen.queryByRole('group', { name: 'Active filters' })).toBeNull()
})

it('keeps whole income groups while loading older pages and labels voided audit records', async () => {
  page.mockResolvedValueOnce({ rows: [row('a')], hasMore: true }).mockResolvedValueOnce({
    rows: [
      row('a'),
      row('x', { group_id: 'income', kind: 'income', category_id: null, amount_centavos: 7000 }),
      row('y', { group_id: 'income', kind: 'income', category_id: null, amount_centavos: 3000 }),
      row('void', { voided_at: '2026-10-19T05:00:00Z' }),
    ],
    hasMore: false,
  })
  open()
  fireEvent.click(await screen.findByRole('button', { name: 'Load older entries' }))
  await screen.findByRole('button', { name: /Income.*₱100.00/ })
  expect(page).toHaveBeenLastCalledWith(400)
  expect(screen.getByRole('region', { name: 'Results' }).textContent).toContain(
    '3 records (including voided)',
  )
  expect(screen.getByRole('region', { name: 'Results' }).textContent).toContain(
    'Gross spending ₱50.00',
  )
  expect(screen.getByText('expense · Voided')).toBeTruthy()
})

it('distinguishes empty and no-match results and retains archived category names', async () => {
  page.mockResolvedValue({ rows: [], hasMore: false })
  cats.mockResolvedValue([
    { id: 'food', name: 'Retired Food', envelope_id: 'needs', archived_at: '2026-01-01' },
  ])
  open()
  await screen.findByText('Nothing here yet')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Retired Food' } })
  await screen.findAllByRole('button', { name: /Retired Food.*Active/ })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } })
  expect(screen.getByText('Nothing matched')).toBeTruthy()
})

it('shows a safe load error and retries instead of remaining in loading forever', async () => {
  page.mockRejectedValueOnce({ message: 'SQL secret payload' })
  open()
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Could not load History. Please try again.',
  )
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry History' }))
  await screen.findByRole('region', { name: 'Results' })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('opens a correction draft without changing the original', async () => {
  const openDraft = vi.fn()
  render(
    <AddSheetContext.Provider value={{ open: openDraft }}>
      <MemoryRouter>
        <History />
      </MemoryRouter>
    </AddSheetContext.Provider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: /Food.*Active/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
  await waitFor(() => expect(openDraft).toHaveBeenCalledOnce())
  expect(voidGroup).not.toHaveBeenCalled()
  expect(openDraft.mock.calls[0][0].predecessor).toEqual([row('a')])
  expect(openDraft).toHaveBeenCalledWith(
    expect.objectContaining({ amountCentavos: 5000, categoryId: 'food', moneyType: 'reallife' }),
  )
  // Closing this draft cannot undo the earlier void. P1 records the limitation.
})

it('keeps a rejected schedule-only draft reviewable after rollback', async () => {
  const sid = crypto.randomUUID(),
    id = crypto.randomUUID()
  financial.mockResolvedValue({
    obligations: [],
    audit: [],
    outstanding: {},
    conflicts: [
      {
        id,
        status: 'conflict',
        before: [],
        operation: {
          id,
          action: 'post',
          recorded_at: new Date().toISOString(),
          rows: [],
          schedule_events: [
            {
              id: crypto.randomUUID(),
              key: `schedule:${sid}`,
              previous_event_id: null,
              type: 'schedule',
              schedule_id: sid,
              name: 'Saved subscription',
              kind: 'subscription',
              state: 'active',
              start_on: '2026-10-22',
              day: 22,
              amounts: [29900],
              fees: [0],
            },
          ],
        },
      },
    ],
  })
  open()
  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText(/^Saved subscription/)).toBeTruthy()
  expect(
    within(alert)
      .getByRole('link', { name: /Review current Upcoming/ })
      .getAttribute('href'),
  ).toBe('/recurring')
})

it('keeps debt and refund actions in More while search stays visible', async () => {
  open()
  await screen.findByRole('searchbox')
  expect(screen.queryByRole('button', { name: 'Record a refund' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /More \+/ }))
  expect(screen.getByRole('button', { name: 'Lend, borrow or add debt' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Record a refund' })).toBeTruthy()
})

it('reviews a rejected draft in plain words and records it once', async () => {
  const id = crypto.randomUUID()
  const draft = {
    id,
    status: 'conflict',
    before: [],
    operation: {
      id,
      action: 'post',
      recorded_at: new Date().toISOString(),
      rows: [row('lunch', { note: 'Lunch' })],
    },
  }
  financial.mockResolvedValue({ obligations: [], audit: [], outstanding: {}, conflicts: [draft] })
  const prepared = {
    draftId: id,
    operation: draft.operation,
    ids: [],
    replacesNewer: true,
    alreadySaved: false,
  }
  prepare.mockResolvedValue(prepared)
  let finish = () => {}
  record.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)))
  open()
  const alert = await screen.findByRole('alert')
  expect(within(alert).getByText(/Expense · -₱50\.00 · Needs/)).toBeTruthy()
  fireEvent.click(within(alert).getByRole('button', { name: 'Record again' }))
  const sheet = await screen.findByRole('dialog')
  expect(within(sheet).getByText(/replaces the newer/)).toBeTruthy()
  const save = within(sheet).getByRole('button', { name: 'Record now' })
  fireEvent.click(save)
  fireEvent.click(save)
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(true))
  expect(record).toHaveBeenCalledOnce()
  expect(record).toHaveBeenCalledWith(prepared)
  finish()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('shows the Needs share beside the whole salary and names the daily figure', async () => {
  const share = (id: string, envelope: string, amount: number) =>
    row(id, {
      group_id: 'salary',
      kind: 'income',
      category_id: null,
      envelope_id: envelope,
      amount_centavos: amount,
    })
  all.mockResolvedValue([
    share('a', 'needs', 2100000),
    share('b', 'savings', 600000),
    share('c', 'wants', 300000),
    row('lunch', { amount_centavos: -10000 }),
  ])
  open({ envelopeIds: ['needs'] })
  const card = await screen.findByRole('button', { name: /Income.*split across 3 envelopes/ })
  expect(card.textContent).toContain('+₱30,000.00')
  expect(card.textContent).toContain('Needs share ₱21,000.00')
  const results = screen.getByRole('region', { name: 'Results' })
  expect(results.textContent).toContain('Income ₱21,000.00')
  expect(results.textContent).toContain("Amounts count only Needs's share")
  expect(screen.getByText('Earned less spent').parentElement?.textContent).toBe(
    'Earned less spent +₱20,900.00',
  )
})
