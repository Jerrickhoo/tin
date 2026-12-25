import { Fragment, useMemo, type CSSProperties, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Chevron } from '../../components/Chevron'
import type { ReviewSnapshot } from '../../db/review'
import { validMonth } from '../../lib/budget'
import {
  daysInMonth,
  manilaDayKey,
  manilaMonthKey,
  monthLabel,
  nextMonthKey,
  pad2,
  prevMonthKey,
} from '../../lib/dates'
import { formatPHP } from '../../lib/money'
import {
  getMoneyBucketLabel,
  summarizeMoneyTypeTotals,
  type MoneyBucket,
} from '../../lib/money-type'
import { comparableReview, currentFunds, reviewWindow, rowsByMonth } from '../../lib/review'
import { spendingDays } from '../../lib/spending-series'
import { CategoryBars, IncomeBars, MonthBars, SpendingCalendar } from './ReportCharts'
import { useReview } from './useReview'

type ReviewMonth = ReturnType<typeof comparableReview>[number]

const textLink = 'inline-flex min-h-11 min-w-11 items-center text-sm text-accent'
const monthName = new Intl.DateTimeFormat('en-PH', { month: 'short', timeZone: 'Asia/Manila' })

/** "Nov 1–25", or "Nov 1" on the first. */
function DateRange({ of: { month, through } }: { of: ReviewMonth }) {
  return (
    <>
      {monthName.format(new Date(month + '-15T12:00:00+08:00'))}{' '}
      <span className="tabular-nums">{through === 1 ? '1' : '1–' + through}</span>
    </>
  )
}

export function Insights() {
  const { data, now, error, retry, limited } = useReview()
  const [params, setParams] = useSearchParams()
  const current = manilaMonthKey(now)
  const requested = params.get('month')
  const month = validMonth(requested) ? requested : current

  // Replacing keeps the phone's Back button leaving the page, not undoing taps.
  function choose(value: string, day?: string | null) {
    if (validMonth(value)) setParams({ month: value, ...(day ? { day } : {}) }, { replace: true })
  }

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-5 py-8">
      <header className="below-notice flex flex-wrap items-center justify-between gap-x-2">
        <h1 className="font-display text-[1rem]">Insights</h1>
        <div className="month-stepper -mx-3 flex items-center">
          <button
            type="button"
            aria-label="Previous month"
            disabled={month === '2000-01'}
            onClick={() => choose(prevMonthKey(month))}
          >
            <Chevron to="left" />
          </button>
          <label>
            <span className="sr-only">Review month</span>
            <input
              type="month"
              min="2000-01"
              max="2199-12"
              value={month}
              onChange={(e) => choose(e.target.value)}
            />
          </label>
          <button
            type="button"
            aria-label="Next month"
            disabled={month === '2199-12'}
            onClick={() => choose(nextMonthKey(month))}
          >
            <Chevron />
          </button>
        </div>
      </header>
      {error ? (
        <div role="alert" className="card space-y-3 p-4">
          <p>{error}</p>
          <button
            type="button"
            className="press min-h-11 rounded-xl bg-accent px-4 text-sm font-semibold text-on-accent"
            onClick={retry}
          >
            Try again
          </button>
        </div>
      ) : !data ? (
        <InsightsSkeleton />
      ) : (
        <Review
          data={data}
          at={now.getTime()}
          month={month}
          current={current}
          day={params.get('day')}
          limited={limited}
          onChoose={choose}
        />
      )}
    </main>
  )
}

