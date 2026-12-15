import { CategoryBar, CategoryDot, CategoryRing, MonthBars } from './ReportCharts'
import { Link, useSearchParams } from 'react-router'
import {
  daysInMonth,
  manilaDayKey,
  manilaMonthKey,
  monthLabel,
  nextMonthKey,
  prevMonthKey,
} from '../../lib/dates'
import { validMonth } from '../../lib/budget'
import { spendBreakdown, summarizeMonth } from '../../lib/analytics'
import { actualMonthRows } from '../../lib/calendar'
import { comparableReview, currentFunds } from '../../lib/review'
import { formatPHP } from '../../lib/money'
import {
  getMoneyBucketLabel,
  summarizeMoneyTypeTotals,
  type MoneyBucket,
} from '../../lib/money-type'
import { useReview } from './useReview'

const link = 'inline-block min-h-11 py-2 text-sm text-accent'
const button = 'min-h-11 min-w-11 rounded-xl border border-line px-3 py-2 text-sm'
export function Insights() {
  const { data, now, error, retry, limited } = useReview()
  const [params, setParams] = useSearchParams()
  const requested = params.get('month'),
    current = manilaMonthKey(now)
  const month = validMonth(requested) ? requested : current
  function choose(value: string) {
    if (validMonth(value)) setParams({ month: value })
  }
  const future = month > current
  const rows = data ? actualMonthRows(data.rows, month, now) : []
  const summary = summarizeMonth(rows)
  const trend = data ? comparableReview(data.rows, month, now) : []
  const previous = trend.at(-2)
  const funds = data ? currentFunds(data, now) : null
  const buckets = summarizeMoneyTypeTotals(
    data?.rows.filter((r) => Date.parse(r.occurred_at) <= now.getTime()) ?? [],
  )
  const from = `${month}-01`,
    to = month === current ? manilaDayKey(now) : `${month}-${daysInMonth(month)}`
  const breakdown = spendBreakdown(summary, 5)
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-5 py-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-[1rem]">Insights</h1>
        <Link className={link} to={`/calendar?month=${month}`}>
          Calendar
        </Link>
      </div>
      <div className="review-month flex flex-wrap items-center gap-2">
        <button
          className={button}
          aria-label="Previous month"
          disabled={month === '2000-01'}
          onClick={() => choose(prevMonthKey(month))}
        >
          ‹
        </button>
        <label className="min-w-0 flex-1">
          <span className="sr-only">Review month</span>
          <input
            className="block min-h-11 w-full min-w-0 rounded-xl border border-line bg-base px-2"
            type="month"
            min="2000-01"
            max="2199-12"
            value={month}
            onChange={(e) => choose(e.target.value)}
          />
        </label>
        <button
          className={button}
          aria-label="Next month"
          disabled={month === '2199-12'}
          onClick={() => choose(nextMonthKey(month))}
        >
          ›
        </button>
      </div>
      {month !== current && (
        <button className={`${button} self-start`} onClick={() => choose(current)}>
          Back to current month
        </button>
      )}
      {error ? (
        <div role="alert">
          {error}
          <button className={button} onClick={retry}>
            Try again
          </button>
        </div>
      ) : !data || !funds ? (
        <p role="status">Counting the centavos…</p>
      ) : (
        <>
          {limited && (
            <p role="status" className="text-sm text-ink-soft">
              Limited data. Totals may change after sync.
            </p>
          )}
          {future && (
            <p role="status">
              Future budget context only. No actual activity yet. Expected income is not available
              cash.{' '}
              <Link className={link} to={`/budget?month=${month}`}>
                Open future budget
              </Link>
            </p>
          )}
          {!future && rows.length === 0 && (
            <p role="status">
              No actual entries this month. Zero recorded activity does not prove there was no
              spending.
            </p>
          )}
          <section className="ledger-section space-y-3" aria-labelledby="spending-title">
            <h2 id="spending-title" className="font-semibold">
              Spending & returns
            </h2>

            <div className="comparison-bars">
              {(
                [
                  ['Income', summary.incomeCentavos, 'var(--color-pos)'],
                  ['Gross spending', summary.spendingCentavos, 'var(--color-accent)'],
                ] as const
              ).map(([name, amount, color]) => (
                <dl key={name}>
                  <Money label={name} value={amount} />
                  <div className="comparison-track" aria-hidden>
                    <div
                      style={{
                        background: color,
                        width:
                          (100 * amount) /
                            Math.max(summary.incomeCentavos, summary.spendingCentavos, 1) +
                          '%',
                      }}
                    />
                  </div>
                </dl>
              ))}
            </div>
            <dl className="space-y-2">
              <Money label="Returns" value={summary.returnedCentavos} />
              {(future || !previous) && (
                <Money label="Net spending" value={summary.netSpendingCentavos} />
              )}
            </dl>
            {!future && previous && <NetComparison periods={trend.slice(-2).reverse()} />}
            <details className="report-details">
              <summary className="text-sm font-medium text-ink-soft">Calculation</summary>
              <p>
                {from} – {to} · Manila dates
              </p>
              <p className="text-sm text-ink-soft">
                Refunds and reimbursements reduce net spending on receipt day. Principal and
                transfers are excluded. Adjustments {formatPHP(summary.adjustmentNetCentavos)}{' '}
                affect balances separately.
              </p>
              {!future && previous && (
                <p className="text-sm">
                  Previous gross {formatPHP(previous.summary.spendingCentavos)} · returned{' '}
                  {formatPHP(previous.summary.returnedCentavos)}.
                  {month === current && ' Today is still in progress.'}
                </p>
              )}
            </details>
            <Link className={link} to="/history" state={{ from, to }}>
              View entries
            </Link>
          </section>
          <section className="ledger-section space-y-3" aria-labelledby="categories-title">
            <h2 id="categories-title" className="font-semibold">
              Top categories
            </h2>

            {breakdown.slices.length ? (
              <>
                <CategoryRing data={breakdown} />
                <ul>
                  {breakdown.slices.map((slice, index) => {
                    const category = data.categories.find((c) => c.id === slice.categoryId)
                    return (
                      <li key={slice.key}>
                        <Link
                          className="flex min-h-12 flex-wrap items-center justify-between gap-2 py-2.5 text-sm text-ink"
                          to="/history"
                          state={{
                            from,
                            to,
                            ...(slice.categoryId ? { categoryIds: [slice.categoryId] } : {}),
                          }}
                        >
                          <span className="min-w-0 break-words">
                            <CategoryDot index={index} />
                            {slice.categoryId
                              ? `${category?.name ?? 'Unknown category'}${category?.archived_at ? ' (archived)' : ''}`
                              : slice.rolledUp
                                ? `Other (${slice.rolledUp}) · all entries`
                                : 'Uncategorized · all entries'}
                          </span>
                          <span className="tabular-nums">
                            {formatPHP(slice.centavos)} · {(slice.shareBp / 100).toFixed(1)}%
                          </span>
                          <CategoryBar index={index} shareBp={slice.shareBp} />
                        </Link>
                      </li>
                    )
                  })}
                </ul>
              </>
            ) : (
              <p>No recorded purchases in this period.</p>
            )}
          </section>
          <section className="ledger-section space-y-3" aria-labelledby="funds-title">
            <h2 id="funds-title" className="font-semibold">
              Current money & commitments
            </h2>
            <dl className="space-y-2">
              <Money label="Total balance" value={funds.cash} />
              <Money label="Available" value={funds.free} />
              {funds.shortfall !== 0 && (
                <Money label="Envelope shortfall" value={funds.shortfall} />
              )}
              {funds.unfunded !== 0 && (
                <Money
                  label={'Unfunded through ' + monthLabel(funds.through)}
                  value={funds.unfunded}
                />
              )}
            </dl>
            <details className="report-details">
              <summary className="text-sm text-ink-soft">Balance breakdown</summary>
              <dl className="space-y-2">
                {(['reallife', 'online', 'untagged'] as MoneyBucket[]).map((key) => (
                  <Money key={key} label={getMoneyBucketLabel(key)} value={buckets[key]} />
                ))}
                <Money label="Held for future budgets" value={funds.held} />
                <Money label="Reserved for goals & bills" value={funds.reserved} />
                <Money label={'Funded through ' + monthLabel(funds.through)} value={funds.funded} />
              </dl>
              <p>
                As of {manilaDayKey(now)}. Accounts and envelopes show the same money. Settings
                observations are excluded.
              </p>
              <p>
                Commitments include overdue bills, installments and dated debts. See Debts for
                undated balances.
              </p>
            </details>
            <div className="flex flex-wrap gap-x-4">
              <Link className={link} to={`/budget?month=${current}`}>
                Current budget
              </Link>
              <Link className={link} to="/recurring">
                Upcoming
              </Link>
              <Link className={link} to="/debts">
                Debts
              </Link>
              <Link className={link} to="/settings#current-money">
                Accounts
              </Link>
            </div>
          </section>
          <section className="ledger-section space-y-3" aria-labelledby="trend-title">
            <h2 id="trend-title" className="font-semibold">
              Recent spending
            </h2>
            {!future && <MonthBars trend={trend} partial={month === current} />}
            {future ? (
              <p>Trends become available when this period begins.</p>
            ) : (
              <details className="report-details">
                <summary className="text-sm text-ink-soft">Monthly amounts</summary>
                <p>Gross / returned / net. Zero means no recorded activity.</p>
                <ul>
                  {trend.map((point) => (
                    <li key={point.month} className="border-t border-line">
                      <Link
                        className="block min-h-11 py-2 text-sm text-accent"
                        to="/history"
                        state={{
                          from: `${point.month}-01`,
                          to: `${point.month}-${String(point.through).padStart(2, '0')}`,
                        }}
                      >
                        {monthLabel(point.month)} · days 1–{point.through}
                        {point.shorter ? ' (shorter month)' : ''}
                        <span className="block">
                          {formatPHP(point.summary.spendingCentavos)} /{' '}
                          {formatPHP(point.summary.returnedCentavos)} /{' '}
                          {formatPHP(point.summary.netSpendingCentavos)}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>
          <details className="ledger-section">
            <summary className="min-h-11 cursor-pointer font-semibold">Envelope flows</summary>
            <p className="mb-3 text-sm text-ink-soft">
              {monthLabel(month)} actual signed flows include transfers and adjustments. They are
              not extra income or spending.
            </p>
            {[...summary.perEnvelope].map(([id, flow]) => (
              <p className="break-words py-2 text-sm" key={id}>
                {data.envelopes.find((e) => e.id === id)?.name ?? 'Unknown envelope'} · in{' '}
                {formatPHP(flow.inflowCentavos)} · out {formatPHP(flow.outflowCentavos)}
              </p>
            ))}
            {!summary.perEnvelope.size && <p>No recorded flows.</p>}
          </details>
        </>
      )}
    </main>
  )
}
function Money({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-sm">
      <dt>{label}</dt>
      <dd className="tabular-nums">{formatPHP(value)}</dd>
    </div>
  )
}

function NetComparison({ periods }: { periods: ReturnType<typeof comparableReview> }) {
  // Use one zero line for both months, even if returns exceeded purchases.
  const values = periods.map((p) => p.summary.netSpendingCentavos)
  const low = Math.min(0, ...values)
  const span = Math.max(0, ...values) - low || 1
  return (
    <div
      role="group"
      aria-label="Net spending comparison"
      className="space-y-3 border-t border-line pt-3"
    >
      <p className="text-sm font-semibold">Net spending</p>
      {periods.map(({ month, through }, index) => {
        const net = values[index]
        const label = new Date(month + '-01T12:00:00+08:00').toLocaleString('en-PH', {
          month: 'short',
          timeZone: 'Asia/Manila',
        })
        return (
          <dl key={month}>
            <Money label={label + ' ' + (through === 1 ? '1' : '1–' + through)} value={net} />
            <div aria-hidden className="comparison-track relative">
              <div
                style={{
                  marginLeft: (100 * (Math.min(0, net) - low)) / span + '%',
                  width: (100 * Math.abs(net)) / span + '%',
                  background: index === 0 ? 'var(--color-accent)' : 'var(--color-ink-mute)',
                }}
              />
              {low < 0 && (
                <span
                  className="absolute inset-y-0 border-l border-ink"
                  style={{ left: (-100 * low) / span + '%' }}
                />
              )}
            </div>
          </dl>
        )
      })}
    </div>
  )
}
