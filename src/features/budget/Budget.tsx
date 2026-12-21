import { AllowanceAmount } from './AllowanceAmount'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useAddSheet, useLedger, useToast } from '../../app-context'
import { BottomSheet } from '../../components/BottomSheet'
import { addIncome, type Envelope } from '../../db/entries'
import { assignmentFor, saveBudgetEvent, readBudgetSnapshot } from '../../db/budget'
import {
  budgetHeads,
  assignedMonths,
  budgetMonthOptions,
  dailyBudget,
  envelopeAvailability,
  receiptMonth,
  scheduleFor,
  selectedDays,
  validMonth,
  parseBudgetEvent,
  type Availability,
  type BudgetEvent,
  type ExpectedEvent,
  type ScheduleEvent,
} from '../../lib/budget'
import { daysInMonth, manilaDayKey, manilaMonthKey, monthLabel } from '../../lib/dates'
import { intentOf, sumCentavos, type LedgerAudit } from '../../lib/financial'
import type { EntryRow } from '../../lib/groups'
import { formatPHP, parseAmountToCentavos as parseAmount } from '../../lib/money'
import { TOTAL_BP } from '../../lib/shares'
import { splitByLargestRemainder } from '../../lib/split'
import { useReportingClock } from '../../lib/reporting-clock'
import type { MoneyType } from '../../lib/money-type'
import { errorMessage } from '../../lib/errors'

const field =
  'mt-1 min-h-11 w-full min-w-0 rounded-xl border border-line bg-base px-3 py-2 text-ink'
const button =
  'inline-flex min-h-11 items-center justify-center rounded-xl border border-line bg-raised px-3 py-2 text-sm font-semibold disabled:opacity-50'
