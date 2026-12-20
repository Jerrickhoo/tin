import { useEffect, useState, type FormEvent } from 'react'
import { Link, useLocation } from 'react-router'
import { localDb } from '../../db/dexie'
import { Subscriptions, PlanPreferences, ServiceIcon } from './Subscriptions'
import {
  defaultSubscriptionPreference,
  readReminderPreferences,
  writeReminderPreferences,
  type SubscriptionPreference,
} from '../../lib/reminders'
import {
  changeLabel,
  costLabel,
  isOutstanding,
  planPrice,
  planTimeline,
  shortDate,
  stateLabel,
} from '../../lib/subscriptions'
import { useLedger, useToast } from '../../app-context'
import { BottomSheet } from '../../components/BottomSheet'
import { MoneyTypePicker } from '../../components/MoneyTypePicker'
import { readBudgetSnapshot } from '../../db/budget'
import { fetchCategories, type Category } from '../../db/entries'
import { commitFinancial, changeFinancialStatus } from '../../db/financial'
import {
  prepareReservation,
  prepareResolution,
  prepareSchedulePayment,
  saveScheduleEvents,
  scheduleBase,
  prepareScheduleTerms,
} from '../../db/schedules'
import { prepareLegacyConversion } from '../../db/recurring'
import { getSyncSnapshot, subscribeSync } from '../../db/sync'
import {
  manilaDayKey,
  manilaMonthKey,
  monthLabel,
  nextMonthKey,
  shiftDayKey,
  fromManilaInput,
} from '../../lib/dates'
import { errorMessage } from '../../lib/errors'
import { sumCentavos, intentOf } from '../../lib/financial'
import type { FinancialOperation } from '../../lib/financial-operation'
import { formatPHP, parseAmountToCentavos } from '../../lib/money'
import { getMoneyTypeLabel, type MoneyType } from '../../lib/money-type'
import { useReportingClock } from '../../lib/reporting-clock'
import {
  auditWithSchedules,
  projectAllocationOccurrences,
  scheduleFunds,
} from '../../lib/schedule-operations'
import {
  projectSchedules,
  occurrenceFor,
  billingCycles,
  type BillingCycle,
  scheduleHeads,
  scheduleEvents,
  parseScheduleEvent,
  dueLabel,
  type DueItem,
  type ScheduleDefinition,
  type ScheduleEvent,
} from '../../lib/schedules'
import { LegacyRecurring } from './Recurring'
import { ReminderQueue } from './Reminders'
import { validMonth } from '../../lib/budget'

const field =
  'mt-1 min-h-11 w-full min-w-0 rounded-xl border border-line bg-base px-3 py-2 text-ink'
const button =
  'min-h-11 rounded-xl border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50'
type Snapshot = Awaited<ReturnType<typeof readBudgetSnapshot>> & {
  owner: string
  categories: Category[]
  asOf: Date
}
type Review = {
  title: string
  description: string
  events?: ScheduleEvent[]
  operation?: FinancialOperation
  voidGroup?: string
  pref?: SubscriptionPreference
  /** bills that stay due after renewals stop, unless the person says otherwise */
  unpaid?: DueItem[]
}

