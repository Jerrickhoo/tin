// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { LedgerContext } from '../../app-context'
import { ledgerRow } from '../../lib/test-support/financial-fixtures'
import type { ReviewSnapshot } from '../../db/review'
import { Insights } from './Insights'
import { Calendar } from '../recurring/Calendar'
import { auditWithSchedules } from '../../lib/schedule-operations'
import type { ScheduleDefinition } from '../../lib/schedules'

const { read, now } = vi.hoisted(() => ({ read: vi.fn(), now: new Date('2026-10-24T04:00:00Z') }))
vi.mock('../../db/review', () => ({ readReviewSnapshot: read }))
vi.mock('../../lib/reporting-clock', () => ({
  useReportingClock: () => now,
  useWeekStart: () => 'monday',
}))
const data: ReviewSnapshot = {
  rows: [ledgerRow('purchase', { amount_centavos: -12345 })],
  audit: [],
  obligations: [],
  envelopes: [
    { id: 'needs', name: 'Needs', share_bp: 10000, sort_order: 0, color: null, archived_at: null },
  ],
  categories: [
    {
      id: 'food',
      envelope_id: 'needs',
      name: 'Food',
      emoji: null,
      archived_at: '2026-10-01T00:00:00Z',
    },
  ],
}
function Destination() {
  const location = useLocation(),
    navigate = useNavigate()
  return (
    <>
      <pre data-testid="destination">
        {JSON.stringify({ search: location.search, state: location.state })}
      </pre>
      <button onClick={() => void navigate(-1)}>Back</button>
    </>
  )
}
function open(path = '/insights') {
  function Harness() {
    const [version, setVersion] = useState(0)
    return (
      <LedgerContext.Provider value={{ version, bump: () => setVersion((v) => v + 1) }}>
        <button onClick={() => setVersion((v) => v + 1)}>Refresh fixture</button>
        <Link to="/insights?month=2026-09">September</Link>
        <Routes>
          <Route path="/insights" element={<Insights />} />
          <Route path="/calendar" element={<Calendar />} />
          <Route path="/history" element={<Destination />} />
        </Routes>
      </LedgerContext.Provider>
    )
  }
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Harness />
    </MemoryRouter>,
  )
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  read.mockReset()
  read.mockResolvedValue(data)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
const income = (id: string, overrides = {}) =>
  ledgerRow(id, { kind: 'income', amount_centavos: 20000, category_id: null, ...overrides })
const refund = (id: string, overrides = {}) =>
  ledgerRow(id, {
    kind: 'income',
    amount_centavos: 9000,
    category_id: null,
    financial: {
      version: 1,
      intent: 'merchant_refund',
      operation_id: id,
      chain_id: id,
      recorded_at: now.toISOString(),
    },
    ...overrides,
  })
const comparison = () => screen.queryByText(/less than|more than|Same as/)?.textContent
const legend = () => document.querySelector('.month-bars + p')?.textContent
const barHeights = () =>
  [...document.querySelectorAll('.month-bars button')].map((button) =>
    [...button.querySelectorAll<HTMLElement>('.month-bar')].map((bar) => bar.style.height),
  )

