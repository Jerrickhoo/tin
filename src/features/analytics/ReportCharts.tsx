import { Link } from 'react-router'
import type { SpendBreakdown } from '../../lib/analytics'
import { monthLabel } from '../../lib/dates'
import { formatPHP } from '../../lib/money'
import type { comparableReview } from '../../lib/review'

const sliceColors = [
  'var(--color-accent)',
  '#91b6a4',
  '#eb9172',
  '#ada2bc',
  '#e5d9bb',
  '#88b7ce',
  'var(--color-ink-mute)',
]

export function CategoryDot({ index }: { index: number }) {
  return (
    <span
      aria-hidden
      className="mr-2 inline-block size-2.5 rounded-full"
      style={{ background: sliceColors[index] }}
    />
  )
}

export function CategoryBar({ index, shareBp }: { index: number; shareBp: number }) {
  return (
    <span aria-hidden className="h-1.5 basis-full overflow-hidden rounded-full bg-line">
      <span
        className="category-fill block h-full rounded-full"
        style={{ width: shareBp / 100 + '%', background: sliceColors[index] }}
      />
    </span>
  )
}

export function CategoryRing({ data }: { data: SpendBreakdown }) {
  return (
    <div className="category-ring">
      <svg viewBox="0 0 160 160" aria-hidden>
        {data.slices.map((slice, i) => {
          const start = data.slices.slice(0, i).reduce((sum, s) => sum + s.shareBp, 0) / 100
          return (
            <circle
              key={slice.key}
              pathLength={100}
              r="70"
              cx="80"
              cy="80"
              fill="none"
              strokeWidth="16"
              stroke={sliceColors[i]}
              strokeDasharray={slice.shareBp / 100 + ' 100'}
              strokeDashoffset={-start}
              transform="rotate(-90 80 80)"
            />
          )
        })}
      </svg>
      <div className="text-center">
        <p className="text-xs text-ink-mute">Before returns</p>
        <strong className="tabular-nums">{formatPHP(data.totalCentavos)}</strong>
      </div>
    </div>
  )
}

export function MonthBars({
  trend,
  partial,
}: {
  trend: ReturnType<typeof comparableReview>
  partial: boolean
}) {
  const values = trend.map((point) => point.summary.netSpendingCentavos)
  const high = Math.max(0, ...values)
  const low = Math.min(0, ...values)
  const span = high - low
  if (!span) return null
  const zero = (-low / span) * 100
  return (
    <div>
      <p className="mb-3 text-sm text-ink-soft">
        {partial ? 'Net through day ' + trend.at(-1)?.through : 'Monthly net'}
      </p>
      <div className="month-bars">
        {trend.map((point, i) => {
          const net = values[i]
          const to = point.month + '-' + String(point.through).padStart(2, '0')
          return (
            <Link
              key={point.month}
              aria-label={monthLabel(point.month) + ', net ' + formatPHP(net) + ', view entries'}
              to="/history"
              state={{ from: point.month + '-01', to }}
            >
              <span className="month-column">
                <span className="month-zero" style={{ bottom: zero + '%' }} />
                <span
                  className="month-value"
                  style={{
                    height: (Math.abs(net) * 100) / span + '%',
                    bottom: (net < 0 ? zero + (net * 100) / span : zero) + '%',
                    background:
                      net < 0
                        ? 'var(--color-pos)'
                        : i === values.length - 1
                          ? 'var(--color-accent)'
                          : 'var(--color-ink-mute)',
                  }}
                />
              </span>
              {monthLabel(point.month).slice(0, 3)}
            </Link>
          )
        })}
      </div>
    </div>
  )
}
