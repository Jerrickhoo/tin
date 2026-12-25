import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Chevron } from '../../components/Chevron'
import { spendBreakdown, type MonthSummary, type SpendSlice } from '../../lib/analytics'
import { monthGrid } from '../../lib/calendar'
import { monthLabel, shiftDayKey } from '../../lib/dates'
import { formatPHP } from '../../lib/money'
import { useWeekStart } from '../../lib/reporting-clock'
import type { comparableReview } from '../../lib/review'
import { spendLevel, usualSpend, type SpendingDay } from '../../lib/spending-series'
import type { ReviewSnapshot } from '../../db/review'

const monthName = new Intl.DateTimeFormat('en-PH', { month: 'short', timeZone: 'Asia/Manila' })
const dayName = new Intl.DateTimeFormat('en-PH', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  timeZone: 'Asia/Manila',
})
const noon = (day: string) => new Date(day + 'T12:00:00+08:00')

/** Six months of net spending. Tapping a bar shows that month on the whole page. */
export function MonthBars({
  points,
  month,
  current,
  onSelect,
}: {
  points: ReturnType<typeof comparableReview>
  month: string
  current: string
  onSelect: (month: string) => void
}) {
  const nets = points.map(({ summary, full }) => ({
    same: summary.netSpendingCentavos,
    full: full.netSpendingCentavos,
  }))
  const amounts = nets.flatMap((net) => [net.same, net.full])
  const low = Math.min(0, ...amounts)
  const span = Math.max(0, ...amounts) - low || 1
  // Bars grow away from zero, so a month with more refunds than spending dips below it.
  const place = (net: number) => ({
    height: (100 * Math.abs(net)) / span + '%',
    bottom: (100 * (Math.min(0, net) - low)) / span + '%',
    // The rounded end always points away from zero.
    rotate: net < 0 ? '180deg' : undefined,
  })
  const running = points.find((point) => point.month === current)
  const comparing = month === current && nets.some((net) => net.same !== net.full)

  return (
    <div>
      <div className="month-bars" role="group" aria-label="Net spending by month">
        {points.map(({ month: key, through }, i) => {
          const { same, full } = nets[i]
          return (
            <button
              key={key}
              type="button"
              aria-pressed={key === month}
              aria-label={
                monthLabel(key) +
                (key === current ? ' so far' : '') +
                ', net ' +
                formatPHP(full) +
                (comparing && key !== current ? ', ' + formatPHP(same) + ' by day ' + through : '')
              }
              onClick={() => onSelect(key)}
            >
              <span aria-hidden className="month-plot">
                <span className="month-bar" data-rest={same !== full} style={place(full)} />
                <span className="month-bar" style={place(same)} />
                <span className="month-zero" style={{ bottom: (-100 * low) / span + '%' }} />
              </span>
              <span aria-hidden>{monthName.format(noon(key + '-15'))}</span>
            </button>
          )
        })}
      </div>
      {running && (
        <p className="mt-2 flex min-h-5 flex-wrap items-center gap-x-4 text-xs text-ink-mute">
          {comparing ? (
            <>
              <Key className="bg-ink-mute">
                {running.through === 1 ? 'Day' : 'Days'}{' '}
                <span className="tabular-nums">
                  {running.through === 1 ? '1' : '1–' + running.through}
                </span>
              </Key>
              <Key className="bg-(--chart-rest)">Rest of month</Key>
            </>
          ) : (
            month !== current && (
              <span>
                {monthName.format(noon(current + '-15'))} is only{' '}
                <span className="tabular-nums">{running.through}</span>{' '}
                {running.through === 1 ? 'day' : 'days'} in
              </span>
            )
          )}
        </p>
      )}
    </div>
  )
}

function Key({ className, children }: { className: string; children: ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className={`size-2.5 rounded-xs ${className}`} />
      <span>{children}</span>
    </span>
  )
}

/** Where the money went, biggest first. Every bar is a share of the whole month. */
export function CategoryBars({
  summary,
  categories,
  from,
  to,
}: {
  summary: MonthSummary
  categories: ReviewSnapshot['categories']
  from: string
  to: string
}) {
  const [all, setAll] = useState(false)
  // Folding a single category away would save no space, so five fit before the fold.
  const folds = summary.perCategory.size > 5
  const { slices } = spendBreakdown(summary, folds && !all ? 4 : Infinity)
  const other = slices.find((slice) => slice.rolledUp)
  const unsorted = slices.find((slice) => !slice.categoryId && !slice.rolledUp)
  const icons = categories.some((c) => c.emoji && summary.perCategory.has(c.id))

  return (
    <ul>
      {slices.map((slice) => {
        if (!slice.categoryId) return null
        const category = categories.find((c) => c.id === slice.categoryId)
        return (
          <li key={slice.key}>
            <Link
              className="category-row"
              to="/history"
              state={{ from, to, categoryIds: [slice.categoryId] }}
            >
              <CategoryRow slice={slice} icon={icons && (category?.emoji ?? '')}>
                {category?.name ?? 'Unknown category'}
                {category?.archived_at && ' (archived)'}
              </CategoryRow>
            </Link>
          </li>
        )
      })}
      {folds && (
        <li key="more">
          <button
            type="button"
            className="category-row"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {other ? (
              <CategoryRow slice={other} icon={icons && ''}>
                {other.rolledUp} more
                <Chevron to="down" className="-my-1 ml-1 inline size-5 text-ink-mute" />
              </CategoryRow>
            ) : (
              <span className="text-accent">
                Show fewer
                <Chevron to="up" className="-my-1 ml-1 inline size-5" />
              </span>
            )}
          </button>
        </li>
      )}
      {unsorted && (
        <li key={unsorted.key}>
          <Link
            className="category-row"
            to="/history"
            state={{ from, to }}
            aria-label={`Uncategorized, ${unsorted.percent}%, ${formatPHP(unsorted.centavos)}, view all entries`}
          >
            <CategoryRow slice={unsorted} icon={icons && ''}>
              Uncategorized
            </CategoryRow>
          </Link>
        </li>
      )}
    </ul>
  )
}