const primary = 'rounded-xl bg-accent px-4 py-3 font-semibold text-on-accent disabled:opacity-50'
type Plan = { id: string; event: ExpectedEvent }
interface Data {
  rows: EntryRow[]
  audit: LedgerAudit[]
  envelopes: Envelope[]
  asOf: Date
}
export function Budget() {
  const now = useReportingClock(),
    today = manilaDayKey(now),
    currentMonth = manilaMonthKey(now)
  const { version, bump } = useLedger(),
    toast = useToast()
  const [params, setParams] = useSearchParams()
  const [data, setData] = useState<Data | null>(null),
    [error, setError] = useState<string | null>(null),
    [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(false),
    [receiving, setReceiving] = useState<{ id: string; event: ExpectedEvent } | null>(null)
  const [review, setReview] = useState<BudgetEvent | null>(null)
  const addSheet = useAddSheet()
  const [planning, setPlanning] = useState<{ scope: string; initial: Plan | null } | null>(null)
  const [scheduleRevision, setScheduleRevision] = useState(0)
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const next = await readBudgetSnapshot()
        budgetHeads(next.audit)
        if (active) {
          // Capture time alongside the loaded snapshot. A receipt just saved
          // must not look future-dated until the next reporting-clock wake.
          setData({ ...next, asOf: new Date(Math.max(now.getTime(), Date.now())) })
          setError(null)
        }
      } catch (e) {
        if (active) setError(errorMessage(e, 'open budgets'))
      }
    })()
    return () => {
      active = false
    }
  }, [version, retry, now])
  const options = useMemo(
    () => (data ? budgetMonthOptions(currentMonth, data.audit, data.rows) : [currentMonth]),
    [data, currentMonth],
  )
  const requested = params.get('month'),
    month =
      requested && validMonth(requested) && options.includes(requested) ? requested : currentMonth
  const envelope = data?.envelopes.find((e) => e.id === params.get('envelope'))
  const change = (nextMonth: string, envelopeId = envelope?.id) =>
    setParams({ month: nextMonth, ...(envelopeId ? { envelope: envelopeId } : {}) })
  async function save(event: BudgetEvent) {
    setBusy(true)
    try {
      await saveBudgetEvent(event)
      const next = await readBudgetSnapshot()
      setData({ ...next, asOf: new Date(Math.max(now.getTime(), Date.now())) })
      if (event.type === 'schedule') setScheduleRevision((r) => r + 1)
      bump()
      setReview(null)
      if (event.type === 'expected') setPlanning(null)
      toast.show(
        event.type === 'expected'
          ? event.state === 'canceled'
            ? 'Plan canceled'
            : 'Plan saved. Balance unchanged.'
          : 'Budget plan saved',
      )
    } catch (e) {
      toast.show(errorMessage(e, 'save the budget plan'), 'error')
    } finally {
      setBusy(false)
    }
  }
  if (error)
    return (
      <section className="card p-5" role="alert">
        <p>{error}</p>
        <button className={button} onClick={() => setRetry((r) => r + 1)}>
          Try again
        </button>
      </section>
    )
  if (!data) return <p role="status">Opening budgets…</p>
  const asOf = data.asOf
  const heads = budgetHeads(data.audit)
  const expected = [...heads.values()].filter(
    (r): r is { id: string; event: ExpectedEvent } =>
      r.event.type === 'expected' &&
      r.event.month === month &&
      (!envelope || !r.event.envelope_id || r.event.envelope_id === envelope.id),
  )
  const groups = new Map<string, EntryRow[]>()
  const months = assignedMonths(data.audit)
  for (const row of data.rows.filter(
    (r) =>
      !r.voided_at &&
      intentOf(r) === 'ordinary_income' &&
      receiptMonth(r, data.audit, months) === month &&
      (!envelope || r.envelope_id === envelope.id),
  )) {
    const group = groups.get(row.group_id) ?? []
    group.push(row)
    groups.set(row.group_id, group)
  }
  const received = [...groups.values()].filter(
    (rows) => Date.parse(rows[0].occurred_at) <= asOf.getTime(),
  )
  const assigned = sumCentavos(received.flatMap((rows) => rows.map((r) => r.amount_centavos)))
  const pending = expected.filter((r) => r.event.state === 'expected')
  const previous = expected.filter((r) => r.event.state !== 'expected')
  const monthIndex = options.indexOf(month)
  const activeEnvelopes = data.envelopes.filter((e) => !e.archived_at)
  const scope = month + ':' + (envelope?.id ?? '')
  const editor =
    planning?.scope === scope &&
    (!planning.initial || pending.some((r) => r.id === planning.initial?.id))
      ? planning
      : null
  function renderEditor(initial: Plan | null) {
    return (
      <div className="space-y-3 py-2">
        <div className="flex items-center justify-between gap-3">
          <h2 className="home-section-title">
            {initial ? 'Edit expected income' : 'Expected income'}
          </h2>
          <button
            type="button"
            className="min-h-11 text-sm text-ink-soft"
            onClick={() => setPlanning(null)}
          >
            Cancel
          </button>
        </div>
        <p className="text-sm text-ink-soft">
          When it arrives, tap <strong>Mark received</strong> to add it to your balance.
        </p>
        <ExpectedForm
          month={month}
          envelopes={activeEnvelopes}
          defaultEnvelopeId={envelope && !envelope.archived_at ? envelope.id : ''}
          busy={busy}
          onReview={setReview}
          initial={initial}
        />
      </div>
    )
  }
  const firstPlan = !received.length && !pending.length && !editor
  const canLogIncome = !envelope && month === currentMonth
  return (
    <main className="mx-auto w-full max-w-sm space-y-5 px-5 py-7 md:max-w-4xl md:px-8 md:py-10">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display">Budget</h1>
        {envelope ? (
          <Link className="py-3 text-sm text-accent" to={'/budget?month=' + month}>
            All envelopes
          </Link>
        ) : (
          <Link className="py-3 text-sm text-accent" to="/history">
            History
          </Link>
        )}
      </header>
      <div className="review-month flex items-center">
        <button
          className="size-11 shrink-0 disabled:opacity-30"
          aria-label="Previous month"
          disabled={monthIndex <= 0}
          onClick={() => change(options[monthIndex - 1])}
        >
          ‹
        </button>
        <select
          aria-label="Budget month"
          className="min-h-12 min-w-0 flex-1 bg-base text-center font-semibold"
          value={month}
          onChange={(e) => change(e.target.value)}
        >
          {options.map((m) => (
            <option value={m} key={m}>
              {monthLabel(m)}
            </option>
          ))}
        </select>
        <button
          className="size-11 shrink-0 disabled:opacity-30"
          aria-label="Next month"
          disabled={monthIndex >= options.length - 1}
          onClick={() => change(options[monthIndex + 1])}
        >
          ›
        </button>
      </div>
      {month !== currentMonth && (
        <button
          className="-my-3 block min-h-11 w-full text-sm text-accent"
          onClick={() => change(currentMonth)}
        >
          This month
        </button>
      )}

      {envelope && (
        <section className="space-y-4">
          <h2 className="home-section-title">{envelope.name} · Spending days</h2>
          <ScheduleForm
            key={scope + ':' + scheduleRevision}
            month={month}
            today={today}
            envelopeId={envelope.id}
            audit={data.audit}
            availability={envelopeAvailability(data.rows, data.audit, envelope.id, asOf)}
            busy={busy}
            onReview={setReview}
          />
        </section>
      )}

      <section
        key={scope}
        className={envelope ? 'ledger-section space-y-3' : 'space-y-3'}
        aria-label="Budget view"
      >
        {firstPlan ? (
          <div className="space-y-1">
            <h2 className="home-section-title">
              {canLogIncome ? 'Start with income' : 'Expected income'}
            </h2>
            <p className="text-sm text-ink-soft">
              {canLogIncome
                ? 'Add money you have or save a plan for later.'
                : 'Save a plan now. Add the money when it arrives.'}
            </p>
          </div>
        ) : (
          received.length > 0 && (
            <details className="budget-receipts">
              <summary className="flex items-center justify-between gap-2">
                <span>
                  <span className="block text-sm text-ink-soft">Income assigned</span>
                  <strong className="block text-3xl font-semibold tabular-nums">
                    {formatPHP(assigned)}
                  </strong>
                </span>
                <span className="text-sm text-accent">
                  {received.length} {received.length === 1 ? 'income entry' : 'income entries'}
                </span>
              </summary>
              <p className="mt-2 text-sm text-ink-soft">
                Already in your accounts. Moving an income entry changes its budget month only.
              </p>
              {received.map((rows) => (
                <Receipt
                  key={rows[0].group_id}
                  rows={rows}
                  month={month}
                  audit={data.audit}
                  onReview={async (next) => {
                    try {
                      setReview(
                        await assignmentFor(rows[0].financial?.chain_id ?? rows[0].group_id, next),
                      )
                    } catch (e) {
                      toast.show(errorMessage(e, 'review the assignment'), 'error')
                    }
                  }}
                />
              ))}
            </details>
          )
        )}
        {month > currentMonth && received.length > 0 && (
          <p className="text-sm text-ink-soft">Held until {monthLabel(month)}.</p>
        )}
        {[...groups.values()]
          .filter((rows) => Date.parse(rows[0].occurred_at) > asOf.getTime())
          .map((rows) => (
            <p key={rows[0].group_id} className="text-sm text-warn">
              {formatPHP(sumCentavos(rows.map((r) => r.amount_centavos)))} available after its
              receipt date.
            </p>
          ))}
        {pending.length > 0 && <h2 className="home-section-title">Waiting to receive</h2>}
        {pending.map((r) => (
          <article className="border-t border-line pt-3" key={r.id}>
            <p className="font-semibold">
              {r.event.note || 'Allowance'} · {formatPHP(r.event.amount_centavos)}
            </p>
            <p className="mt-1 text-xs text-ink-mute">
              {r.event.envelope_id
                ? (data.envelopes.find((e) => e.id === r.event.envelope_id)?.name ??
                  'Unavailable envelope')
                : 'Split across envelopes'}
            </p>
            {!editor && (
              <div className="mt-2 flex flex-wrap items-center gap-x-5 text-sm">
                <button
                  className="min-h-11 font-semibold text-accent"
                  onClick={() => setReceiving(r)}
                >
                  Mark received
                </button>
                <button
                  className="min-h-11"
                  aria-label="Edit plan"
                  onClick={() => setPlanning({ scope, initial: r })}
                >
                  Edit
                </button>
                <button
                  disabled={busy}
                  className="min-h-11 text-ink-soft"
                  aria-label="Cancel plan"
                  onClick={() =>
                    setReview({ ...r.event, state: 'canceled', previous_event_id: r.id })
                  }
                >
                  Cancel
                </button>
              </div>
            )}
            {editor?.initial?.id === r.id && renderEditor(editor.initial)}
          </article>
        ))}
        {editor && !editor.initial && renderEditor(null)}
        {!editor && (
          <div className="flex flex-wrap gap-2">
            {canLogIncome && (
              <button
                className={firstPlan ? primary + ' flex-1' : button}
                onClick={() => addSheet.open({ mode: 'income' })}
              >
                Add income
              </button>
            )}
            <button
              className={firstPlan && !canLogIncome ? primary + ' w-full' : button + ' flex-1'}
              onClick={() => setPlanning({ scope, initial: null })}
            >
              Expecting money?
            </button>
          </div>
        )}
        {previous.length > 0 && (
          <details className="report-details">
            <summary className="text-sm text-ink-soft">Past plans ({previous.length})</summary>
            {previous.map((r) => (
              <article key={r.id} className="border-t border-line py-2 text-sm">
                <p>
                  {r.event.note || 'Allowance'} · {formatPHP(r.event.amount_centavos)}
                </p>
                {r.event.state === 'received' ? (
                  <Link
                    className="inline-block py-3 text-accent"
                    to={'/history?receipt=' + r.event.receipt_chain_id}
                  >
                    View income &amp; voids
                  </Link>
                ) : (
                  <p>Canceled · no money moved</p>
                )}
              </article>
            ))}
          </details>
        )}
      </section>
      {!envelope && (
        <section className="ledger-section">
          <h2 className="home-section-title">Spending days</h2>
          {data.envelopes.length > 0 && (
            <p className="mb-2 text-sm text-ink-soft">
              Choose an envelope to set your daily allowance.
            </p>
          )}
          {data.envelopes.map((e) => {
            const saved = scheduleFor(data.audit, e.id, month)
            const days = selectedDays(month, today, saved.schedule, saved.monthConfig)
            return (
              <button
                key={e.id}
                className="budget-envelope flex min-h-14 w-full items-center gap-3 border-b border-line text-left"
                onClick={() => change(month, e.id)}
              >
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ background: e.color ?? 'var(--color-accent)' }}
                />
                <span className="mr-auto">
                  {e.name}
                  {e.archived_at ? ' (archived)' : ''}
                </span>{' '}
                <span className="shrink-0 text-sm text-ink-mute">
                  {dayCountLabel(days, month, today)}
                </span>
              </button>
            )
          })}
          {!data.envelopes.length && (
            <Link className="inline-block py-3 text-accent" to="/envelopes">
              Set up envelopes
            </Link>
          )}
        </section>
      )}
      <QuickCalculator />
      {review && (
        <BottomSheet
          open
          label="Review budget change"
          onClose={() => {
            if (!busy) setReview(null)
          }}
        >
          <div className="space-y-4 p-4">
            {review.type === 'expected' ? (
              review.state === 'canceled' ? (
                <p>
                  Cancel the {formatPHP(review.amount_centavos)} plan for {monthLabel(review.month)}
                  ? Your balance stays the same.
                </p>
              ) : (
                <>
                  <PlanSummary plan={review} envelopes={activeEnvelopes} />
                  <p className="text-sm text-ink-soft">
                    Saving this plan won’t add money to your balance.
                  </p>
                </>
              )
            ) : (
              <p>
                {review.type === 'assignment'
                  ? `Move the entire income entry to ${monthLabel(review.month)}? ${review.month > currentMonth ? 'The money will be held until then. ' : ''}Your account balance and receipt date stay the same.`
                  : `Save spending days for ${envelope?.name}? Your weekly schedule repeats. ${review.remaining_days === null ? 'Date changes apply only to ' + monthLabel(review.month) + '.' : 'The count stays at ' + review.remaining_days + ' for ' + monthLabel(review.month) + ' until you change it.'}`}
              </p>
            )}
            {review.type === 'schedule' && (
              <p className="text-sm text-ink-soft">
                {review.weekdays === null || review.weekdays.length === 7
                  ? 'Every day'
                  : review.weekdays.map((d) => weekLabels[d]).join(', ') || 'No weekly days'}
                {review.excluded.length > 0 &&
                  ' · Skip ' + review.excluded.map((d) => Number(d.slice(8))).join(', ')}
                {review.extra.length > 0 &&
                  ' · Add ' + review.extra.map((d) => Number(d.slice(8))).join(', ')}
              </p>
            )}
            <button
              className={primary + ' w-full'}
              disabled={busy}
              onClick={() => void save(review)}
            >
              {busy
                ? 'Saving…'
                : review.type === 'expected'
                  ? review.state === 'canceled'
                    ? 'Cancel plan'
                    : 'Save plan'
                  : 'Confirm budget change'}
            </button>
            <button
              className="w-full min-h-11 text-sm text-ink-soft"
              disabled={busy}
              onClick={() => setReview(null)}
            >
              Go back
            </button>
          </div>
        </BottomSheet>
      )}
      {receiving && (
        <ReceiveSheet
          plan={receiving}
          today={today}
          envelopes={activeEnvelopes}
          onClose={() => setReceiving(null)}
          onSaved={() => {
            setReceiving(null)
            bump()
          }}
        />
      )}
    </main>
  )
}
function Receipt({
  rows,
  month,
  audit,
  onReview,
}: {
  rows: EntryRow[]
  month: string
  audit: LedgerAudit[]
  onReview: (month: string) => void
}) {
  const [target, setTarget] = useState(month)
  const first = rows[0]
  return (
    <article className="mt-3 border-t border-line pt-3">
      <p className="font-semibold">
        {first.note || 'Income entry'} ·{' '}
        {formatPHP(sumCentavos(rows.map((r) => r.amount_centavos)))}
      </p>
      <p className="mt-1 text-sm text-ink-soft">
        Received {manilaDayKey(new Date(first.occurred_at))} Manila · Budget{' '}
        {receiptMonth(first, audit)}
        {first.financial
          ? ` · Recorded ${manilaDayKey(new Date(first.financial.recorded_at))} Manila`
          : ' · Recorded time unknown'}
      </p>
      <Link
        className="mt-2 inline-block text-sm text-accent underline"
        to={`/history?receipt=${first.financial?.chain_id ?? first.group_id}`}
      >
        View income in History
      </Link>
      <details className="report-details">
        <summary className="text-sm text-ink-soft">Move to another month</summary>
        <div className="flex flex-wrap gap-2">
          <label className="min-w-0 flex-1 text-sm">
            New budget month
            <input
              type="month"
              className={field}
              min="2000-01"
              max="2199-12"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            />
          </label>
          <button
            className={`${button} self-end`}
            disabled={!validMonth(target) || target === month}
            onClick={() => onReview(target)}
          >
            Review move
          </button>
        </div>
      </details>
    </article>
  )
}
function ExpectedForm({
  month,
  envelopes,
  busy,
  onReview,
  initial,
  defaultEnvelopeId,
}: {
  defaultEnvelopeId: string
  month: string
  envelopes: Envelope[]
  busy: boolean
  onReview: (e: BudgetEvent) => void
  initial: { id: string; event: ExpectedEvent } | null
}) {
  const [amount, setAmount] = useState(initial ? String(initial.event.amount_centavos / 100) : ''),
    [note, setNote] = useState(initial?.event.note ?? ''),
    [envelopeId, setEnvelopeId] = useState(
      initial ? (initial.event.envelope_id ?? '') : defaultEnvelopeId,
    )
  const n = parseAmount(amount)
  const missingEnvelope = !!envelopeId && !envelopes.some((e) => e.id === envelopeId)
  function submit(e: FormEvent) {
    e.preventDefault()
    if (!n || n <= 0 || missingEnvelope) return
    const id = initial?.event.plan_id ?? crypto.randomUUID()
    onReview({
      type: 'expected',
      key: `expected:${id}`,
      plan_id: id,
      previous_event_id: initial?.id ?? null,
      month,
      amount_centavos: n,
      note: note.trim(),
      envelope_id: envelopeId || null,
      state: 'expected',
      receipt_chain_id: null,
    })
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <label className="block text-sm">
        How much do you expect? (₱)
        <input
          className={field}
          placeholder="0.00"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          required
        />
      </label>
      {amount.trim() && !n && (
        <p role="alert" className="text-sm text-neg">
          Enter an amount above zero, like 500.50.
        </p>
      )}
      <label className="block text-sm">
        Name (optional)
        <input
          className={field}
          placeholder="e.g. School allowance"
          value={note}
          maxLength={500}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <label className="block text-sm">
        Where should it go?
        <select
          className={field}
          value={envelopeId}
          onChange={(e) => setEnvelopeId(e.target.value)}
        >
          <option value="">Split across my envelopes</option>
          {missingEnvelope && (
            <option disabled value={envelopeId}>
              Choose a new envelope
            </option>
          )}
          {envelopes.map((e) => (
            <option key={e.id} value={e.id}>
              All to {e.name}
            </option>
          ))}
        </select>
      </label>
      <button className={primary + ' w-full'} disabled={busy || !n || missingEnvelope}>
        Review plan
      </button>
    </form>
  )
}
function canAllocate(plan: ExpectedEvent, envelopes: Envelope[]) {
  if (plan.envelope_id) return envelopes.some((e) => e.id === plan.envelope_id)
  return (
    envelopes.every((e) => Number.isInteger(e.share_bp) && e.share_bp >= 0) &&
    envelopes.reduce((sum, e) => sum + e.share_bp, 0) === TOTAL_BP
  )
}