export function Upcoming() {
  const { hash, search, key } = useLocation()
  const dashboard = new URLSearchParams(search).get('view') === 'subscriptions'
  const [selected, setSelected] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const linked = hash.startsWith('#due:') && dismissed !== key ? hash.slice(1) : null
  const shown = selected ?? linked?.split(':')[1]
  function closeService() {
    setSelected(null)
    setDismissed(key)
  }
  const { version, bump } = useLedger(),
    toast = useToast(),
    clock = useReportingClock()
  const [data, setData] = useState<Snapshot | null>(null),
    [error, setError] = useState<string | null>(null),
    [editing, setEditing] = useState<ScheduleDefinition | 'subscription' | 'installment' | null>(
      null,
    )
  const [payment, setPayment] = useState<DueItem[] | null>(null),
    [review, setReview] = useState<Review | null>(null),
    [notOwed, setNotOwed] = useState<string[]>([]),
    [busy, setBusy] = useState(false),
    [legacy, setLegacy] = useState(false),
    [adding, setAdding] = useState(false),
    [sync, setSync] = useState(getSyncSnapshot)
  const [expiredAt, setExpiredAt] = useState(0)
  useEffect(() => {
    if (!sync.lastSyncedAt) return
    const cutoff = sync.lastSyncedAt + 120001
    const timer = setTimeout(() => setExpiredAt(cutoff), Math.max(0, cutoff - Date.now()))
    return () => clearTimeout(timer)
  }, [sync.lastSyncedAt])
  useEffect(() => subscribeSync(() => setSync(getSyncSnapshot())), [])
  useEffect(() => {
    if (!data || !hash.startsWith('#due:') || dismissed === key) return
    const target = document.getElementById(hash.slice(1))
    if (target instanceof HTMLDetailsElement) target.open = true
    target?.scrollIntoView?.({ block: 'start' })
  }, [hash, data, dismissed, key])
  useEffect(() => {
    let active = true
    void Promise.all([
      readBudgetSnapshot(),
      fetchCategories(),
      localDb().then((db) => db.meta.get('owner')),
    ])
      .then(([snapshot, categories, owner]) => {
        if (active) {
          setData({ ...snapshot, owner: owner!.value, categories, asOf: new Date() })
          setError(null)
        }
      })
      .catch((e) => {
        if (active) setError(errorMessage(e, 'open Upcoming'))
      })
    return () => {
      active = false
    }
  }, [version, clock])
  async function safely(fn: () => Promise<void>) {
    try {
      await fn()
    } catch (e) {
      toast.show(errorMessage(e, 'review scheduled activity'), 'error')
    }
  }
  async function save() {
    if (!review || busy || !data) return
    setBusy(true)
    try {
      if (review.operation) await commitFinancial(review.operation)
      else if (review.voidGroup)
        await changeFinancialStatus(review.voidGroup, 'void', 'Voided from Upcoming')
      else {
        const released = (review.unpaid ?? []).filter((i) => notOwed.includes(i.occurrence.key))
        const cleared = await Promise.all(released.map((i) => prepareResolution(i, 'skipped')))
        await saveScheduleEvents([...cleared.flat(), ...review.events!])
      }
      const plan = review.events?.[0]
      let saved = true
      if (plan?.type === 'schedule' && review.pref) {
        const prefs = readReminderPreferences(data.owner)
        prefs.subscriptions[plan.schedule_id] = review.pref
        saved = writeReminderPreferences(data.owner, prefs)
      }
      if (shown) closeService()
      setReview(null)
      setPayment(null)
      setEditing(null)
      bump()
      if (saved) toast.show('Upcoming activity saved')
      else toast.show('Schedule saved. Device preferences could not be saved.', 'error')
    } catch (e) {
      toast.show(errorMessage(e, 'save scheduled activity'), 'error')
    } finally {
      setBusy(false)
    }
  }
  if (error)
    return (
      <main className="card m-6 space-y-3 p-5" role="alert">
        <p>{error}</p>
        <button className={button} onClick={bump}>
          Try again
        </button>
      </main>
    )
  if (!data)
    return (
      <p className="p-6" role="status">
        Opening Upcoming…
      </p>
    )
  const now = new Date(Math.max(clock.getTime(), data.asOf.getTime(), sync.lastSyncedAt ?? 0))
  const linkedMonth = hash.startsWith('#due:') ? hash.split(':').at(-1)?.slice(0, 7) : null
  const through = [
    nextMonthKey(manilaMonthKey(now)),
    shiftDayKey(manilaDayKey(now), 30).slice(0, 7),
    validMonth(linkedMonth) ? linkedMonth : '',
  ]
    .sort()
    .at(-1)!
  const heads = scheduleHeads(data.audit),
    definitions = [...heads.values()]
      .filter((e): e is ScheduleDefinition => e.type === 'schedule')
      .sort((a, b) => a.name.localeCompare(b.name) || a.schedule_id.localeCompare(b.schedule_id))
  const items = projectSchedules(data.rows, data.audit, now, through, true)
  const funds = scheduleFunds(data.rows, data.audit, now)
  const preferences = readReminderPreferences(data.owner)
  const nextDue = items.find(isOutstanding)
  const allocations = projectAllocationOccurrences(data.rows, data.audit, now)
  const payments = scheduleEvents(data.audit).filter((e) => e.type === 'payment')
  const stale =
    !sync.online ||
    sync.pending > 0 ||
    sync.syncing ||
    !!sync.lastError ||
    !sync.lastSyncedAt ||
    Math.max(expiredAt, now.getTime()) - sync.lastSyncedAt > 120000
  function changeState(d: ScheduleDefinition, state: 'active' | 'paused') {
    const event = {
      ...d,
      ...scheduleBase(d.key, d.id),
      state,
      effective_month: [d.effective_month, nextMonthKey(manilaMonthKey(now))].sort().at(-1)!,
    }
    const month = monthLabel(event.effective_month)
    setNotOwed([])
    if (state === 'active') {
      setReview({
        title: 'Restart renewals?',
        description: `Renewals start again from ${month}. No bills are added for the time it was stopped.`,
        events: [event],
      })
      return
    }
    setReview({
      title: 'Stop renewals?',
      description: `No new bills from ${month}. Cancel with the provider too, or they may keep charging you.`,
      events: [event],
      unpaid: projectSchedules(
        data!.rows,
        auditWithSchedules(data!.audit, [event]),
        now,
        through,
      ).filter((i) => i.definition.schedule_id === d.schedule_id && isOutstanding(i)),
    })
  }
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-5 py-8 md:px-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-[1rem]">{dashboard ? 'Subscriptions' : 'Upcoming'}</h1>
        <Link className="py-3 text-sm text-accent" to="/calendar">
          Calendar
        </Link>
      </div>
      {dashboard ? (
        <Subscriptions
          plans={definitions}
          items={items}
          now={now}
          rows={data.rows}
          audit={data.audit}
          preferences={preferences.subscriptions}
          stale={stale}
          onOpen={setSelected}
          onAdd={() => setEditing('subscription')}
        />
      ) : (
        <>
          <Link
            className="card card-interactive flex items-center justify-between gap-2 p-4"
            to="/recurring?view=subscriptions"
          >
            <span>
              <strong className="block">Subscriptions</strong>
              <span className="text-sm text-ink-soft">
                {
                  definitions.filter(
                    (d) =>
                      d.kind === 'subscription' &&
                      planTimeline(d, data.audit, now).plan.state === 'active',
                  ).length
                }{' '}
                active · Review costs and renewals
              </span>
            </span>
            <span className="text-xl text-accent" aria-hidden>
              ›
            </span>
          </Link>
          {nextDue && (
            <Link
              className="block space-y-2 border-y border-line py-4"
              to={'#' + nextDue.occurrence.key}
            >
              <span className="flex flex-wrap justify-between gap-x-2 text-sm text-ink-soft">
                <span>{dueLabel(nextDue.occurrence.due_on, now)}</span>
                <span>{nextDue.occurrence.due_on}</span>
              </span>
              <strong className="block break-words text-lg">{nextDue.definition.name}</strong>
              <span className="flex flex-wrap items-center justify-between gap-2 text-accent">
                <span className="text-3xl font-semibold tabular-nums">
                  {formatPHP(nextDue.remaining)}
                </span>
                <span className="text-sm">Review ›</span>
              </span>
            </Link>
          )}
          <div className="space-y-2">
            <button
              className="min-h-12 w-full bg-accent text-sm font-semibold text-on-accent"
              aria-expanded={adding}
              onClick={() => setAdding(!adding)}
            >
              Add a bill
            </button>
            {adding && (
              <div className="grid grid-cols-2 gap-2">
                <button
                  className={button}
                  onClick={() => {
                    setAdding(false)
                    setEditing('subscription')
                  }}
                >
                  New subscription
                </button>
                <button
                  className={button}
                  onClick={() => {
                    setAdding(false)
                    setEditing('installment')
                  }}
                >
                  New installment plan
                </button>
              </div>
            )}
          </div>
          {stale && definitions.length > 0 && (
            <p role="status" className="text-sm text-ink-soft">
              {sync.online
                ? 'A fresh sync is needed to check affordability.'
                : 'Offline. Sync to check affordability.'}
            </p>
          )}
        </>
      )}
      {definitions
        .filter((d) => (d.kind === 'subscription' ? d.schedule_id === shown : !dashboard))
        .map((d) => {
          const due = items.filter((i) => i.definition.schedule_id === d.schedule_id),
            open = due.filter(isOutstanding),
            remaining = sumCentavos(
              (d.kind === 'installment' ? due : open).map((i) => i.remaining),
            ),
            paid = due.filter((i) => i.status === 'paid').length,
            partial = due.filter((i) => i.status === 'partial').length
          const service = d.kind === 'subscription'
          const { plan, next: change } = planTimeline(d, data.audit, now)
          const pref = preferences.subscriptions[d.schedule_id] ?? defaultSubscriptionPreference
          const focus = linked ?? open[0]?.occurrence.key
          const content = (
            <section
              className={service ? 'min-w-0 space-y-3' : 'card min-w-0 space-y-3 p-4'}
              key={d.schedule_id}
              aria-label={d.name}
            >
              <div className="flex items-center gap-3">
                {service && <ServiceIcon pref={pref} name={d.name} />}
                <h2 className="min-w-0 flex-1 break-words font-semibold">{d.name}</h2>
                {service && (
                  <button
                    className="size-11 text-xl"
                    aria-label="Close subscription"
                    onClick={closeService}
                  >
                    ×
                  </button>
                )}
              </div>
              {service && (
                <div className="space-y-1 text-sm text-ink-soft">
                  <p className="text-lg font-semibold text-ink">
                    {formatPHP(planPrice(plan))} · {plan.cycle ?? 'monthly'} ·{' '}
                    {stateLabel(plan.state)}
                  </p>
                  {change && <p className="font-semibold text-ink">{changeLabel(plan, change)}</p>}
                  <p>Estimated {costLabel(plan)}</p>
                  <p>
                    {getMoneyTypeLabel(plan.money_type)} ·{' '}
                    {data.categories.find((c) => c.id === plan.category_id)?.name ??
                      'Archived category'}
                  </p>
                  <p>
                    In-app reminder · {preferences.enabled ? pref.timing : 'Disabled in Settings'}
                  </p>
                  <p className="text-ink">
                    Total paid {formatPHP(sumCentavos(due.map((i) => i.paid)))}
                  </p>
                  {open[0] && (
                    <p className="font-semibold text-accent">
                      Next unpaid · {shortDate(open[0].occurrence.due_on)} ·{' '}
                      {dueLabel(open[0].occurrence.due_on, now)}
                    </p>
                  )}
                </div>
              )}
              {!service && (
                <>
                  <p className="text-sm text-ink-soft">
                    Installments paid {paid}/{d.amounts.length} · partial {partial} · remaining
                    obligation {formatPHP(remaining)} · {remaining === 0 ? 'complete' : d.state}
                  </p>
                  <p className="text-sm text-ink-soft">
                    Payment-time expenses. Creating this plan recorded no purchase or cash movement.
                    Entered fees {formatPHP(sumCentavos(d.fees))}.
                  </p>
                </>
              )}
              {service && open[0] && (
                <button
                  className={`${button} w-full bg-accent text-on-accent`}
                  aria-label="Confirm payment"
                  onClick={() => setPayment([open[0]])}
                >
                  Confirm payment · {formatPHP(open[0].remaining)}
                </button>
              )}
              {d.state !== 'canceled' && !(d.kind === 'installment' && remaining === 0) && (
                <div className="flex flex-wrap gap-2">
                  <button className={button} onClick={() => setEditing(d)}>
                    Edit future terms
                  </button>
                  {d.kind === 'subscription' && (
                    <button
                      className={button}
                      onClick={() => changeState(d, d.state === 'paused' ? 'active' : 'paused')}
                    >
                      {d.state === 'paused' ? 'Restart renewals' : 'Stop renewals'}
                    </button>
                  )}
                  {d.kind === 'installment' && open.length > 0 && (
                    <button className={button} onClick={() => setPayment(open)}>
                      Review early payoff
                    </button>
                  )}
                </div>
              )}
              {service && <h3 className="font-semibold">Renewals & payment history</h3>}
              {(service ? [...open, ...due.filter((i) => !isOutstanding(i)).reverse()] : due).map(
                (item) => {
                  const a = isOutstanding(item) ? funds.check(item, stale) : null
                  return (
                    <details
                      className="scroll-mt-16 rounded-xl border border-line p-3"
                      key={item.occurrence.key}
                      id={item.occurrence.key}
                      open={service ? item.occurrence.key === focus : undefined}
                    >
                      <summary className="min-h-11 cursor-pointer break-words py-2 text-sm">
                        {item.occurrence.due_on} · {formatPHP(a ? item.remaining : item.paid)} ·{' '}
                        {item.status}
                        {!service && a && ' · ' + dueLabel(item.occurrence.due_on, now)}
                        {!service && item.reminder ? ' · reminder' : ''}
                      </summary>
                      <div className="mt-3 space-y-3 text-sm">
                        <p>
                          {service ? 'Price' : 'Principal'}{' '}
                          {formatPHP(item.occurrence.amount_centavos)}
                          {item.occurrence.fee_centavos > 0
                            ? ' · fees ' + formatPHP(item.occurrence.fee_centavos)
                            : ''}{' '}
                          · paid {formatPHP(item.paid)} · reserved {formatPHP(item.reserved)}{' '}
                          {a && (
                            <>
                              {' '}
                              · backed {formatPHP(a.backed)} · uncovered{' '}
                              {formatPHP(item.remaining - a.backed)}
                            </>
                          )}
                        </p>
                        {a && (
                          <>
                            <p>
                              Account funds ({getMoneyTypeLabel(item.definition.money_type)}):{' '}
                              {formatPHP(a.account)}
                              {a.untagged ? ' · some ledger funds are not tagged' : ''}
                            </p>
                            <p>
                              Budget after reservations {formatPHP(a.budget)}
                              {item.reserved > 0 ? ' including this hold' : ''}
                            </p>
                            <p>
                              {a.stale
                                ? 'Sync to assess affordability'
                                : a.affordable
                                  ? 'Affordable in account and budget'
                                  : `Shortfall: account ${formatPHP(a.accountShortfall)}, budget ${formatPHP(a.budgetShortfall)}`}
                            </p>
                            <div className="flex flex-wrap gap-2">
                              {(!service || item !== open[0]) && (
                                <button className={button} onClick={() => setPayment([item])}>
                                  Confirm payment
                                </button>
                              )}
                              <button
                                className={button}
                                disabled={
                                  item.reserved === item.remaining || a.budget < item.remaining
                                }
                                onClick={() =>
                                  void safely(async () =>
                                    setReview({
                                      title: 'Reserve funds?',
                                      description: `Hold ${formatPHP(item.remaining)} for this item. This changes available budget without moving money.`,
                                      events: await prepareReservation(item, item.remaining),
                                    }),
                                  )
                                }
                              >
                                Reserve funds
                              </button>
                              {item.reserved > 0 && (
                                <button
                                  className={button}
                                  onClick={() =>
                                    void safely(async () =>
                                      setReview({
                                        title: 'Release reservation?',
                                        description:
                                          'The payment remains due. Its held money becomes available.',
                                        events: await prepareReservation(item, 0),
                                      }),
                                    )
                                  }
                                >
                                  Release funds
                                </button>
                              )}
                              {d.kind === 'subscription' && (
                                <button
                                  className={button}
                                  onClick={() =>
                                    void safely(async () =>
                                      setReview({
                                        title: 'Skip this occurrence?',
                                        description:
                                          'No money will move. Any reservation for this item is released.',
                                        events: await prepareResolution(item, 'skipped'),
                                      }),
                                    )
                                  }
                                >
                                  Skip occurrence
                                </button>
                              )}
                            </div>
                          </>
                        )}
                        {item.status === 'skipped' && d.state !== 'canceled' && (
                          <button
                            className={button}
                            onClick={() =>
                              void safely(async () =>
                                setReview({
                                  title: 'Reopen due item?',
                                  description: 'The original terms return. No payment is recorded.',
                                  events: await prepareResolution(item, 'open'),
                                }),
                              )
                            }
                          >
                            Reopen occurrence
                          </button>
                        )}
                        {payments
                          .filter(
                            (p) =>
                              p.type === 'payment' &&
                              p.allocations.some((a) => a.occurrence_key === item.occurrence.key),
                          )
                          .map((p) => {
                            if (p.type !== 'payment') return null
                            const row = data.rows.find(
                              (r) =>
                                !r.voided_at &&
                                (r.financial?.chain_id ?? r.group_id) === p.purchase_chain_id,
                            )
                            return (
                              <div className="flex flex-wrap gap-2" key={p.id}>
                                {service && (
                                  <p className="w-full">
                                    {row
                                      ? manilaDayKey(new Date(row.occurred_at)) +
                                        ' · ' +
                                        getMoneyTypeLabel(row.money_type)
                                      : 'Voided'}{' '}
                                    ·{' '}
                                    {formatPHP(
                                      p.allocations.find(
                                        (a) => a.occurrence_key === item.occurrence.key,
                                      )!.amount_centavos,
                                    )}
                                  </p>
                                )}
                                <Link
                                  className="text-accent underline"
                                  to={`/history?payment=${p.purchase_chain_id}`}
                                >
                                  Open payment in History
                                </Link>
                                {row && (
                                  <button
                                    className={button}
                                    onClick={() =>
                                      setReview({
                                        title: 'Void this payment?',
                                        description:
                                          'The entire linked expense will be voided, including any allocations to other bills.',
                                        voidGroup: row.group_id,
                                      })
                                    }
                                  >
                                    Void linked payment
                                  </button>
                                )}
                              </div>
                            )
                          })}
                      </div>
                    </details>
                  )
                },
              )}
            </section>
          )
          return service ? (
            <BottomSheet
              key={d.schedule_id}
              open={!editing && !payment && !review}
              label={d.name}
              onClose={closeService}
            >
              {content}
            </BottomSheet>
          ) : (
            content
          )
        })}
      {!dashboard && (
        <>
          <ReminderQueue />
          <div className="flex flex-wrap justify-between gap-x-2 text-sm text-accent">
            <Link className="py-3" to="/debts">
              Debts · Utang
            </Link>
            <Link className="py-3" to="/goals">
              Goals & allocations
            </Link>
          </div>
          {allocations.length > 0 && (
            <section className="card space-y-2 p-4">
              <h2 className="font-semibold">Monthly goal allocations</h2>
              {allocations.map((r) => (
                <p key={r.key} className="text-sm">
                  {r.due} · goal allocation · {r.status} · {formatPHP(r.funded)} /{' '}
                  {formatPHP(r.requested)} ·{' '}
                  <Link className="text-accent underline" to={`/goals?envelope=${r.envelope}`}>
                    Open the same goal occurrence
                  </Link>
                </p>
              ))}
            </section>
          )}
          <button
            className="min-h-11 border-t border-line text-left text-sm text-ink-soft"
            onClick={() => setLegacy((v) => !v)}
            aria-expanded={legacy}
          >
            Legacy auto-post templates {legacy ? '−' : '+'}
          </button>
          {legacy && (
            <LegacyRecurring
              convertedIds={new Set(definitions.map((d) => d.legacy_template_id))}
              onConvert={(template) =>
                void safely(async () => {
                  const event = await prepareLegacyConversion(template)
                  setReview({
                    title: 'Convert to payment confirmation?',
                    description: `Auto-posting stops atomically when this conversion syncs. The first unconsumed due date is ${event.start_on}; earlier posted or voided occurrences stay consumed. This conversion creates no money.`,
                    events: [event],
                  })
                })
              }
            />
          )}
        </>
      )}
      {editing && (
        <ScheduleEditor
          key={typeof editing === 'string' ? editing : editing.id}
          value={typeof editing === 'string' ? null : editing}
          kind={typeof editing === 'string' ? editing : editing.kind}
          categories={data.categories}
          preference={
            typeof editing === 'string'
              ? defaultSubscriptionPreference
              : (preferences.subscriptions[editing.schedule_id] ?? defaultSubscriptionPreference)
          }
          remindersEnabled={preferences.enabled}
          reviewing={!!review}
          onClose={() => setEditing(null)}
          onReview={(event, reviseSaved, pref, reserve) =>
            void safely(async () => {
              const events = await prepareScheduleTerms(event, reviseSaved)
              if (reserve) {
                const bill = occurrenceFor(
                  event,
                  event.cycle === 'weekly' ? event.start_on : event.start_on.slice(0, 7),
                )
                const amount = planPrice(event)
                const first: DueItem = {
                  definition: event,
                  occurrence: bill,
                  remaining: amount,
                  paid: 0,
                  reserved: 0,
                  status: 'upcoming',
                  reminder: false,
                }
                if (funds.check(first).budget < amount) {
                  toast.show(
                    'Not enough free budget. Turn off Reserve funds or adjust the amount.',
                    'error',
                  )
                  return
                }
                events.push(...(await prepareReservation(first, amount)))
              }
              setReview({
                pref,
                title: 'Save schedule?',
                description:
                  editing && typeof editing !== 'string'
                    ? `Changes apply from ${event.effective_month}. ${
                        reviseSaved
                          ? `Saved future items to revise (${events.length - 1}): ${events
                              .slice(1)
                              .map((e) =>
                                e.type === 'occurrence'
                                  ? `${e.due_on} ${formatPHP(sumCentavos([e.amount_centavos, e.fee_centavos]))}`
                                  : '',
                              )
                              .join(
                                '; ',
                              )}. Existing holds stay capped at the revised amount. Items with payment links retain their terms.`
                          : 'Saved due items and payments retain their original terms.'
                      }`
                    : `${event.name} · ${event.kind === 'installment' ? `${event.amounts.length} installments; principal ${formatPHP(sumCentavos(event.amounts))}; entered fees ${formatPHP(sumCentavos(event.fees))}` : `${event.cycle ?? 'monthly'} ${formatPHP(planPrice(event))}`}. Starts ${event.start_on} · ${getMoneyTypeLabel(event.money_type)}. ${reserve ? 'Reserve the first payment from available budget. ' : ''}No cash movement or purchase is recorded.`,
                events,
              })
            })
          }
        />
      )}
      {payment && (
        <PaymentEditor
          items={payment}
          reviewing={!!review}
          data={data}
          onClose={() => setPayment(null)}
          onReview={(operation) =>
            setReview({
              title: operation.rows.length ? 'Confirm actual payment?' : 'Link existing payment?',
              description: operation.rows.length
                ? `${formatPHP(-sumCentavos(operation.rows.map((r) => r.amount_centavos)))} leaves ${getMoneyTypeLabel(operation.rows[0].money_type!)} on ${manilaDayKey(new Date(operation.rows[0].occurred_at))}. This is an actual expense, even when funds are short. Allocations: ${operation.schedule_events
                    ?.filter((e) => e.type === 'payment')
                    .flatMap((e) => (e.type === 'payment' ? e.allocations : []))
                    .map(
                      (a) =>
                        `${formatPHP(a.amount_centavos)} to ${payment.find((p) => p.occurrence.key === a.occurrence_key)?.occurrence.due_on}`,
                    )
                    .join('; ')}.`
                : 'The selected expense already moved money. Linking it adds no second expense.',
              operation,
            })
          }
        />
      )}
      {review && (
        <BottomSheet
          open
          label={review.title}
          onClose={() => {
            if (!busy) setReview(null)
          }}
        >
          <div className="space-y-4">
            <h2 className="font-semibold">{review.title}</h2>
            <p>{review.description}</p>
            {!!review.unpaid?.length && (
              <fieldset className="space-y-1">
                <legend className="font-semibold">These bills stay due</legend>
                <p className="text-sm text-ink-soft">
                  Tick one only if you no longer owe it. Any money set aside for it becomes free.
                </p>
                {review.unpaid.map((i) => (
                  <label
                    className="flex min-h-11 items-center gap-3 text-sm tabular-nums"
                    key={i.occurrence.key}
                  >
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={notOwed.includes(i.occurrence.key)}
                      onChange={(e) =>
                        setNotOwed(
                          e.target.checked
                            ? [...notOwed, i.occurrence.key]
                            : notOwed.filter((key) => key !== i.occurrence.key),
                        )
                      }
                    />
                    <span>
                      No longer owed · {shortDate(i.occurrence.due_on)} · {formatPHP(i.remaining)}
                      {i.paid > 0 && ` left, ${formatPHP(i.paid)} already paid`}
                      {i.reserved > 0 && ` · ${formatPHP(i.reserved)} set aside`}
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            <button
              className={`${button} w-full bg-accent text-on-accent`}
              disabled={busy}
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : 'Confirm reviewed change'}
            </button>
            <button className={`${button} w-full`} disabled={busy} onClick={() => setReview(null)}>
              Back to draft
            </button>
          </div>
        </BottomSheet>
      )}
    </main>
  )
}

function ScheduleEditor({
  value,
  kind,
  categories,
  preference,
  remindersEnabled,
  onClose,
  onReview,
  reviewing,
}: {
  reviewing: boolean
  value: ScheduleDefinition | null
  kind: ScheduleDefinition['kind']
  categories: Category[]
  preference: SubscriptionPreference
  remindersEnabled: boolean
  onClose: () => void
  onReview: (
    event: ScheduleDefinition,
    reviseSaved: boolean,
    pref: SubscriptionPreference | undefined,
    reserve: boolean,
  ) => void
}) {
  const service = kind === 'subscription'
  const [cycle, setCycle] = useState<BillingCycle>(value?.cycle ?? 'monthly')
  const [pref, setPref] = useState(preference)
  const [reserve, setReserve] = useState(false)
  const [name, setName] = useState(value?.name ?? ''),
    [category, setCategory] = useState(value?.category_id ?? ''),
    [account, setAccount] = useState<MoneyType | null>(value?.money_type ?? null),
    [start, setStart] = useState(value?.start_on ?? manilaDayKey(new Date())),
    [day, setDay] = useState(String(value?.day ?? Number(manilaDayKey(new Date()).slice(8)))),
    [amounts, setAmounts] = useState(
      value?.amounts.map((n) => (n / 100).toFixed(2)).join('\n') ?? '',
    ),
    [fees, setFees] = useState(value?.fees.map((n) => (n / 100).toFixed(2)).join('\n') ?? ''),
    [recorded, setRecorded] = useState(value ? 'reviewed' : ''),
    [reviseSaved, setReviseSaved] = useState(false),
    [message, setMessage] = useState('')
  function submit(e: FormEvent) {
    e.preventDefault()
    try {
      const parsed = service
          ? [parseAmountToCentavos(amounts)]
          : amounts
              .trim()
              .split(/\n|,/)
              .map((v) => parseAmountToCentavos(v)),
        feeValues = fees.trim()
          ? service
            ? [parseAmountToCentavos(fees)]
            : fees
                .trim()
                .split(/\n|,/)
                .map((v) => parseAmountToCentavos(v))
          : parsed.map(() => 0),
        cat = categories.find((c) => c.id === category)
      if (
        !cat ||
        !account ||
        parsed.some((n) => !n) ||
        feeValues.some((n) => n === null) ||
        feeValues.length !== parsed.length ||
        (kind === 'subscription' && parsed.length !== 1)
      )
        throw new RangeError('Enter valid amounts, matching fees, category and account')
      if (kind === 'installment' && recorded !== 'reviewed')
        throw new RangeError('Review any already recorded purchase first')
      const sid = value?.schedule_id ?? crypto.randomUUID(),
        event: ScheduleDefinition = {
          ...scheduleBase(`schedule:${sid}`, value?.id ?? null),
          type: 'schedule',
          schedule_id: sid,
          name: name.trim(),
          kind,
          ...(cycle === 'monthly' ? {} : { cycle }),
          envelope_id: value?.envelope_id ?? cat.envelope_id,
          category_id: cat.id,
          money_type: account,
          start_on: start,
          day: Number(day),
          effective_month: value
            ? [value.effective_month, nextMonthKey(manilaMonthKey(new Date()))].sort().at(-1)!
            : start.slice(0, 7),
          state: value?.state ?? 'active',
          amounts: parsed as number[],
          fees: feeValues as number[],
          purchase_reviewed: kind === 'installment',
          legacy_template_id: value?.legacy_template_id ?? null,
          cutover_on: value?.cutover_on ?? null,
        }
      if (value && cat.envelope_id !== value.envelope_id)
        throw new RangeError('Future terms must stay in the same envelope')
      onReview(
        parseScheduleEvent(event) as ScheduleDefinition,
        reviseSaved,
        service ? pref : undefined,
        reserve,
      )
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Review the form')
    }
  }
  return (
    <BottomSheet
      open={!reviewing}
      label={
        value
          ? 'Edit future terms'
          : kind === 'subscription'
            ? 'New subscription'
            : 'New installment plan'
      }
      onClose={onClose}
    >
      <form className="space-y-4" onSubmit={submit}>
        <h2 className="font-semibold">
          {value
            ? 'Edit future terms'
            : kind === 'subscription'
              ? 'New subscription'
              : 'New installment plan'}
        </h2>
        <label className="block text-sm">
          Name
          <input
            required
            maxLength={100}
            className={field}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {service && (
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm">
              Billing cycle
              <select
                className={field}
                value={cycle}
                disabled={!!value}
                onChange={(e) => setCycle(e.target.value as BillingCycle)}
              >
                {billingCycles.map((c) => (
                  <option key={c} value={c}>
                    {c[0].toUpperCase() + c.slice(1)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              {cycle[0].toUpperCase() + cycle.slice(1)} amount
              <input
                required
                inputMode="decimal"
                className={field}
                value={amounts}
                placeholder="0.00"
                onChange={(e) => setAmounts(e.target.value)}
              />
            </label>
          </div>
        )}
        <label className="block text-sm">
          Category
          <select
            required
            className={field}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">Choose category</option>
            {categories
              .filter((c) => !value || c.envelope_id === value.envelope_id)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </select>
        </label>
        <MoneyTypePicker value={account} onChange={setAccount} label="Payment account" />
        <label className="block text-sm">
          {service
            ? value
              ? 'First billing date (Manila)'
              : 'Next billing date (Manila)'
            : 'First due month / start date (Manila)'}
          <input
            required
            type="date"
            disabled={!!value}
            className={field}
            value={start}
            onChange={(e) => {
              setStart(e.target.value)
              setDay(String(Number(e.target.value.slice(8))))
            }}
          />
        </label>
        {(!service || (value && cycle !== 'weekly')) && (
          <label className="block text-sm">
            Billing day (1–31)
            <input
              required
              type="number"
              min="1"
              max="31"
              className={field}
              value={day}
              onChange={(e) => setDay(e.target.value)}
              aria-describedby="billing-day-hint"
            />
            <span id="billing-day-hint" className="mt-1 block text-xs text-ink-soft">
              If a month is shorter, Tin uses its last day, then goes back to your chosen day when
              possible.
            </span>
          </label>
        )}
        {service ? (
          <>
            <details open={!!value?.fees[0]}>
              <summary className="min-h-11 py-2 text-sm text-ink-soft">
                Optional fee per renewal
              </summary>
              <label className="block text-sm">
                Fee
                <input
                  inputMode="decimal"
                  className={field}
                  value={fees}
                  onChange={(e) => setFees(e.target.value)}
                />
              </label>
            </details>
            <PlanPreferences pref={pref} name={name} change={setPref} />
            {!remindersEnabled && (
              <p className="text-sm text-ink-soft">In-app reminders are turned off in Settings.</p>
            )}
            {!value && (
              <label className="flex min-h-11 items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  checked={reserve}
                  onChange={(e) => setReserve(e.target.checked)}
                />
                Reserve funds for the first renewal
              </label>
            )}
          </>
        ) : (
          <>
            <label className="block text-sm">
              Principal amounts: one per installment, one per line (maximum 120)
              <textarea
                required
                rows={4}
                className={field}
                value={amounts}
                onChange={(e) => setAmounts(e.target.value)}
              />
            </label>
            <label className="block text-sm">
              Entered fees (optional, one per amount)
              <textarea
                rows={2}
                className={field}
                value={fees}
                onChange={(e) => setFees(e.target.value)}
              />
            </label>
          </>
        )}
        {kind === 'installment' && (
          <>
            <label className="block text-sm">
              Did you already record the full purchase price as an expense?
              <select
                required
                className={field}
                value={recorded}
                onChange={(e) => setRecorded(e.target.value)}
              >
                <option value="">Choose</option>
                <option value="reviewed">
                  No upfront purchase expense; link any existing installment expenses
                </option>
                <option value="upfront">
                  Yes, the full financed purchase was already expensed
                </option>
              </select>
            </label>
            {recorded === 'upfront' && (
              <p role="alert">
                Review and correct that entry in History before enabling payment-time expenses. No
                plan will be saved.
              </p>
            )}
          </>
        )}
        {value && (
          <label className="flex min-h-11 items-start gap-3 text-sm">
            <input
              type="checkbox"
              checked={reviseSaved}
              onChange={(e) => setReviseSaved(e.target.checked)}
            />
            <span>
              Also revise saved future items with no payment links. Their old terms stay in the
              activity record.
            </span>
          </label>
        )}
        {message && <p role="alert">{message}</p>}
        <button className={`${button} w-full bg-accent text-on-accent`} type="submit">
          Review schedule
        </button>
      </form>
    </BottomSheet>
  )
}
function PaymentEditor({
  items,
  data,
  onClose,
  onReview,
  reviewing,
}: {
  reviewing: boolean
  items: DueItem[]
  data: Snapshot
  onClose: () => void
  onReview: (operation: FinancialOperation) => void
}) {
  const total = sumCentavos(items.map((i) => i.remaining)),
    [amount, setAmount] = useState((total / 100).toFixed(2)),
    [account, setAccount] = useState<MoneyType | null>(null),
    [day, setDay] = useState(manilaDayKey(new Date())),
    [existing, setExisting] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  const linked = new Set(
    scheduleEvents(data.audit)
      .filter((e) => e.type === 'payment')
      .map((e) => (e.type === 'payment' ? e.purchase_chain_id : '')),
  )
  for (const audit of data.audit)
    if (Array.isArray(audit.details.goals))
      for (const event of audit.details.goals)
        if (event.type === 'purchase') linked.add(event.purchase_chain_id)
  const groups = new Map(
    data.rows
      .filter(
        (r) =>
          !r.voided_at &&
          intentOf(r) === 'purchase' &&
          !linked.has(r.financial?.chain_id ?? r.group_id) &&
          r.envelope_id === items[0].definition.envelope_id,
      )
      .map((r) => [r.financial?.chain_id ?? r.group_id, r]),
  )
  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const n = existing
        ? sumCentavos(
            data.rows
              .filter((r) => !r.voided_at && (r.financial?.chain_id ?? r.group_id) === existing)
              .map((r) => -r.amount_centavos),
          )
        : parseAmountToCentavos(amount)
      if (
        !n ||
        n > total ||
        (!existing && !account) ||
        (!existing && day > manilaDayKey(new Date()))
      )
        throw new RangeError('Choose a valid actual amount, date and account')
      let left = n
      const allocations = items
        .map((item) => {
          const part = Math.min(left, item.remaining)
          left -= part
          return { item, amount: part }
        })
        .filter((i) => i.amount > 0)
      onReview(
        await prepareSchedulePayment(
          allocations,
          account ?? items[0].definition.money_type,
          day === manilaDayKey(new Date())
            ? new Date().toISOString()
            : fromManilaInput(`${day}T12:00`)!,
          existing || undefined,
        ),
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Review the payment')
    } finally {
      setBusy(false)
    }
  }
  return (
    <BottomSheet
      open={!reviewing}
      label={items.length > 1 ? 'Review early payoff' : 'Confirm payment'}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <h2 className="font-semibold">
          {items.length > 1 ? 'Review early payoff' : 'Confirm payment'}
        </h2>
        <p className="text-sm">
          {items[0].definition.name} · {items[0].occurrence.due_on} · {formatPHP(total)} remaining.
          {items.length > 1 ? ' Extra payments are allocated in due order.' : ''}
        </p>
        <label className="block text-sm">
          Existing installment or subscription expense
          <select className={field} value={existing} onChange={(e) => setExisting(e.target.value)}>
            <option value="">Record a new actual payment</option>
            {[...groups].map(([chain, r]) => (
              <option key={chain} value={chain}>
                {manilaDayKey(new Date(r.occurred_at))} ·{' '}
                {formatPHP(
                  -sumCentavos(
                    data.rows
                      .filter(
                        (x) => !x.voided_at && (x.financial?.chain_id ?? x.group_id) === chain,
                      )
                      .map((x) => x.amount_centavos),
                  ),
                )}{' '}
                · {r.note ?? 'Expense'}
              </option>
            ))}
          </select>
        </label>
        {!existing && (
          <>
            <label className="block text-sm">
              Actual amount
              <input
                required
                inputMode="decimal"
                className={field}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <MoneyTypePicker value={account} onChange={setAccount} label="Actual payment account" />
            <label className="block text-sm">
              Actual payment date (Manila)
              <input
                required
                type="date"
                max={manilaDayKey(new Date())}
                className={field}
                value={day}
                onChange={(e) => setDay(e.target.value)}
              />
            </label>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className={`${button} w-full bg-accent text-on-accent`}
        >
          Review payment
        </button>
      </form>
    </BottomSheet>
  )
}