function CategoryRow({
  slice,
  icon,
  children,
}: {
  slice: SpendSlice
  /** False leaves no gap for one. */
  icon: string | false
  children: ReactNode
}) {
  return (
    <>
      <span className="flex min-w-0 gap-2">
        {icon !== false && (
          <span aria-hidden className="w-5 shrink-0 text-center">
            {icon || '\u00a0'}
          </span>
        )}
        <span className="min-w-0 break-words">{children}</span>
      </span>
      <span className="text-xs text-ink-mute tabular-nums">{slice.percent || '<1'}%</span>
      <span className="tabular-nums">{formatPHP(slice.centavos)}</span>
      <span aria-hidden className="chart-track">
        <span className="category-fill" style={{ width: slice.shareBp / 100 + '%' }} />
      </span>
    </>
  )
}

const WEEK = ['S', 'M', 'T', 'W', 'T', 'F', 'S']

/** The month as a calendar. Bright tiles are days that cost more than usual. */
export function SpendingCalendar({
  month,
  days,
  picked,
  onPick,
}: {
  month: string
  days: SpendingDay[]
  picked: string | null
  onPick: (date: string | null) => void
}) {
  const weekStart = useWeekStart()
  const [focused, setFocused] = useState<string | null>(null)
  const usual = usualSpend(days)
  const chosen = days.find((day) => day.date === picked)
  const biggest = days.reduce((top, day) => (day.net > top.net ? day : top))
  const mostBack = days.reduce((low, day) => (day.net < low.net ? day : low))
  const shown = chosen ?? (biggest.net > 0 ? biggest : mostBack)
  const byDate = new Map(days.map((day) => [day.date, day]))
  const tabStop = byDate.has(focused ?? '') ? focused : shown.date

  function move(e: KeyboardEvent, date: string) {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key]
    if (!step) return
    e.preventDefault()
    document.getElementById('spent-' + shiftDayKey(date, step))?.focus()
  }

  return (
    <div>
      <Link
        to="/history"
        state={{ from: shown.date, to: shown.date }}
        className="flex min-h-11 items-center gap-3 text-ink"
      >
        <span className="mr-auto min-w-0" aria-live="polite">
          {!chosen && shown.net > 0 && (
            <>
              <span className="text-ink-mute">Biggest day</span>{' '}
            </>
          )}
          <span className="whitespace-nowrap">{dayName.format(noon(shown.date))}</span>
        </span>
        <span className="shrink-0 font-semibold tabular-nums">{formatPHP(shown.net)}</span>
        <Chevron className="-ml-2 size-5 text-accent" />
      </Link>
      <div className="day-grid" role="group" aria-label="Net spending by day">
        {WEEK.map((_, i) => (
          <span key={i} aria-hidden className="pb-1 text-center text-xs text-ink-mute">
            {WEEK[(i + (weekStart === 'monday' ? 1 : 0)) % 7]}
          </span>
        ))}
        {monthGrid(month, weekStart).map((date, i) => {
          if (!date) return <span key={'blank-' + i} />
          const day = byDate.get(date)
          const number = Number(date.slice(8))
          if (!day)
            return (
              <span key={date} className="day-tile tabular-nums">
                {number}
              </span>
            )
          return (
            <button
              key={date}
              id={'spent-' + date}
              type="button"
              className="day-tile tabular-nums"
              data-level={day.net < 0 ? 'back' : spendLevel(day.net, usual)}
              aria-pressed={day === chosen}
              aria-label={dayName.format(noon(date)) + ', net ' + formatPHP(day.net)}
              tabIndex={date === tabStop ? 0 : -1}
              onFocus={() => setFocused(date)}
              onKeyDown={(e) => move(e, date)}
              onClick={() => onPick(day === chosen ? null : date)}
            >
              {number}
            </button>
          )
        })}
      </div>
      <div aria-hidden className="mt-3 flex items-center gap-1.5 text-xs text-ink-mute">
        Less
        {[1, 2, 3, 4].map((level) => (
          <span key={level} className="day-key" data-level={level} />
        ))}
        More
        {days.some((day) => day.net < 0) && (
          <span className="ml-auto flex items-center gap-1.5">
            <span className="day-key" data-level="back" />
            Money back
          </span>
        )}
      </div>
    </div>
  )
}

/** Money in against money out, on one scale. */
export function IncomeBars({ income, spending }: { income: number; spending: number }) {
  const widest = Math.max(income, spending, 1)
  const left = income - spending
  return (
    <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 text-sm">
      {(
        [
          ['Income', income, 'bg-pos'],
          ['Net spending', spending, 'bg-accent'],
        ] as const
      ).map(([label, amount, color]) => (
        <div key={label} className="contents">
          <dt>{label}</dt>
          <dd className="text-right tabular-nums">{formatPHP(amount)}</dd>
          <div aria-hidden className="col-span-2 mb-3 h-2">
            <div
              className={`chart-fill h-full ${color}`}
              style={{ width: (100 * Math.max(0, amount)) / widest + '%' }}
            />
          </div>
        </div>
      ))}
      <dt className="text-ink-soft">{left < 0 ? 'Spent beyond income' : 'Left over'}</dt>
      <dd className="text-right font-semibold tabular-nums">{formatPHP(Math.abs(left))}</dd>
    </dl>
  )
}