function PlanSummary({
  plan,
  envelopes,
  receiving = false,
}: {
  plan: ExpectedEvent
  envelopes: Envelope[]
  receiving?: boolean
}) {
  const target = envelopes.find((e) => e.id === plan.envelope_id)
  const parts =
    !plan.envelope_id && canAllocate(plan, envelopes)
      ? splitByLargestRemainder(
          plan.amount_centavos,
          envelopes.map((e) => e.share_bp),
        )
      : null
  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-sm text-ink-soft">
          {receiving ? 'Income' : 'Expected income'} for {monthLabel(plan.month)}
        </h2>
        <p className="text-3xl font-semibold tabular-nums">{formatPHP(plan.amount_centavos)}</p>
        {plan.note && <p className="break-words text-sm text-ink-soft">{plan.note}</p>}
      </div>
      {target ? (
        <p className="text-sm">All to {target.name}</p>
      ) : parts ? (
        <div className="space-y-2">
          <p className="text-xs text-ink-mute">Using your current split</p>
          <div aria-hidden className="flex h-1.5 overflow-hidden rounded-full">
            {envelopes.map((e, i) => (
              <span
                key={e.id}
                style={{ flex: parts[i], background: e.color ?? 'var(--color-accent)' }}
              />
            ))}
          </div>
          <dl className="space-y-1 text-sm">
            {envelopes.map((e, i) => (
              <div key={e.id} className="flex items-baseline justify-between gap-2">
                <dt className="min-w-0 break-words">
                  <span
                    aria-hidden
                    className="mr-2 inline-block size-2 rounded-full"
                    style={{ background: e.color ?? 'var(--color-accent)' }}
                  />
                  {e.name}
                </dt>
                <dd className="tabular-nums">{formatPHP(parts[i])}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <p role="alert" className="text-sm text-warn">
          {plan.envelope_id
            ? 'Edit the plan to choose an active envelope.'
            : 'Check your envelope split before recording income.'}
        </p>
      )}
    </div>
  )
}

function ReceiveSheet({
  plan,
  today,
  envelopes,
  onClose,
  onSaved,
}: {
  plan: { id: string; event: ExpectedEvent }
  today: string
  envelopes: Envelope[]
  onClose: () => void
  onSaved: () => void
}) {
  const [account, setAccount] = useState<MoneyType | ''>(''),
    [date, setDate] = useState(today),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null)
  const ready = canAllocate(plan.event, envelopes)
  async function receive(e: FormEvent) {
    e.preventDefault()
    if (!ready || !account || !date || date > today) return
    setBusy(true)
    setError(null)
    try {
      await addIncome({
        totalCentavos: plan.event.amount_centavos,
        envelopes,
        targetEnvelopeId: plan.event.envelope_id ?? undefined,
        note: plan.event.note || 'Allowance received',
        moneyType: account,
        occurredAt:
          date === today
            ? new Date().toISOString()
            : new Date(`${date}T12:00:00+08:00`).toISOString(),
        expectedPlan: { ...plan.event, previous_event_id: plan.id },
      })
      onSaved()
    } catch (e) {
      setError(errorMessage(e, 'record the received allowance'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <BottomSheet
      open
      label="Confirm allowance received"
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form className="space-y-4 p-4" onSubmit={(e) => void receive(e)}>
        <PlanSummary plan={plan.event} envelopes={envelopes} receiving />
        {plan.event.month > today.slice(0, 7) && (
          <p className="text-sm text-ink-soft">
            If you confirm, this money will be available to spend in {monthLabel(plan.event.month)}.
          </p>
        )}
        <label className="block">
          Where did you receive it?
          <select
            className={field}
            required
            value={account}
            onChange={(e) => setAccount(e.target.value as MoneyType)}
          >
            <option value="">Choose account</option>
            <option value="reallife">Cash</option>
            <option value="online">Online</option>
          </select>
        </label>
        <label className="block">
          Received date (Manila)
          <input
            className={field}
            type="date"
            required
            max={today}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="text-neg">
            {error}
          </p>
        )}
        <button
          className={primary + ' w-full'}
          disabled={busy || !ready || !account || !date || date > today}
        >
          {busy ? 'Recording…' : 'Add ' + formatPHP(plan.event.amount_centavos) + ' to balance'}
        </button>
      </form>
    </BottomSheet>
  )
}
function dayCountLabel(days: ReturnType<typeof selectedDays>, month: string, today: string) {
  const current = today.slice(0, 7)
  const count = month < current ? days.total : days.remaining
  const unit = count === 1 ? 'day' : 'days'
  return (
    count +
    ' ' +
    unit +
    (month === current ? ' left' : '') +
    (month >= current && days.override ? ' (manual)' : '')
  )
}

const weekLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
function ScheduleForm({
  month,
  today,
  envelopeId,
  audit,
  availability,
  busy,
  onReview,
}: {
  month: string
  today: string
  envelopeId: string
  audit: LedgerAudit[]
  availability: Availability
  busy: boolean
  onReview: (e: BudgetEvent) => void
}) {
  const saved = scheduleFor(audit, envelopeId, month)
  const available = availability.available
  const [manualOpen, setManualOpen] = useState(saved.monthConfig?.remaining_days != null)
  const [previousId, setPreviousId] = useState(saved.previousEventId)
  const [formError, setFormError] = useState<string | null>(null)
  const [weekdays, setWeekdays] = useState<number[] | null>(saved.schedule?.weekdays ?? null),
    [remaining, setRemaining] = useState(saved.monthConfig?.remaining_days?.toString() ?? '')
  const [excluded, setExcluded] = useState(saved.monthConfig?.excluded ?? []),
    [extra, setExtra] = useState(saved.monthConfig?.extra ?? [])
  const event: ScheduleEvent = {
    type: 'schedule',
    key: `schedule:${envelopeId}`,
    previous_event_id: previousId,
    envelope_id: envelopeId,
    month,
    weekdays,
    remaining_days: remaining === '' ? null : Number(remaining),
    excluded,
    extra,
  }
  const changed =
    weekdays?.join() !== saved.schedule?.weekdays?.join() ||
    remaining !== (saved.monthConfig?.remaining_days?.toString() ?? '') ||
    excluded.join() !== (saved.monthConfig?.excluded ?? []).join() ||
    extra.join() !== (saved.monthConfig?.extra ?? []).join()
  const validCount = remaining === '' || (/^\d+$/.test(remaining) && Number(remaining) <= 366)
  const days = selectedDays(month, today, event, event),
    rate = validCount ? dailyBudget(available, days.remaining) : null
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (validCount) {
          try {
            parseBudgetEvent(event)
            setFormError(null)
            onReview(event)
          } catch {
            setFormError(
              'Check the remaining-day count and exception dates. Use unique dates in this budget month; a date cannot be both excluded and extra.',
            )
          }
        }
      }}
    >
      <div>
        {month === today.slice(0, 7) &&
          (rate === null ? (
            <>
              <p className="text-sm text-ink-soft">Daily allowance</p>
              <p className="text-4xl">—</p>
            </>
          ) : (
            <AllowanceAmount availability={availability} days={days.remaining} rate={rate} />
          ))}
        {validCount && (
          <p className="mt-1 text-sm text-ink-soft">
            {month === today.slice(0, 7) && formatPHP(available) + ' available · '}
            {dayCountLabel(days, month, today)}
          </p>
        )}
        {(month !== today.slice(0, 7) || rate === null) &&
          (availability.held > 0 || !!availability.reserved) && (
            <details className="report-details text-sm text-ink-soft">
              <summary>Balance breakdown</summary>
              <p>Balance now · {formatPHP(availability.balance)}</p>
              {!!availability.held && <p>Future months · {formatPHP(availability.held)}</p>}
              {!!availability.reserved && (
                <p>Goals and bills · {formatPHP(availability.reserved)}</p>
              )}
              {month !== today.slice(0, 7) && <p>Available now · {formatPHP(available)}</p>}
            </details>
          )}
        {availability.shortfall > 0 && (
          <p className="mt-2 text-sm text-warn">Shortfall · {formatPHP(availability.shortfall)}</p>
        )}
      </div>
      <fieldset id="spending-days" className="min-w-0 scroll-mt-16">
        <legend className="text-sm font-semibold">Repeat every week</legend>
        <div className="flex flex-wrap gap-x-5 text-sm text-accent">
          <button className="min-h-11" type="button" onClick={() => setWeekdays(null)}>
            Every day
          </button>
          <button className="min-h-11" type="button" onClick={() => setWeekdays([1, 2, 3, 4, 5])}>
            Mon–Fri
          </button>
          <button className="min-h-11" type="button" onClick={() => setWeekdays([1, 2, 3, 4])}>
            Mon–Thu
          </button>
        </div>
        <div role="group" aria-label="Spending weekdays" className="budget-week">
          {weekLabels.map((label, d) => (
            <button
              type="button"
              key={label}
              aria-pressed={weekdays === null || weekdays.includes(d)}
              onClick={() => {
                const active = weekdays ?? [0, 1, 2, 3, 4, 5, 6]
                setWeekdays(
                  active.includes(d) ? active.filter((x) => x !== d) : [...active, d].sort(),
                )
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      <details className="report-details border-y border-line">
        <summary className="text-sm text-ink-soft">
          Adjust individual dates
          {excluded.length + extra.length > 0 && ' (' + (excluded.length + extra.length) + ')'}
        </summary>
        <div
          className="budget-week mb-3"
          role="group"
          aria-label={'Spending dates for ' + monthLabel(month)}
        >
          {weekLabels.map((label) => (
            <span className="text-center text-xs text-ink-mute" aria-hidden key={label}>
              {label}
            </span>
          ))}
          {Array.from({ length: daysInMonth(month) }, (_, i) => {
            const date = month + '-' + String(i + 1).padStart(2, '0')
            const weekday = new Date(date + 'T12:00:00Z').getUTCDay()
            const selected = days.dates.includes(date)
            const regular = weekdays === null || weekdays.includes(weekday)
            return (
              <button
                key={date}
                type="button"
                aria-label={date}
                aria-pressed={selected}
                style={i === 0 ? { gridColumnStart: weekday + 1 } : undefined}
                onClick={() => {
                  const without = (dates: string[]) => dates.filter((value) => value !== date)
                  setExcluded(
                    regular && selected ? [...without(excluded), date].sort() : without(excluded),
                  )
                  setExtra(
                    !regular && !selected ? [...without(extra), date].sort() : without(extra),
                  )
                }}
              >
                {i + 1}
              </button>
            )
          })}
        </div>
        {(excluded.length > 0 || extra.length > 0) && (
          <button
            type="button"
            className="min-h-11 text-sm text-accent"
            onClick={() => {
              setExcluded([])
              setExtra([])
            }}
          >
            Reset date changes
          </button>
        )}
      </details>
      <details
        className="report-details"
        open={manualOpen}
        onToggle={(e) => setManualOpen(e.currentTarget.open)}
      >
        <summary className="text-sm text-ink-soft">Set a fixed day count</summary>
        <label className="block text-sm">
          Remaining days
          <input
            className={field}
            placeholder="Automatic"
            inputMode="numeric"
            value={remaining}
            onChange={(e) => setRemaining(e.target.value)}
          />
        </label>
        <p>Overrides the calendar for {monthLabel(month)}. Clear to count dates again.</p>
      </details>
      {!validCount && (
        <p className="text-neg" role="alert">
          Enter a whole number from 0 to 366, or leave blank.
        </p>
      )}
      <button className={primary + ' w-full'} disabled={busy || !validCount}>
        Review spending days
      </button>
      {(previousId !== saved.previousEventId || changed) && (
        <button
          type="button"
          className="min-h-11 w-full text-sm text-ink-soft"
          onClick={() => {
            setWeekdays(saved.schedule?.weekdays ?? null)
            setManualOpen(saved.monthConfig?.remaining_days != null)
            setRemaining(saved.monthConfig?.remaining_days?.toString() ?? '')
            setExcluded(saved.monthConfig?.excluded ?? [])
            setExtra(saved.monthConfig?.extra ?? [])
            setPreviousId(saved.previousEventId)
            setFormError(null)
          }}
        >
          Reload saved days
        </button>
      )}
      {formError && (
        <p role="alert" className="text-neg">
          {formError}
        </p>
      )}
    </form>
  )
}
function QuickCalculator() {
  const [amount, setAmount] = useState(''),
    [days, setDays] = useState('')
  const n = parseAmount(amount),
    count = /^\d+$/.test(days) ? Number(days) : -1
  const rate = n !== null && n >= 0 && count >= 0 && count <= 366 ? dailyBudget(n, count) : null
  return (
    <details className="report-details space-y-3 border-t border-line">
      <summary className="text-sm text-ink-soft">Allowance calculator</summary>
      <p className="text-sm text-ink-soft">Preview only. Nothing is saved.</p>
      <label className="block text-sm">
        Calculator amount (₱)
        <input
          className={field}
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label className="block text-sm">
        Calculator remaining days
        <input
          className={field}
          inputMode="numeric"
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
      </label>
      <output className="block font-semibold">
        {count === 0
          ? 'No selected days remaining.'
          : rate === null
            ? 'Enter an amount and a whole day count from 1 to 366.'
            : `${formatPHP(rate)}/day · rounded down`}
      </output>
    </details>
  )
}