function Review({
  data,
  at,
  month,
  current,
  day,
  limited,
  onChoose,
}: {
  data: ReviewSnapshot
  at: number
  month: string
  current: string
  day: string | null
  limited: boolean
  onChoose: (month: string, day?: string | null) => void
}) {
  const now = useMemo(() => new Date(at), [at])
  const byMonth = useMemo(() => rowsByMonth(data.rows, now), [data, now])
  const [previous, selected] = useMemo(
    () => comparableReview(byMonth, month, now, [prevMonthKey(month), month]),
    [byMonth, month, now],
  )
  const points = useMemo(
    () => comparableReview(byMonth, month, now, reviewWindow(month, current)),
    [byMonth, month, current, now],
  )
  const days = useMemo(() => {
    const end =
      month === current ? now : new Date(`${month}-${daysInMonth(month)}T23:59:59.999+08:00`)
    return spendingDays(byMonth.get(month) ?? [], end, Number(manilaDayKey(end).slice(8)))
  }, [byMonth, month, current, now])

  const { summary } = selected
  const future = month > current
  const from = `${month}-01`
  const to = `${month}-${pad2(selected.through)}`
  const spent = summary.spendingCentavos > 0 || summary.returnedCentavos > 0
  const recorded = byMonth.has(month)
  // Six months of nothing would only be a blank box.
  const charted = points.some((p) => p.full.spendingCentavos > 0 || p.full.returnedCentavos > 0)
  const amount = formatPHP(summary.netSpendingCentavos)
  const figure = (
    <strong
      className="report-amount tabular-nums"
      style={{ '--digits': amount.length } as CSSProperties}
    >
      {amount.slice(0, -3)}
      <span>{amount.slice(-3)}</span>
    </strong>
  )

  return (
    <div className="grid gap-y-9 lg:grid-cols-2 lg:gap-x-14">
      <section aria-labelledby="net-title" className="min-w-0">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm text-ink-mute">
          <h2 id="net-title">Net spending</h2>
          {limited && <p role="status">Limited data until synced</p>}
        </div>
        {future ? (
          <div className="mb-6">
            <p role="status">{monthLabel(month)} hasn’t started yet.</p>
            <Link className={textLink} to={`/budget?month=${month}`}>
              Open its budget
            </Link>
          </div>
        ) : (
          <div className="mb-5" aria-live="polite">
            {recorded ? (
              <Link
                to="/history"
                state={{ from, to }}
                className="flex min-h-11 items-center gap-1 text-ink"
                aria-label={amount + ', view entries'}
              >
                {figure}
                <Chevron className="size-6 text-accent" />
              </Link>
            ) : (
              figure
            )}
            <p className="min-h-6 text-sm text-ink-soft">
              {recorded ? (
                <Comparison previous={previous} selected={selected} running={month === current} />
              ) : byMonth.size || limited ? (
                'No entries recorded for this month.'
              ) : (
                'Add an expense and your graphs show up here.'
              )}
            </p>
          </div>
        )}
        {charted && (
          <MonthBars points={points} month={month} current={current} onSelect={onChoose} />
        )}
        {points.at(-1)!.month < current && (
          <button type="button" className={textLink} onClick={() => onChoose(current)}>
            Back to {monthLabel(current)}
          </button>
        )}
      </section>

      {spent && (
        <>
          <section aria-labelledby="categories-title" className="min-w-0">
            <SectionTitle
              id="categories-title"
              aside={
                summary.returnedCentavos > 0 &&
                summary.spendingCentavos > 0 && (
                  <span className="text-sm text-ink-mute">
                    <span className="tabular-nums">{formatPHP(summary.spendingCentavos)}</span>{' '}
                    before refunds
                  </span>
                )
              }
            >
              Where it went
            </SectionTitle>
            {summary.spendingCentavos > 0 ? (
              <CategoryBars summary={summary} categories={data.categories} from={from} to={to} />
            ) : (
              <p className="text-sm text-ink-soft">Only refunds this month, no purchases.</p>
            )}
          </section>
          <section aria-labelledby="days-title" className="min-w-0">
            <SectionTitle
              id="days-title"
              aside={
                <Link
                  className={textLink}
                  to={`/calendar?month=${month}${day ? `&day=${day}` : ''}`}
                >
                  Calendar
                </Link>
              }
            >
              Day by day
            </SectionTitle>
            <SpendingCalendar
              month={month}
              days={days}
              picked={day}
              onPick={(date) => onChoose(month, date)}
            />
          </section>
        </>
      )}

      <div className="min-w-0 space-y-9">
        {(spent || summary.incomeCentavos > 0) && (
          <section aria-labelledby="income-title">
            <SectionTitle id="income-title">Income and spending</SectionTitle>
            <IncomeBars income={summary.incomeCentavos} spending={summary.netSpendingCentavos} />
          </section>
        )}
        <div>
          <MoneyNow data={data} now={now} current={current} />
          <details className="balance-details">
            <summary className="flex items-center gap-3">
              <span className="mr-auto">All the numbers</span>
            </summary>
            <Numbers data={data} selected={selected} points={points} future={future} />
          </details>
        </div>
      </div>
    </div>
  )
}

