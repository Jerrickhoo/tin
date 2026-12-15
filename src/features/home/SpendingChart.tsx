import { useId, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { runningSpend, spendingDays } from '../../lib/spending-series'
import type { EntryRow } from '../../lib/groups'
import { formatPHP } from '../../lib/money'

const shortDate = new Intl.DateTimeFormat('en-PH', {
  day: 'numeric',
  month: 'short',
  timeZone: 'Asia/Manila',
})
const dateLabel = (key: string) => shortDate.format(new Date(key + 'T00:00:00+08:00'))

export function SpendingChart({
  rows,
  asOf,
  envelope,
}: {
  rows: EntryRow[]
  asOf: Date
  envelope?: { id: string; name: string }
}) {
  const [scoped, setScoped] = useState(false)
  const envelopeId = scoped ? envelope?.id : undefined
  const days = useMemo(
    () =>
      spendingDays(envelopeId ? rows.filter((row) => row.envelope_id === envelopeId) : rows, asOf),
    [rows, asOf, envelopeId],
  )
  const id = useId()
  const [period, setPeriod] = useState('7D')
  const [picked, setPicked] = useState<string | null>(null)
  const count = period === 'Month' ? Number(days.at(-1)!.date.slice(8)) : parseInt(period)
  const current = runningSpend(days.slice(-count))
  const previous = runningSpend(days.slice(-count * 2, -count))
  const index = current.findIndex((d) => d.date === picked)
  const focus = current[index] ?? current.at(-1)!
  const end = current.at(-1)!.date
  const compare = previous.some((d) => d.activity)
  const values = [...current, ...previous].map((d) => d.total)
  const low = Math.min(0, ...values),
    high = Math.max(0, ...values)
  const x = (i: number) => (count === 1 ? 294 : 6 + (288 * i) / (count - 1))
  const y = (amount: number) => 108 - (98 * (amount - low)) / (high - low || 1)
  const line = (series: typeof current) =>
    (count === 1 ? 'M6 ' + y(0) : '') +
    series.map((d, i) => (i === 0 && count > 1 ? 'M' : ' L') + x(i) + ' ' + y(d.total)).join('')
  const dotX = x(index < 0 ? count - 1 : index)
  const active = index >= 0
  const from = active ? focus.date : current[0].date
  const to = active ? focus.date : end
  return (
    <section className="spending-chart" aria-label="Net spending">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h2 className="font-semibold">Net spending</h2>
        {envelope && (
          <div className="periods min-w-0 gap-1" role="group" aria-label="Spending envelope">
            <button type="button" aria-pressed={!scoped} onClick={() => setScoped(false)}>
              All
            </button>
            <button
              type="button"
              className="max-w-40 truncate"
              aria-pressed={scoped}
              onClick={() => setScoped(true)}
            >
              {envelope.name}
            </button>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <Link
          to="/history"
          state={envelopeId ? { from, to, envelopeIds: [envelopeId] } : { from, to }}
          className="flex min-h-11 items-center gap-2"
          aria-label={
            (active ? 'Day’s entries' : 'View entries') +
            ', ' +
            formatPHP(active ? focus.net : focus.total)
          }
        >
          <strong className="chart-amount tabular-nums">
            {formatPHP(active ? focus.net : focus.total)}
          </strong>
          <svg
            aria-hidden
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            stroke="var(--color-accent)"
            strokeWidth="1.6"
          >
            <path d="m5 2 5 5-5 5" />
          </svg>
        </Link>
        <div className="periods" role="group" aria-label="Spending period">
          {['7D', '30D', 'Month'].map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={period === p}
              onClick={() => {
                setPeriod(p)
                setPicked(null)
              }}
            >
              {p}
            </button>
          ))}
        </div>
      </div>
      <div className="flex justify-end">
        {active ? (
          <button
            className="flex min-h-11 items-center gap-2 text-sm text-accent"
            aria-label="Show full period"
            onClick={() => setPicked(null)}
          >
            {dateLabel(focus.date)} <span aria-hidden>×</span>
          </button>
        ) : (
          compare && (
            <span className="flex items-center gap-1.5 text-xs text-ink-soft">
              <span className="w-3 border-t-2 border-dashed border-ink-mute" />
              Prior {count}
              {count === 1 ? ' day' : ' days'} · {formatPHP(previous.at(-1)!.total)}
            </span>
          )
        )}
      </div>
      {!current.some((d) => d.activity) && !compare ? (
        <p className="py-5 text-sm text-ink-mute">No spending recorded.</p>
      ) : (
        <>
          <div className="relative mt-1">
            <svg
              viewBox="0 0 300 118"
              className="block w-full"
              role="img"
              aria-label={
                'Cumulative net spending through ' + focus.date + ' is ' + formatPHP(focus.total)
              }
            >
              <defs>
                <pattern id={id} patternUnits="userSpaceOnUse" width="5" height="5">
                  <path
                    d="M0 5 5 0"
                    stroke="var(--color-accent)"
                    strokeOpacity=".28"
                    strokeWidth="1"
                  />
                </pattern>
              </defs>
              {[10, 59, 108].map((pos) => (
                <path
                  key={pos}
                  d={'M6 ' + pos + ' H294'}
                  stroke="var(--color-line)"
                  strokeDasharray="3 4"
                />
              ))}
              <path d={'M6 ' + y(0) + ' H294'} stroke="var(--color-ink-mute)" opacity=".5" />
              {compare && (
                <path
                  d={line(previous)}
                  stroke="var(--color-ink-mute)"
                  strokeWidth="1.6"
                  strokeDasharray="4 4"
                  fill="none"
                />
              )}
              <path d={line(current) + ' L294 ' + y(0) + ' H6 Z'} fill={'url(#' + id + ')'} />
              <path
                d={line(current)}
                fill="none"
                stroke="var(--color-accent)"
                strokeWidth="2.2"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {count <= 7 &&
                current.map((day, i) => (
                  <circle
                    key={day.date}
                    cx={x(i)}
                    cy={y(day.total)}
                    r="2.6"
                    fill="var(--color-base)"
                    stroke="var(--color-accent)"
                    strokeWidth="1.6"
                  />
                ))}
              {active && (
                <path
                  d={'M' + dotX + ' 5 V112'}
                  stroke="var(--color-ink-soft)"
                  strokeDasharray="2 3"
                />
              )}
              <circle
                cx={dotX}
                cy={y(focus.total)}
                r="5"
                stroke="var(--color-base)"
                strokeWidth="2"
                fill="var(--color-accent)"
              />
            </svg>
            <input
              className="chart-slider"
              aria-label="Inspect spending by day"
              type="range"
              min="0"
              max={count - 1}
              value={index < 0 ? count - 1 : index}
              aria-valuetext={
                focus.date +
                ', net ' +
                formatPHP(focus.net) +
                ', running total ' +
                formatPHP(focus.total)
              }
              onChange={(e) => setPicked(current[Number(e.target.value)].date)}
              onClick={(e) => setPicked(current[Number(e.currentTarget.value)].date)}
            />
          </div>
          <div aria-hidden className="flex justify-between text-xs text-ink-mute">
            <span>{dateLabel(current[0].date)}</span>
            {active && <span>Running total · {formatPHP(focus.total)}</span>}
            {count > 1 && <span>{dateLabel(end)}</span>}
          </div>
        </>
      )}
    </section>
  )
}