it('opens on graphs, with the explanations and figures folded away', async () => {
  open()
  await screen.findByRole('heading', { name: 'Where it went' })
  expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
    'Net spending',
    'Where it went',
    'Day by day',
    'Income and spending',
  ])
  expect(screen.getByRole('link', { name: '₱123.45, view entries' })).toBeTruthy()
  expect(screen.getByRole('link', { name: /Food \(archived\)/ })).toBeTruthy()
  expect(screen.getByRole('status').textContent).toContain('Limited data')
  expect([...document.querySelectorAll('details')].map((d) => d.open)).toEqual([false, false])
  expect(screen.queryByText(/streak|Spending mix/i)).toBeNull()
  expect(screen.getByText('Gross spending').nextElementSibling?.textContent).toBe('₱123.45')
})
it('sizes each category bar against total spending, including uncategorized purchases', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [
      ledgerRow('meal', { amount_centavos: -7450 }),
      ledgerRow('misc', { amount_centavos: -2550, category_id: null }),
    ],
  })
  open()
  const food = await screen.findByRole('link', { name: /Food.*75%/ })
  const misc = screen.getByRole('link', { name: 'Uncategorized, 25%, ₱25.50, view all entries' })
  expect(food.querySelector<HTMLElement>('.category-fill')?.style.width).toBe('74.5%')
  expect(misc.querySelector<HTMLElement>('.category-fill')?.style.width).toBe('25.5%')
})
it('folds small categories into one row that opens, and the shares still add up', async () => {
  const names = ['Food', 'Fare', 'School', 'Load', 'Games', 'Treats']
  read.mockResolvedValue({
    ...data,
    categories: names.map((name) => ({ ...data.categories[0], id: name, name, archived_at: null })),
    rows: names.map((name, i) =>
      ledgerRow(name, { category_id: name, amount_centavos: -(60000 - i * 10000) }),
    ),
  })
  open()
  const more = await screen.findByRole('button', { name: /2 more/ })
  const shares = () =>
    [...document.querySelectorAll('.category-row')].flatMap((row) =>
      (row.textContent!.match(/(\d+)%/) ?? []).slice(1).map(Number),
    )
  expect(more.getAttribute('aria-expanded')).toBe('false')
  expect(more.textContent).toContain('₱300.00')
  expect(screen.queryByRole('link', { name: /Treats/ })).toBeNull()
  expect(shares()).toHaveLength(5)
  expect(shares().reduce((a, b) => a + b)).toBe(100)

  fireEvent.click(more)
  expect(more.getAttribute('aria-expanded')).toBe('true')
  expect(more.textContent).toBe('Show fewer')
  expect(screen.getByRole('link', { name: /Treats/ }).textContent).toContain('₱100.00')
  expect(shares()).toHaveLength(6)
  expect(shares().reduce((a, b) => a + b)).toBe(100)
})
it('shows five categories without folding a single one away', async () => {
  const names = ['Food', 'Fare', 'School', 'Load', 'Games']
  read.mockResolvedValue({
    ...data,
    categories: names.map((name) => ({ ...data.categories[0], id: name, name, archived_at: null })),
    rows: names.map((name) => ledgerRow(name, { category_id: name })),
  })
  open()
  expect(await screen.findByRole('link', { name: /Games/ })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /more/ })).toBeNull()
})