function SectionTitle({
  id,
  aside,
  children,
}: {
  id: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="mb-2 flex min-h-11 flex-wrap items-center justify-between gap-x-3">
      <h2 id={id} className="home-section-title text-lg font-semibold">
        {children}
      </h2>
      {aside}
    </div>
  )
}

/** This month against the last one, over the same dates. */
function Comparison({
  previous,
  selected,
  running,
}: {
  previous: ReviewMonth
  selected: ReviewMonth
  running: boolean
}) {
  const before = previous.summary
  if (!before.spendingCentavos && !before.returnedCentavos) return null
  const change = selected.summary.netSpendingCentavos - before.netSpendingCentavos
  const dates = running ? <DateRange of={previous} /> : monthLabel(previous.month).split(' ')[0]
  const shorter = previous.shorter && ', a shorter month'
  if (change === 0)
    return (
      <>
        Same as {dates}
        {shorter}
      </>
    )
  return (
    <>
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        className={`-mt-0.5 mr-1 inline size-4 ${change < 0 ? 'text-pos' : 'rotate-180 text-warn'}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 5v14m-6-6 6 6 6-6" />
      </svg>
      <span className="tabular-nums">{formatPHP(Math.abs(change))}</span>{' '}
      {change < 0 ? 'less' : 'more'} than {dates}
      {shorter}
    </>
  )
}

/** What you have today. It stays the same whichever month is on screen. */
function MoneyNow({ data, now, current }: { data: ReviewSnapshot; now: Date; current: string }) {
  const funds = useMemo(() => currentFunds(data, now), [data, now])
  const buckets = useMemo(
    () => summarizeMoneyTypeTotals(data.rows.filter((r) => Date.parse(r.occurred_at) <= +now)),
    [data, now],
  )
  const parts = [
    ['Available', funds.free, 'bg-pos'],
    ['Reserved for goals & bills', funds.reserved, 'bg-ink-mute'],
    ['Held for future budgets', funds.held, 'bg-(--chart-rest)'],
  ] as const
  const split = funds.reserved > 0 || funds.held > 0
  const whole = funds.free + funds.reserved + funds.held

  return (
    <details className="balance-details">
      <summary className="flex items-center gap-3">
        <span className="mr-auto min-w-0">
          Money now
          {funds.shortfall !== 0 && (
            <span className="block text-sm text-warn">
              Envelope shortfall <span className="tabular-nums">{formatPHP(funds.shortfall)}</span>
            </span>
          )}
          {funds.unfunded !== 0 && (
            <span className="block text-sm text-ink-soft">
              Unfunded through {monthLabel(funds.through)}{' '}
              <span className="tabular-nums">{formatPHP(funds.unfunded)}</span>
            </span>
          )}
        </span>
        <strong className="shrink-0 tabular-nums">{formatPHP(funds.cash)}</strong>
      </summary>
      <div className="space-y-4 pb-4">
        {split && (
          <div aria-hidden className="flex h-2 gap-0.5">
            {parts.map(
              ([label, amount, color]) =>
                amount > 0 && (
                  <span
                    key={label}
                    className={`chart-fill ${color}`}
                    style={{ width: (100 * amount) / whole + '%' }}
                  />
                ),
            )}
          </div>
        )}
        {/* When nothing is set aside, all of the total is available. */}
        {funds.free !== funds.cash && (
          <dl className="space-y-2">
            {parts.map(
              ([label, amount, color]) =>
                (amount !== 0 || label === 'Available') && (
                  <Money
                    key={label}
                    label={label}
                    value={amount}
                    color={split ? color : undefined}
                  />
                ),
            )}
            {funds.funded !== 0 && (
              <Money label={'Funded through ' + monthLabel(funds.through)} value={funds.funded} />
            )}
          </dl>
        )}
        <dl className="space-y-2">
          {(['reallife', 'online', 'untagged'] as MoneyBucket[]).map(
            (key) =>
              (key !== 'untagged' || buckets[key] !== 0) && (
                <Money key={key} label={getMoneyBucketLabel(key)} value={buckets[key]} />
              ),
          )}
        </dl>
        <nav aria-label="Money" className="flex flex-wrap gap-x-5">
          <Link className={textLink} to={`/budget?month=${current}`}>
            Current budget
          </Link>
          <Link className={textLink} to="/recurring">
            Upcoming
          </Link>
          <Link className={textLink} to="/debts">
            Debts
          </Link>
          <Link className={textLink} to="/settings/balances">
            Accounts
          </Link>
        </nav>
      </div>
    </details>
  )
}

/** The same figures as the graphs, written out. */
function Numbers({
  data,
  selected,
  points,
  future,
}: {
  data: ReviewSnapshot
  selected: ReviewMonth
  points: ReviewMonth[]
  future: boolean
}) {
  const { summary } = selected
  return (
    <div className="space-y-6 pb-5">
      {!future && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">
            <DateRange of={selected} />
          </h3>
          <dl className="space-y-2">
            <Money label="Income" value={summary.incomeCentavos} />
            <Money label="Gross spending" value={summary.spendingCentavos} />
            <Money label="Refunds & reimbursements" value={summary.returnedCentavos} />
            <Money label="Net spending" value={summary.netSpendingCentavos} />
            {summary.adjustmentNetCentavos !== 0 && (
              <Money label="Balance adjustments" value={summary.adjustmentNetCentavos} />
            )}
          </dl>
          <p className="text-xs text-ink-mute">
            Refunds count on the day you get them. Loans, transfers and adjustments are left out of
            income and spending.
          </p>
        </section>
      )}
      <section>
        <h3 className="text-sm font-semibold">Net spending by month</h3>
        <ul>
          {[...points].reverse().map((point) => (
            <li key={point.month}>
              <Link
                className="flex min-h-11 items-center gap-3 text-sm text-ink"
                to="/history"
                state={{
                  from: `${point.month}-01`,
                  to: `${point.month}-${pad2(point.through)}`,
                }}
              >
                <span className="mr-auto">
                  <DateRange of={point} />
                  {point.shorter && ', shorter month'}
                </span>
                <span className="tabular-nums">{formatPHP(point.summary.netSpendingCentavos)}</span>
                <Chevron className="-ml-2 size-5 text-ink-mute" />
              </Link>
            </li>
          ))}
        </ul>
      </section>
      {summary.perEnvelope.size > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Envelopes in and out</h3>
          <dl className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-4 gap-y-2 text-sm">
            {[...summary.perEnvelope].map(([id, flow]) => (
              <Fragment key={id}>
                <dt className="break-words">
                  {data.envelopes.find((e) => e.id === id)?.name ?? 'Unknown envelope'}
                </dt>
                <dd className="text-right tabular-nums">+{formatPHP(flow.inflowCentavos)}</dd>
                <dd className="text-right tabular-nums">−{formatPHP(flow.outflowCentavos)}</dd>
              </Fragment>
            ))}
          </dl>
          <p className="text-xs text-ink-mute">Transfers and adjustments are counted here.</p>
        </section>
      )}
    </div>
  )
}

function Money({ label, value, color }: { label: string; value: number; color?: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
      <dt className="flex items-center gap-2">
        {color && <span aria-hidden className={`size-2.5 rounded-xs ${color}`} />}
        {label}
      </dt>
      <dd className="tabular-nums">{formatPHP(value)}</dd>
    </div>
  )
}

/** Grey shapes in the same places as the real page, so nothing jumps when it loads. */
function InsightsSkeleton() {
  return (
    <div role="status" className="animate-pulse motion-reduce:animate-none">
      <span className="sr-only">Loading your insights…</span>
      <div className="h-4 w-24 rounded-sm bg-raised" />
      <div className="mt-3 h-12 w-52 rounded-md bg-raised" />
      <div className="mt-3 h-4 w-44 rounded-sm bg-raised" />
      <div className="mt-8 flex h-32 items-end justify-around">
        {['h-3/5', 'h-4/5', 'h-2/3', 'h-full', 'h-5/6', 'h-3/4'].map((height) => (
          <div key={height} className={`w-6 rounded-t-xs bg-raised ${height}`} />
        ))}
      </div>
      <div className="mt-14 h-6 w-36 rounded-sm bg-raised" />
      <div className="mt-6 space-y-7">
        {['w-full', 'w-3/4', 'w-1/2', 'w-1/3'].map((width) => (
          <div key={width} className="space-y-3">
            <div className="h-3 w-20 rounded-sm bg-raised" />
            <div className={`h-2 rounded-xs bg-raised ${width}`} />
          </div>
        ))}
      </div>
    </div>
  )
}
