import { useState } from 'react'
import { Link } from 'react-router'
import { dueLabel, type DueItem, type ScheduleDefinition } from '../../lib/schedules'
import { manilaDayKey, manilaMonthKey, shiftDayKey } from '../../lib/dates'
import { formatPHP } from '../../lib/money'
import { getMoneyTypeLabel } from '../../lib/money-type'
import {
  changeLabel,
  combinedFunding,
  shortDate,
  isOutstanding,
  planPrice,
  planTimeline,
  stateLabel,
  subscriptionsPaidOut,
  subscriptionSummary,
} from '../../lib/subscriptions'
import {
  defaultSubscriptionPreference,
  subscriptionIcons,
  subscriptionColors,
  reminderTiming,
  type SubscriptionPreference,
} from '../../lib/reminders'
import type { LedgerAudit } from '../../lib/financial'
import type { EntryRow } from '../../lib/groups'
import { scheduleFunds } from '../../lib/schedule-operations'

const tones = {
  Lilac: 'bg-[#d9c6ff] text-[#422862]',
  Mint: 'bg-[#b6edda] text-[#114936]',
  Rose: 'bg-[#ffc5cf] text-[#72243c]',
  Gold: 'bg-[#ffe2a7] text-[#653b12]',
}
const paths = {
  Music: 'M9 17V5l11-2v12M9 8l11-2M9 17a3 3 0 1 1-3-3h3M20 15a3 3 0 1 1-3-3h3',
  Video: 'M3 4h18v16H3z M10 9l5 3-5 3z',
  Cloud: 'M7 18a5 5 0 1 1 0-10 6 6 0 0 1 11 2 4 4 0 1 1 0 8z',
  Games: 'M6 7h12q2 0 3 9t-6-1H9q-7 10-6 1T6 7z M6 11h4m-2-2v4m7-1h.2M18 10h.2',
  Work: 'M3 7h18v13H3z M9 7V4h6v3M3 12h18m-9 0v2',
  Other: 'M12 2l3 7 7 1-5 5 1 7-6-4-6 4 1-7-5-5 7-1z',
}
export function ServiceIcon({ pref, name }: { pref: SubscriptionPreference; name: string }) {
  return (
    <span
      aria-hidden
      className={`grid size-11 shrink-0 place-items-center rounded-xl text-xl font-semibold ${tones[pref.color]}`}
    >
      {pref.icon === 'Initial' ? (
        Array.from(name.trim())[0]?.toUpperCase() || 'A'
      ) : (
        <svg
          viewBox="0 0 24 24"
          width="25"
          height="25"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d={paths[pref.icon]} />
        </svg>
      )}
    </span>
  )
}
const field = 'mt-1 min-h-11 w-full rounded-xl border border-line bg-base px-2 text-sm'
export function PlanPreferences({
  pref,
  name,
  change,
}: {
  pref: SubscriptionPreference
  name: string
  change: (p: SubscriptionPreference) => void
}) {
  return (
    <fieldset className="space-y-3 text-sm">
      <legend className="text-xs text-ink-soft">On this device</legend>
      <div className="flex items-end gap-2">
        <ServiceIcon name={name} pref={pref} />
        <label className="min-w-0 flex-1">
          Icon
          <select
            className={field}
            value={pref.icon}
            onChange={(e) =>
              change({ ...pref, icon: e.target.value as SubscriptionPreference['icon'] })
            }
          >
            {subscriptionIcons.map((i) => (
              <option key={i}>{i}</option>
            ))}
          </select>
        </label>
        <label className="min-w-0 flex-1">
          Color
          <select
            className={field}
            value={pref.color}
            onChange={(e) =>
              change({ ...pref, color: e.target.value as SubscriptionPreference['color'] })
            }
          >
            {subscriptionColors.map((i) => (
              <option key={i}>{i}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="block">
        In-app reminder
        <select
          className={field}
          value={pref.timing}
          onChange={(e) =>
            change({ ...pref, timing: e.target.value as SubscriptionPreference['timing'] })
          }
        >
          {reminderTiming.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </label>
    </fieldset>
  )
}
type Props = {
  plans: ScheduleDefinition[]
  items: DueItem[]
  now: Date
  rows: EntryRow[]
  audit: LedgerAudit[]
  preferences: Record<string, SubscriptionPreference>
  stale: boolean
  onOpen: (id: string) => void
  onAdd: () => void
}
const filters = ['All', 'Due soon', 'Paid', 'Stopped', 'Canceled'] as const
export function Subscriptions({
  plans,
  items,
  now,
  rows,
  audit,
  preferences,
  stale,
  onOpen,
  onAdd,
}: Props) {
  const [filter, setFilter] = useState<(typeof filters)[number]>('All')
  const timelines = plans
    .filter((d) => d.kind === 'subscription')
    .map((d) => planTimeline(d, audit, now))
  const stats = subscriptionSummary(
    timelines.map((t) => t.plan),
    items,
    now,
  )
  const paidOut = subscriptionsPaidOut(rows, audit, now)
  const snapshot = scheduleFunds(rows, audit, now)
  const funds = combinedFunding(stats.month, rows, audit, now, snapshot)
  const today = manilaDayKey(now)
  const services = timelines
    .map(({ plan: d, next: change }) => {
      const bills = items.filter((i) => i.definition.schedule_id === d.schedule_id)
      const next = bills.find(isOutstanding)
      const paid = bills.some(
        (i) => i.status === 'paid' && i.occurrence.due_on.startsWith(manilaMonthKey(now)),
      )
      const soon = !!next && next.occurrence.due_on <= shiftDayKey(today, 7)
      const group = soon
        ? 'Due soon'
        : d.state === 'paused'
          ? 'Stopped'
          : d.state === 'canceled'
            ? 'Canceled'
            : paid
              ? 'Paid this month'
              : 'Coming up'
      return { d, change, next, paid, soon, group }
    })
    .sort((a, b) =>
      (a.next?.occurrence.due_on ?? 'z').localeCompare(b.next?.occurrence.due_on ?? 'z'),
    )
  const visible = services.filter(
    ({ d, soon, paid }) =>
      filter === 'All' ||
      (filter === 'Due soon'
        ? soon
        : filter === 'Paid'
          ? paid
          : stateLabel(d.state) === filter.toLowerCase()),
  )
  // Canceled is only for plans ended before Tin kept their unpaid bills.
  const offered = filters.filter(
    (f) => f !== 'Canceled' || services.some(({ d }) => d.state === 'canceled'),
  )
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <Link className="py-3 text-sm text-accent" to="/recurring">
          ‹ Upcoming
        </Link>
        <button
          onClick={onAdd}
          className="min-h-11 rounded-xl bg-accent px-4 text-sm font-semibold text-on-accent"
        >
          + Add subscription
        </button>
      </div>
      <section aria-label="Subscription overview" className="card space-y-4 p-4">
        <div>
          <div className="text-sm text-ink-soft">Monthly average</div>
          <strong className="block text-3xl tabular-nums text-accent [overflow-wrap:anywhere]">
            {formatPHP(stats.monthly)}
          </strong>
          <p className="text-sm">
            {formatPHP(stats.yearly)} estimated per year at current prices, fees included
          </p>
        </div>
        <p className="flex flex-wrap justify-between gap-2 text-sm text-ink-soft">
          <span>{stats.active} active</span>
          {stats.paused > 0 && <span>{stats.paused} stopped</span>}
          {stats.dueSoon > 0 && <span>{stats.dueSoon} due soon</span>}
        </p>
        <div className="space-y-2 border-t border-line pt-3 text-sm">
          <div className="flex flex-wrap justify-between gap-1">
            <strong>Bills due this month</strong>
            <span>
              {stats.count > 0 ? `${stats.completed} of ${stats.count} paid` : 'Nothing due'}
            </span>
          </div>
          {stats.count > 0 && (
            <>
              <div className="h-2 overflow-hidden rounded-full bg-line">
                <div
                  className="h-full rounded-full bg-pos"
                  style={{
                    width:
                      (stats.paid + stats.remaining
                        ? (100 * stats.paid) / (stats.paid + stats.remaining)
                        : 0) + '%',
                  }}
                />
              </div>
              <div className="flex flex-wrap justify-between gap-1 text-xs text-ink-soft">
                <span>{formatPHP(stats.paid)} paid</span>
                <span>{formatPHP(stats.remaining)} remaining</span>
              </div>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-1 text-sm">
          <span>
            <strong className="block">Paid out this month</strong>
            <span className="text-xs text-ink-soft">By payment date, for bills due any month</span>
          </span>
          <span className="tabular-nums">{formatPHP(paidOut)}</span>
        </div>
      </section>
      {stale && !stats.month.length && services.length > 0 && (
        <p className="text-sm text-ink-soft">Sync to check shared funds.</p>
      )}
      {stats.month.length > 0 && (
        <section className="space-y-1 border-l-2 border-accent pl-3 text-sm">
          <strong>{formatPHP(funds.needed)} due within 30 days</strong>
          <p className="text-ink-soft">
            {formatPHP(funds.reserved)} reserved · {formatPHP(funds.backed)} backed ·{' '}
            {formatPHP(funds.needed - funds.backed)} uncovered
            {stats.month.some((i) => i.occurrence.due_on < today)
              ? ' · Includes overdue bills'
              : ''}
          </p>
          {stale ? (
            <p>Sync to check shared funds.</p>
          ) : snapshot.untagged ? (
            <p>Check untagged account balances first.</p>
          ) : funds.accountShortfall || funds.budgetShortfall ? (
            <div className="text-neg">
              {funds.accountShortfall > 0 && (
                <p>Accounts short by {formatPHP(funds.accountShortfall)}</p>
              )}
              {funds.budgetShortfall > 0 && (
                <p>Budgets short by {formatPHP(funds.budgetShortfall)}</p>
              )}
            </div>
          ) : (
            <p className="text-pos">Accounts and budgets cover all renewals.</p>
          )}
        </section>
      )}
      {services.length > 0 && (
        <div className="flex flex-wrap gap-1" aria-label="Filter subscriptions" role="group">
          {offered.map((f) => (
            <button
              className="min-h-11 flex-auto rounded-xl px-2 text-sm text-ink-soft aria-pressed:bg-raised aria-pressed:text-accent aria-pressed:font-semibold"
              key={f}
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
            >
              {f}
            </button>
          ))}
        </div>
      )}
      {!visible.length && (
        <p className="text-center text-sm text-ink-soft">
          {services.length
            ? 'No subscriptions match this filter.'
            : 'Add your first subscription to track renewals and set money aside.'}
        </p>
      )}
      {['Due soon', 'Coming up', 'Paid this month', 'Stopped', 'Canceled'].map((group) => {
        const groupItems = visible.filter((s) => s.group === group)
        if (!groupItems.length) return null
        return (
          <section className="space-y-2" key={group}>
            <h2 className="text-sm font-semibold">
              {group}
              {group === 'Due soon' && (
                <span className="font-normal text-ink-soft"> · Overdue and next 7 days</span>
              )}
            </h2>
            {groupItems.map(({ d, change, next, paid }) => {
              const pref = preferences[d.schedule_id] ?? defaultSubscriptionPreference
              const a = next && !stale ? snapshot.check(next) : null
              const gap = a ? Math.max(a.accountShortfall, a.budgetShortfall) : 0
              const reserved = next && snapshot.backed(next) === next.remaining
              return (
                <button
                  className="card card-interactive flex w-full items-center gap-3 p-3 text-left"
                  onClick={() => onOpen(d.schedule_id)}
                  key={d.schedule_id}
                >
                  <ServiceIcon pref={pref} name={d.name} />
                  <span className="min-w-0 flex-1 space-y-1 text-sm text-ink-soft">
                    <span className="flex flex-wrap justify-between gap-x-2 text-[1.05rem] font-semibold text-ink">
                      <span className="[overflow-wrap:anywhere]">{d.name}</span>
                      <span>
                        {formatPHP(
                          next
                            ? next.occurrence.amount_centavos + next.occurrence.fee_centavos
                            : planPrice(d),
                        )}
                      </span>
                    </span>
                    <span className="block">
                      {getMoneyTypeLabel(next?.definition.money_type ?? d.money_type)} ·{' '}
                      {d.cycle ?? 'monthly'}
                      {d.state !== 'active' ? ' · ' + stateLabel(d.state) : ''}
                    </span>
                    {change && <span className="block text-ink">{changeLabel(d, change)}</span>}
                    {next && (
                      <span className={next.occurrence.due_on < today ? 'block text-neg' : 'block'}>
                        {shortDate(next.occurrence.due_on)} ·{' '}
                        {dueLabel(next.occurrence.due_on, now)}
                      </span>
                    )}
                    <span className="flex flex-wrap gap-x-2 text-xs font-semibold empty:hidden">
                      {next?.status === 'partial' && <span>{formatPHP(next.remaining)} left</span>}
                      {paid && <span className="text-pos">✓ Paid this month</span>}
                      {reserved && (
                        <span className="text-accent">Reserved{stale ? ' · last known' : ''}</span>
                      )}
                      {next &&
                        !stale &&
                        (gap > 0 ? (
                          <span className="text-neg">{formatPHP(gap)} short</span>
                        ) : (
                          !reserved && a?.affordable && <span className="text-pos">Affordable</span>
                        ))}
                    </span>
                  </span>
                  <span aria-hidden className="text-lg text-ink-mute">
                    ›
                  </span>
                </button>
              )
            })}
          </section>
        )
      })}
      <Link to="/settings#reminder-preferences" className="py-2 text-sm text-accent">
        Reminder preferences ›
      </Link>
    </>
  )
}