it('preserves category and period drilldown and returns to the selected month', async () => {
  open('/insights?month=2026-10')
  fireEvent.click(await screen.findByRole('link', { name: /Food \(archived\)/ }))
  expect(JSON.parse(screen.getByTestId('destination').textContent!).state).toEqual({
    from: '2026-10-01',
    to: '2026-10-24',
    categoryIds: ['food'],
  })
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(((await screen.findByLabelText('Review month')) as HTMLInputElement).value).toBe('2026-10')
})
it('switches months without putting old totals under new labels and scopes future data', async () => {
  open()
  await screen.findByRole('heading', { name: 'Where it went' })
  fireEvent.click(screen.getByRole('link', { name: 'September' }))
  expect(screen.getByText('No entries recorded for this month.')).toBeTruthy()
  expect(screen.queryByRole('link', { name: /view entries/ })).toBeNull()
  expect(screen.queryByRole('link', { name: /Food \(archived\)/ })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Day by day' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Review month'), { target: { value: '2026-12' } })
  expect(screen.getByText('December 2026 hasn’t started yet.')).toBeTruthy()
  expect(screen.queryByRole('link', { name: /view entries/ })).toBeNull()
  expect(screen.getByRole('link', { name: 'Open its budget' }).getAttribute('href')).toBe(
    '/budget?month=2026-12',
  )
  expect(screen.getByRole('link', { name: 'Current budget' }).getAttribute('href')).toBe(
    '/budget?month=2026-10',
  )
})
it('leaves the chart out when there is nothing to draw', async () => {
  read.mockResolvedValue({ ...data, rows: [income('allowance')] })
  open()
  expect(await screen.findByRole('heading', { name: 'Income and spending' })).toBeTruthy()
  expect(screen.queryByRole('group', { name: 'Net spending by month' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Where it went' })).toBeNull()
})
it('moves the whole page to the month whose bar you tap', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [
      ledgerRow('now', { amount_centavos: -10000 }),
      ledgerRow('before', { amount_centavos: -30000, occurred_at: '2026-08-05T04:00:00Z' }),
    ],
  })
  open()
  const bars = await screen.findByRole('group', { name: 'Net spending by month' })
  const pressed = () =>
    [...bars.querySelectorAll('[aria-pressed="true"]')].map((b) => b.textContent)
  expect(pressed()).toEqual(['Oct'])

  fireEvent.click(screen.getByRole('button', { name: /^August 2026, net ₱300\.00/ }))
  expect(pressed()).toEqual(['Aug'])
  expect((screen.getByLabelText('Review month') as HTMLInputElement).value).toBe('2026-08')
  expect(screen.getByRole('link', { name: '₱300.00, view entries' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Wed, Aug 5, net ₱300.00' })).toBeTruthy()
  // The same six months stay on the chart, so the bars never move under your thumb.
  expect(bars.textContent).toBe('MayJunJulAugSepOct')

  fireEvent.click(screen.getByRole('link', { name: '₱300.00, view entries' }))
  expect(JSON.parse(screen.getByTestId('destination').textContent!).state).toEqual({
    from: '2026-08-01',
    to: '2026-08-31',
  })
})
it('steps back past the six months on the chart and offers a way home', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [...data.rows, ledgerRow('winter', { occurred_at: '2026-02-05T04:00:00Z' })],
  })
  open('/insights?month=2026-05')
  const bars = await screen.findByRole('group', { name: 'Net spending by month' })
  const input = screen.getByLabelText('Review month') as HTMLInputElement
  expect(screen.queryByRole('button', { name: 'Back to October 2026' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Previous month' }))
  expect(bars.textContent).toBe('NovDecJanFebMarApr')
  // Even where there is nothing left to draw.
  fireEvent.change(input, { target: { value: '2025-01' } })
  expect(screen.queryByRole('group', { name: 'Net spending by month' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Back to October 2026' }))
  expect(screen.getByRole('group', { name: 'Net spending by month' }).textContent).toBe(
    'MayJunJulAugSepOct',
  )
  expect(input.value).toBe('2026-10')
})
it('ignores stale refresh responses and retries read failures', async () => {
  let resolveOld!: (value: ReviewSnapshot) => void
  read.mockImplementationOnce(
    () =>
      new Promise<ReviewSnapshot>((resolve) => {
        resolveOld = resolve
      }),
  )
  open()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture' }))
  await screen.findByRole('link', { name: /Food \(archived\)/ })
  await act(async () => resolveOld({ ...data, rows: [] }))
  expect(screen.getByRole('link', { name: /Food \(archived\)/ })).toBeTruthy()
  read.mockRejectedValueOnce(new Error('Read failed'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture' }))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await screen.findByRole('heading', { name: 'Where it went' })
  expect(screen.queryByRole('alert')).toBeNull()
})
it('keeps the last figures on screen while a refresh is still loading', async () => {
  open()
  await screen.findByRole('link', { name: '₱123.45, view entries' })
  let finish!: (value: ReviewSnapshot) => void
  read.mockImplementationOnce(() => new Promise<ReviewSnapshot>((resolve) => (finish = resolve)))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh fixture' }))
  expect(screen.getByRole('link', { name: '₱123.45, view entries' })).toBeTruthy()
  await act(async () => finish({ ...data, rows: [ledgerRow('new', { amount_centavos: -500 })] }))
  expect(screen.getByRole('link', { name: '₱5.00, view entries' })).toBeTruthy()
})
it('opens a day using keyboard-compatible controls and Back restores month/day', async () => {
  open('/calendar?month=2026-10')
  const day = await screen.findByRole('button', { name: '2026-10-19, 1 item' })
  expect(day.textContent).toBe('19')
  day.focus()
  fireEvent.keyDown(day, { key: 'ArrowRight' })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '2026-10-20, 0 items' }))
  fireEvent.click(day)
  expect(screen.getByRole('heading', { name: '2026-10-19 · 1 item' })).toBeTruthy()
  fireEvent.click(screen.getByRole('link', { name: 'View these dates in History' }))
  expect(JSON.parse(screen.getByTestId('destination').textContent!).state).toEqual({
    from: '2026-10-19',
    to: '2026-10-19',
  })
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  await screen.findByRole('button', { name: 'Close day' })
  expect(
    screen.getByRole('button', { name: '2026-10-19, 1 item' }).getAttribute('aria-pressed'),
  ).toBe('true')
  fireEvent.click(screen.getByRole('link', { name: 'Expense' }))
  expect(JSON.parse(screen.getByTestId('destination').textContent!).search).toBe(
    '?receipt=purchase',
  )
})
it('shows empty agenda and rejects invalid URL dates without changing records', async () => {
  read.mockResolvedValue({ ...data, rows: [] })
  open('/calendar?month=2026-02&day=2026-02-31')
  await screen.findByText('No items for this month.')
  expect(screen.queryByRole('button', { name: 'Close day' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
  await waitFor(() =>
    expect((screen.getByLabelText('Month') as HTMLInputElement).value).toBe('2026-03'),
  )
  expect(read).toHaveBeenCalledOnce()
})

it('keeps current overdue subscriptions visible while reviewing earlier and future months', async () => {
  const id = crypto.randomUUID()
  const definition: ScheduleDefinition = {
    id: crypto.randomUUID(),
    key: `schedule:${id}`,
    previous_event_id: null,
    type: 'schedule',
    schedule_id: id,
    name: 'Unpaid subscription',
    kind: 'subscription',
    envelope_id: crypto.randomUUID(),
    category_id: crypto.randomUUID(),
    money_type: 'online',
    start_on: '2026-09-01',
    day: 1,
    effective_month: '2026-09',
    state: 'active',
    amounts: [10000],
    fees: [0],
    purchase_reviewed: false,
    legacy_template_id: null,
    cutover_on: null,
  }
  read.mockResolvedValue({ ...data, rows: [], audit: auditWithSchedules([], [definition]) })
  open('/calendar?month=2026-08')
  const overdue = await screen.findByText('Unresolved overdue on other dates (2)')
  expect(screen.getByText('No items for this month.')).toBeTruthy()
  fireEvent.click(overdue)
  expect(screen.getAllByRole('link', { name: 'Unpaid subscription' })).toHaveLength(2)
  expect(screen.getByText(/Overdue · 2026-09-01/)).toBeTruthy()
  expect(screen.getByText(/Overdue · 2026-10-01/)).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-11' } })
  expect(screen.getByText('Unresolved overdue on other dates (2)')).toBeTruthy()
  expect(screen.getByText(/Scheduled · 2026-11-01/)).toBeTruthy()
  expect(screen.getAllByRole('link', { name: 'Unpaid subscription' })).toHaveLength(3)
})

it('opens the exact dates behind a month in the written-out figures', async () => {
  open('/insights?month=2026-10')
  fireEvent.click(await screen.findByRole('link', { name: /Oct 1–24\s*₱123\.45/ }))
  expect(JSON.parse(screen.getByTestId('destination').textContent!).state).toEqual({
    from: '2026-10-01',
    to: '2026-10-24',
  })
})

it('compares the same dates and shows how last month ended as a separate part of its bar', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [
      ledgerRow('today', { amount_centavos: -10000 }),
      ledgerRow('prior', { amount_centavos: -5000, occurred_at: '2026-09-24T04:00:00Z' }),
      ledgerRow('later', { amount_centavos: -15000, occurred_at: '2026-09-25T04:00:00Z' }),
    ],
  })
  open()
  await waitFor(() => expect(comparison()).toBe('₱50.00 more than Sep 1–24'))
  expect(screen.getByRole('button', { name: /^September 2026/ }).getAttribute('aria-label')).toBe(
    'September 2026, net ₱200.00, ₱50.00 by day 24',
  )
  expect(barHeights().slice(-2)).toEqual([
    ['100%', '25%'],
    ['50%', '50%'],
  ])
  expect(legend()).toBe('Days 1–24Rest of month')

  // A finished month is compared whole, and the running one says it is not finished.
  fireEvent.click(screen.getByRole('button', { name: /^September 2026/ }))
  expect(barHeights().slice(-2)).toEqual([
    ['100%', '100%'],
    ['50%', '50%'],
  ])
  expect(legend()).toBe('Oct is only 24 days in')
})
it('makes no comparison with a month that has nothing in it', async () => {
  open()
  await screen.findByRole('heading', { name: 'Where it went' })
  expect(comparison()).toBeUndefined()
})
it('compares finished months whole', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [
      ledgerRow('june', { amount_centavos: -9000, occurred_at: '2026-06-30T04:00:00Z' }),
      ledgerRow('july', { amount_centavos: -5000, occurred_at: '2026-07-31T04:00:00Z' }),
      ledgerRow('august', { amount_centavos: -5000, occurred_at: '2026-08-31T04:00:00Z' }),
    ],
  })
  open('/insights?month=2026-07')
  await waitFor(() => expect(comparison()).toBe('₱40.00 less than June'))
  fireEvent.click(screen.getByRole('button', { name: /^August 2026/ }))
  expect(comparison()).toBe('Same as July')
})
it('shows a shortfall without opening Money now', async () => {
  open()
  const label = await screen.findByText(/Envelope shortfall/)
  expect(label.closest('summary')).toBeTruthy()
  expect(label.textContent).toBe('Envelope shortfall ₱123.45')
})

it('shows what each day cost and opens that day', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [
      ledgerRow('small', { amount_centavos: -5000, occurred_at: '2026-10-05T04:00:00Z' }),
      ledgerRow('usual', { amount_centavos: -10000, occurred_at: '2026-10-06T04:00:00Z' }),
      ledgerRow('again', { amount_centavos: -10000, occurred_at: '2026-10-07T04:00:00Z' }),
      ledgerRow('huge', { amount_centavos: -90000, occurred_at: '2026-10-08T04:00:00Z' }),
      refund('returned', { occurred_at: '2026-10-09T04:00:00Z' }),
    ],
  })
  open()
  const grid = await screen.findByRole('group', { name: 'Net spending by day' })
  const tile = (name: string) => screen.getByRole('button', { name })
  expect(tile('Mon, Oct 5, net ₱50.00').dataset.level).toBe('1')
  expect(tile('Tue, Oct 6, net ₱100.00').dataset.level).toBe('2')
  expect(tile('Thu, Oct 8, net ₱900.00').dataset.level).toBe('4')
  expect(tile('Fri, Oct 9, net -₱90.00').dataset.level).toBe('back')
  expect(tile('Sat, Oct 10, net ₱0.00').dataset.level).toBe('0')
  expect(screen.getByText('Money back')).toBeTruthy()
  // Days that have not happened yet are not buttons.
  expect(grid.querySelectorAll('button')).toHaveLength(24)
  expect(screen.getByRole('link', { name: /Biggest day Thu, Oct 8/ })).toBeTruthy()

  fireEvent.click(tile('Mon, Oct 5, net ₱50.00'))
  expect(tile('Mon, Oct 5, net ₱50.00').getAttribute('aria-pressed')).toBe('true')
  expect(screen.queryByText('Biggest day')).toBeNull()
  fireEvent.click(screen.getByRole('link', { name: /^Mon, Oct 5/ }))
  expect(JSON.parse(screen.getByTestId('destination').textContent!).state).toEqual({
    from: '2026-10-05',
    to: '2026-10-05',
  })
  // Coming back still has that day picked, and tapping it again lets go.
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  const again = await screen.findByRole('button', { name: 'Mon, Oct 5, net ₱50.00' })
  expect(again.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(again)
  expect(screen.getByText('Biggest day')).toBeTruthy()
})
it('moves around the days with arrow keys and stays inside the month so far', async () => {
  open()
  const biggest = await screen.findByRole('button', { name: 'Mon, Oct 19, net ₱123.45' })
  const stops = () => document.querySelectorAll('.day-grid button[tabindex="0"]')
  expect([...stops()]).toEqual([biggest])
  biggest.focus()
  fireEvent.keyDown(biggest, { key: 'ArrowUp' })
  const above = screen.getByRole('button', { name: /^Mon, Oct 12/ })
  expect(document.activeElement).toBe(above)
  expect([...stops()]).toEqual([above])
  const today = screen.getByRole('button', { name: /^Sat, Oct 24/ })
  today.focus()
  fireEvent.keyDown(today, { key: 'ArrowRight' })
  expect(document.activeElement).toBe(today)
})

