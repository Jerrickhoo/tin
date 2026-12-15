import { Link } from 'react-router'
import type { Availability } from '../../lib/budget'
import { formatPHP } from '../../lib/money'

export function AllowanceAmount({
  availability,
  days,
  rate,
  envelopeId,
}: {
  availability: Availability
  days: number
  rate: number
  envelopeId?: string
}) {
  const { balance, held, reserved, available } = availability
  const money = formatPHP(rate)
  return (
    <details className="daily-amount">
      <summary>
        <span className="text-sm text-ink-soft">Daily allowance</span>
        {envelopeId ? (
          <span className="allowance-number block tabular-nums" data-long={money.length >= 9}>
            {money.slice(0, -3)}
            <span>{money.slice(-3)}</span>
          </span>
        ) : (
          <span className="block text-4xl font-semibold tracking-tight tabular-nums">{money}</span>
        )}
      </summary>
      <div className="space-y-1 border-l-2 border-accent pl-3 text-sm text-ink-soft tabular-nums">
        {!!(held || reserved) && <p>Balance {formatPHP(balance)}</p>}
        {!!held && <p>− {formatPHP(held)} for future months</p>}
        {!!reserved && <p>− {formatPHP(reserved)} for goals and bills</p>}
        <p>
          {formatPHP(available)} available ÷ {days} spending {days === 1 ? 'day' : 'days'}
        </p>
        <p className="font-semibold text-ink">{formatPHP(rate)} per day</p>
        {available % days !== 0 && <p className="text-xs">Rounded down to the centavo.</p>}
        {envelopeId ? (
          <Link
            className="inline-flex min-h-11 items-center text-accent"
            to={'/budget?envelope=' + envelopeId}
          >
            Edit spending days
          </Link>
        ) : (
          <a className="inline-flex min-h-11 items-center text-accent" href="#spending-days">
            Edit spending days
          </a>
        )}
      </div>
    </details>
  )
}