it('sets income against net spending on one scale', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [income('allowance'), ledgerRow('food', { amount_centavos: -5000 })],
  })
  open()
  const section = (await screen.findByRole('heading', { name: 'Income and spending' })).closest(
    'section',
  )!
  expect(section.textContent).toContain('Income₱200.00')
  expect(section.textContent).toContain('Net spending₱50.00')
  expect(section.textContent).toContain('Left over₱150.00')
  expect(
    [...section.querySelectorAll<HTMLElement>('.chart-fill')].map((bar) => bar.style.width),
  ).toEqual(['100%', '25%'])
})
it('says so when more went out than came in', async () => {
  open()
  const label = await screen.findByText('Spent beyond income')
  expect(label.nextElementSibling?.textContent).toBe('₱123.45')
})
it('handles a month with only a refund', async () => {
  read.mockResolvedValue({ ...data, rows: [refund('returned')] })
  open()
  expect(await screen.findByRole('link', { name: '-₱90.00, view entries' })).toBeTruthy()
  expect(screen.getByText('Only refunds this month, no purchases.')).toBeTruthy()
  expect(screen.queryByText('Biggest day')).toBeNull()
  expect(screen.getByRole('link', { name: /^Mon, Oct 19.*-₱90\.00/ })).toBeTruthy()
  // Its bar hangs below zero.
  const [bar] = document.querySelectorAll<HTMLElement>('.month-bars button:last-child .month-bar')
  expect([bar.style.bottom, bar.style.height]).toEqual(['0%', '100%'])
})
it('says category shares are before refunds, since refunds have no category', async () => {
  read.mockResolvedValue({
    ...data,
    rows: [ledgerRow('shoes', { amount_centavos: -30000 }), refund('returned')],
  })
  open()
  expect(await screen.findByRole('link', { name: '₱210.00, view entries' })).toBeTruthy()
  expect(screen.getByText(/before refunds/).textContent).toBe('₱300.00 before refunds')
})
