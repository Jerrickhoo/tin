import { errorMessage, persistedErrorMessage } from '../../lib/errors'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { ReminderPreferencesPanel } from '../recurring/Reminders'
import { useLedger, useToast } from '../../app-context'
import { supabase } from '../../db/supabase'
import { wipeLocalCaches } from '../../db/cacheWipe'
import {
  localDb,
  discardOutboxRow,
  localRowCounts,
  outboxCount,
  unownedRecordCount,
  stuckOutboxRow,
  type LocalRowCounts,
  type OutboxRow,
} from '../../db/dexie'
import type { OutboxOp } from '../../db/outbox'
import { getSyncSnapshot, kickSync, subscribeSync } from '../../db/sync'
import {
  fetchAllEntriesNewestFirst,
  fetchEnvelopes,
  hasOpeningBalances,
  type Envelope,
} from '../../db/entries'
import { OpeningBalancesSheet } from '../entries/OpeningBalancesSheet'
import { readBackupSnapshot } from '../../db/backup'
import { applyRestore, planRestoreFromBundle } from '../../db/restore'
import { resetAccount } from '../../db/reset'
import {
  describeResetSummary,
  isResetConfirmed,
  RESET_CONFIRM_PHRASE,
} from '../../lib/account-reset'
import { entriesToCsv, entriesToJson } from '../../lib/export'
import { financialRecords } from '../../db/financial'
import { useWeekStart, useReportingClock } from '../../lib/reporting-clock'
import { saveWeekStart } from '../../db/week-preference'
import { ReconciliationSheet } from '../entries/ReconciliationSheet'
import { isBlocked, parseBundle, type RestorePlan } from '../../lib/restore'
import { manilaDayKey } from '../../lib/dates'
import { formatPHP } from '../../lib/money'
import { exportReminderStatus, getLastExport, recordExport } from '../../lib/exportReminder'
import {
  clampMoneyAmountToMax,
  emptyMoneyTypeTotals,
  getMoneyBucketLabel,
  MONEY_TYPE_UPDATED_EVENT,
  readMoneyTypeSnapshot,
  summarizeMoneyTypeTotals,
  writeMoneyTypeSnapshot,
  type MoneyTypeSnapshot,
  type MoneyTypeTotals,
} from '../../lib/money-type'
import { AMOUNT_PLACEHOLDER, centavosToAmountText, parseAmountToCentavos } from '../../lib/money'
import { useAmountField } from '../../components/useAmountField'
import { useSession } from '../auth/useSession'
import { MfaSection } from './MfaSection'
import { AppearanceSection } from './AppearanceSection'
import { PatchNotesCard } from '../updates/PatchNotesCard'

function downloadFile(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  // in the DOM before clicking, and revoked a tick later: revoking synchronously
  // after .click() races the browser's own read of the blob, and some of them
  // lose that race and save nothing. An export that silently doesn't is the
  // worst possible failure for the one feature that says you're never locked in.
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  setTimeout(() => {
    a.remove()
    URL.revokeObjectURL(url)
  }, 0)
}

/**
 * What a stuck write was trying to do, in words.
 *
 * Switched over the op rather than defaulting, so a fourth op type is a compile
 * error here instead of a queue entry the discard screen describes as "ledger
 * rows" while it is actually something else. This is the one screen whose whole
 * job is telling the user what they are about to throw away.
 */
const describeOp = (op: OutboxOp): string => {
  switch (op.op) {
    case 'financial':
      if (op.operation.schedule_events?.length)
        return `scheduled activity (${op.operation.schedule_events.map((e) => e.type).join(', ')})${op.operation.rows.length ? ' with an actual payment' : ' (no money movement)'}`
      if (op.operation.goal_events?.length)
        return `goal activity (${op.operation.goal_events.map((e) => e.type).join(', ')})${op.operation.rows.length ? ' with actual money movement' : ' (reservations only)'}`
      if (op.operation.budget_event)
        return `a budget ${op.operation.budget_event.type} for ${op.operation.budget_event.month}${op.operation.rows.length ? ' with a received income entry' : ' (no money movement)'}`
      return `a financial ${op.operation.action} (${op.operation.rows.length} ledger rows)`
    case 'void_group':
      return 'a void'
    case 'unvoid_group':
      return 'an undone void'
    case 'insert_entries': {
      const n = op.rows.length
      return `${n} ledger row${n === 1 ? '' : 's'}`
    }
  }
}

/**
 * A titled band of related cards.
 *
 * Settings had grown to nine cards in one flat column, which on a phone is a
 * scroll with no landmarks: "change the split", "download a backup" and "turn
 * off the texture" all arrived as identically-weighted boxes, so finding
 * anything meant reading every heading on the way past. Grouping gives the
 * scroll a shape — and, more usefully, gives the danger zone somewhere to be
 * that is visibly not with the everyday controls.
 */
function SettingsGroup({
  title,
  id,
  children,
}: {
  title: string
  id?: string
  children: ReactNode
}) {
  return (
    <section id={id} className="flex scroll-mt-20 flex-col gap-3">
      <div className="flex items-center gap-3">
        <h2 className="text-[0.65rem] font-semibold tracking-[0.24em] text-ink-mute uppercase">
          {title}
        </h2>
        {/* the rule carries the eye across the width so the label reads as a
            band heading rather than another card's title */}
        <span aria-hidden className="h-px flex-1 bg-line" />
      </div>
      {children}
    </section>
  )
}

/**
 * A card that goes somewhere, with the WHOLE card as the target.
 *
 * These used to be a plain card containing a short "Manage envelopes →" text
 * link, which put a ~20 px tap target inside a ~100 px box that looked
 * pressable. On a phone that is a miss waiting to happen, and it is the most
 * common reason to open this screen at all.
 */
function NavCard({ to, title }: { to: string; title: string }) {
  return (
    <Link
      to={to}
      className="card card-interactive press flex flex-col p-4 no-underline focus-visible:outline-2"
    >
      <span className="flex items-center justify-between gap-2">
        <h3 className="font-display text-[0.6875rem] leading-relaxed text-ink">{title}</h3>
        <span aria-hidden className="text-accent">
          →
        </span>
      </span>
    </Link>
  )
}

/**
 * The permanent door to opening balances.
 *
 * Home's card is an offer that expires (lib/onboarding.ts) — it has to, or a
 * prompt to "start from the truth" sits forever on the screen you read ten times
 * a day, telling you to begin something your envelopes plainly already hold. It
 * can only expire safely because of this card: the last time that prompt was
 * allowed to close itself, the sheet behind it became unreachable from anywhere
 * in the app, and the number the whole ledger is built around went with it.
 *
 * A button rather than a NavCard because the sheet has no route of its own, and
 * shaped like one because it belongs in the same tiled row.
 */
function OpeningBalancesCard() {
  const { version } = useLedger()
  const [envelopes, setEnvelopes] = useState<Envelope[]>([])
  const [recorded, setRecorded] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let active = true
    void Promise.all([fetchEnvelopes(), hasOpeningBalances()])
      .then(([envs, done]) => {
        if (!active) return
        setEnvelopes(envs)
        setRecorded(done)
      })
      // Local Dexie reads; a failure here costs a card's subtitle, not money,
      // and a toast for it would fire behind whatever the user came here to do.
      .catch(() => {})
    return () => {
      active = false
    }
  }, [version])

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="card card-interactive press flex flex-col p-4 text-left"
      >
        <span className="flex items-center justify-between gap-2">
          <h3 className="font-display text-[0.6875rem] leading-relaxed text-ink">
            Opening balances
          </h3>
          <span aria-hidden className="text-accent">
            →
          </span>
        </span>
        <span className="mt-1 text-sm text-ink-soft">
          {recorded
            ? 'Recorded. Add another account or correct a balance.'
            : 'Records starting amounts as adjustments.'}
        </span>
      </button>
      {/* mounted only while open, so each visit starts with empty inputs */}
      {open && (
        <OpeningBalancesSheet
          open
          envelopes={envelopes}
          alreadyRecorded={recorded}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

/**
 * Escape hatch for a jammed outbox (ROADMAP 6.4).
 *
 * The queue is strict FIFO on purpose — a void must never overtake the insert
 * it targets — so an op the server permanently rejects blocks every write
 * behind it forever, and the sync pill's cheerful "will retry" is a lie. The
 * only previous exit was logging out, which discards the entire queue. This
 * shows the one op at fault and lets it be dropped deliberately. Silent when
 * nothing is stuck, which is almost always.
 */
function StuckWrites() {
  const { bump } = useLedger()
  const snap = useSyncExternalStore(subscribeSync, getSyncSnapshot, getSyncSnapshot)
  const toast = useToast()
  const [row, setRow] = useState<OutboxRow | null>(null)
  const [confirming, setConfirming] = useState(false)

  useEffect(() => {
    let active = true
    stuckOutboxRow()
      .then((found) => {
        if (active) setRow(found ?? null)
      })
      .catch(() => {
        if (active) setRow(null)
      })
    return () => {
      active = false
    }
  }, [snap.pending, snap.lastError, snap.syncing])

  if (!row?.seq) return null

  async function discard(seq: number) {
    try {
      await discardOutboxRow(seq)
      bump()
      setRow(null)
      setConfirming(false)
      toast.show('Discarded — the queue can move again')
      kickSync()
    } catch (err) {
      toast.show(errorMessage(err, 'discard the queued change'), 'error')
    }
  }

  return (
    <section className="card border-neg/40 p-4">
      <h2 className="font-display text-[0.6875rem] leading-relaxed text-neg">A write is stuck</h2>
      <p className="mt-1 text-sm text-ink-soft">
        {describeOp(row.payload)} {snap.pending > 1 ? `(and ${snap.pending - 1} behind it) ` : ''}
        {row.attempts === 1 ? 'has failed once' : `has failed ${row.attempts} times`}. Nothing else
        can sync until this one goes through, so the rest of the queue is waiting on it.
      </p>
      {row.last_error && (
        <pre className="mt-2 overflow-x-auto rounded-lg border border-line bg-base p-2 text-xs text-ink-mute">
          {persistedErrorMessage(row.last_error)}
        </pre>
      )}
      <p className="mt-2 text-xs text-ink-mute">
        Queued {new Date(row.created_at).toLocaleString()}. Discarding removes it from this device
        queue. A financial draft is retained in History and its tentative balance is rolled back.
        Sync checks the server after discarding.
      </p>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => kickSync()}
          className="rounded-xl border border-line px-3 py-2 text-sm font-medium text-accent"
        >
          Retry now
        </button>
        {confirming ? (
          <button
            type="button"
            onClick={() => void discard(row.seq!)}
            className="rounded-xl bg-neg/20 px-3 py-2 text-sm font-semibold text-neg"
          >
            Really discard it?
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="rounded-xl border border-line px-3 py-2 text-sm text-neg"
          >
            Discard
          </button>
        )}
      </div>
    </section>
  )
}

/** centavos → the text a money target input starts with. */
const centavosToInput = (centavos: number | null): string =>
  centavos === null ? '' : centavosToAmountText(centavos)

/**
 * One money-target field.
 *
 * Its own component because `useAmountField` is a hook and there are two of
 * these, rendered from a `.map` — calling a hook inside that loop is exactly
 * what the rules-of-hooks lint exists to stop.
 *
 * The field used to be rewritten through `toFixed(2)` on every keystroke, so
 * typing `4` became `4.00` with the caret parked after the centavos. Since the
 * centavos were then full, the next digit had nowhere to go and was dropped —
 * the same dead end §17.9 removed from the add sheet, one screen over. The text
 * is now left as typed and only rewritten when it has to be: when the value
 * exceeds what is actually in the tin.
 */
function MoneyTargetInput({
  bucket,
  value,
  liveCentavos,
  maxCentavos,
  onChange,
  onClear,
}: {
  bucket: 'online' | 'reallife'
  value: string
  liveCentavos: number
  maxCentavos: number
  onChange: (text: string, centavos: number | null) => void
  onClear: () => void
}) {
  const { ref, handleChange } = useAmountField({
    onChange: (text) => onChange(text, parseAmountToCentavos(text)),
    // The FIELD gets the clamped value too (§15.6). It used to keep the raw text
    // while only the saved snapshot was capped, so typing ₱50,000 against a
    // ₱3,000 balance left the input reading 50,000 and silently stored 3,000 —
    // the screen and the storage disagreeing about the number you are looking
    // at. A half-typed value ("12.") has no parse yet and is left alone.
    normalize: (text) => {
      const parsed = parseAmountToCentavos(text)
      if (parsed === null || parsed <= maxCentavos) return text
      return centavosToAmountText(clampMoneyAmountToMax(parsed, maxCentavos))
    },
  })

  const centavos = parseAmountToCentavos(value)
  const delta = centavos === null ? null : liveCentavos - centavos

  return (
    <label className="rounded-2xl border border-line bg-base/50 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[0.65rem] font-semibold tracking-[0.24em] text-ink-mute uppercase">
          {getMoneyBucketLabel(bucket)}
        </span>
        <span className="text-[0.65rem] tracking-[0.24em] text-ink-soft uppercase">
          live {formatPHP(liveCentavos)}
        </span>
      </div>
      <div className="mt-2 flex items-center gap-2 rounded-xl border border-line/70 bg-base/40 px-2.5 py-2">
        <span className="text-[0.65rem] tracking-[0.24em] text-ink-soft uppercase">₱</span>
        {/* The phone's own keyboard, like the add sheet — this used to carry
            `inputMode="none"` for a pad that has been removed (§17.9). */}
        <input
          ref={ref}
          type="text"
          inputMode="decimal"
          enterKeyHint="done"
          autoComplete="off"
          aria-label={`${getMoneyBucketLabel(bucket)} target in pesos`}
          value={value}
          onChange={(e) => handleChange(e.target)}
          className="w-full border-0 bg-transparent p-0 text-lg font-semibold tabular-nums text-ink outline-none"
          placeholder={AMOUNT_PLACEHOLDER}
        />
        <button
          type="button"
          onClick={onClear}
          className="text-[0.65rem] font-semibold tracking-[0.24em] text-ink-soft uppercase"
        >
          clear
        </button>
      </div>
      <p className="mt-2 text-xs text-ink-soft">
        {centavos === null
          ? 'Using ledger balance.'
          : delta === 0
            ? 'Matches ledger balance.'
            : (delta ?? 0) > 0
              ? `${formatPHP(delta ?? 0)} below what the ledger says.`
              : `${formatPHP(Math.abs(delta ?? 0))} above what the ledger says.`}
      </p>
    </label>
  )
}

/**
 * Saved targets for the two money buckets, next to what the ledger actually says.
 *
 * A "target" here is explicitly NOT a measurement — it is the user asserting how
 * their money is split when the ledger cannot know, and Home now labels it as
 * such. Which it did not before: Home passed `useSnapshot: false` everywhere, so
 * this whole panel wrote to a key nothing read.
 */
function MoneySummarySection() {
  const now = useReportingClock()
  const [checking, setChecking] = useState(false)
  const toast = useToast()
  const { version } = useLedger()
  const [lastChecks, setLastChecks] = useState<Record<string, string>>({})
  const [snapshot, setSnapshot] = useState<MoneyTypeSnapshot>(readMoneyTypeSnapshot)
  const [readState, setReadState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [retry, setRetry] = useState(0)
  const [live, setLive] = useState<MoneyTypeTotals>(emptyMoneyTypeTotals)
  const [inputValues, setInputValues] = useState<Record<'online' | 'reallife', string>>(() => {
    const initial = readMoneyTypeSnapshot()
    return {
      online: centavosToInput(initial.online),
      reallife: centavosToInput(initial.reallife),
    }
  })

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const [rows, financial] = await Promise.all([
          fetchAllEntriesNewestFirst(),
          financialRecords(),
        ])
        if (!active) return
        // ONE source for every figure in this panel. It used to take the per-
        // bucket numbers from the entry rows and the total from `fetchBalances`,
        // and those two disagreed by construction — the summariser counted voided
        // rows and the balances view did not — so "you are ₱X over your target"
        // could be arithmetic on two different ledgers.
        setLive(
          summarizeMoneyTypeTotals(
            rows.filter((r) => Date.parse(r.occurred_at) <= Math.max(now.getTime(), Date.now())),
          ),
        )
        const checks: Record<string, string> = {}
        for (const event of financial.audit)
          if (
            event.action === 'reconcile' &&
            typeof event.details.account === 'string' &&
            typeof event.details.as_of === 'string' &&
            (!checks[event.details.account] || event.details.as_of > checks[event.details.account])
          )
            checks[event.details.account] = event.details.as_of
        setLastChecks(checks)
        setReadState('ready')
      } catch {
        if (active) setReadState('failed')
      }
    })()

    return () => {
      active = false
    }
  }, [version, now, retry])
  if (readState !== 'ready')
    return (
      <section className="card p-4" role="status">
        {readState === 'loading' ? (
          'Loading account balances…'
        ) : (
          <>
            Account balances unavailable.{' '}
            <button
              onClick={() => {
                setReadState('loading')
                setRetry((n) => n + 1)
              }}
            >
              Retry
            </button>
          </>
        )}
      </section>
    )

  const liveTotal = live.online + live.reallife + live.untagged

  /** What this bucket may hold: the tin, less whatever the other one claims. */
  const maxFor = (key: 'online' | 'reallife') =>
    Math.max(0, liveTotal - (snapshot[key === 'online' ? 'reallife' : 'online'] ?? 0))

  function updateValue(key: 'online' | 'reallife', text: string, centavos: number | null) {
    setInputValues((current) => ({ ...current, [key]: text }))
    setSnapshot((current) => ({ ...current, [key]: centavos }))
  }

  function clearValue(key: 'online' | 'reallife') {
    setInputValues((current) => ({ ...current, [key]: '' }))
    setSnapshot((current) => ({ ...current, [key]: null }))
  }

  function save() {
    writeMoneyTypeSnapshot(snapshot)
    window.dispatchEvent(new Event(MONEY_TYPE_UPDATED_EVENT))
    toast.show('Balance targets saved. Your recorded balances are unchanged.')
  }

  // Untagged is live-only and has no input: it is the residual the ledger
  // reports, not a bucket to aim at. Overriding it would let the one number that
  // proves the other two add up be edited into agreeing with them.
  const targetTotal = (snapshot.online ?? live.online) + (snapshot.reallife ?? live.reallife)
  const totalDelta = liveTotal - (targetTotal + live.untagged)

  return (
    <section id="current-money" className="card p-4">
      <h3 className="font-display text-[0.6875rem] leading-relaxed">Current money</h3>
      <button
        type="button"
        onClick={() => setChecking(true)}
        className="press mt-3 rounded border border-line p-3 text-accent"
      >
        Check balance
      </button>
      {checking && <ReconciliationSheet onClose={() => setChecking(false)} />}
      <p className="mt-2 text-xs text-ink-mute">
        Last checked: Cash{' '}
        {lastChecks.reallife ? manilaDayKey(new Date(lastChecks.reallife)) : 'never'} · Online{' '}
        {lastChecks.online ? manilaDayKey(new Date(lastChecks.online)) : 'never'}
      </p>
      <p className="mt-1 mb-3 text-sm text-ink-soft">Saved targets don’t change your balance.</p>
      <div className="mb-3 rounded-2xl border border-line/70 bg-base/50 p-3">
        <p className="text-[0.65rem] font-semibold uppercase tracking-[0.24em] text-ink-mute">
          Total balance
        </p>
        <p className="mt-1 text-lg font-semibold text-ink tabular-nums">{formatPHP(liveTotal)}</p>
        <p className="mt-2 text-xs text-ink-soft">
          {snapshot.online === null && snapshot.reallife === null
            ? 'No targets set. Showing your recorded balances.'
            : totalDelta === 0
              ? 'Your saved targets add up to your current balance.'
              : totalDelta > 0
                ? `${formatPHP(totalDelta)} of your balance is not covered by these targets.`
                : `Your targets are ${formatPHP(Math.abs(totalDelta))} more than you actually have.`}
        </p>
        {live.untagged !== 0 && (
          <p className="mt-1.5 text-xs text-ink-mute tabular-nums">
            {formatPHP(live.untagged)} is untagged — entries saved without a money type. That figure
            is the ledger's, not a target, so it is not editable here.
          </p>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {(['online', 'reallife'] as const).map((key) => (
          <MoneyTargetInput
            key={key}
            bucket={key}
            value={inputValues[key]}
            liveCentavos={live[key]}
            maxCentavos={maxFor(key)}
            onChange={(text, centavos) => updateValue(key, text, centavos)}
            onClear={() => clearValue(key)}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={save}
        disabled={Object.values(inputValues).some(
          (v) => v.trim() !== '' && parseAmountToCentavos(v) === null,
        )}
        className="mt-3 rounded-xl bg-accent px-3 py-2.5 font-semibold text-on-accent"
      >
        Save balance targets
      </button>
    </section>
  )
}

/**
 * The other half of Export.
 *
 * An export nothing can read back is a file, not a backup — it proves what
 * happened and restores none of it. This reads one in.
 *
 * Two-stage on purpose: picking a file only ever builds a PLAN and shows it.
 * Nothing is written until the count on the button is the count you agreed to.
 * A restore is bulk money movement, and the one thing it must never be is a
 * single tap away from a file picker.
 */
function RestoreSection({ onChecked }: { onChecked: (summary: string | null) => void }) {
  const toast = useToast()
  const { bump } = useLedger()
  const fileInput = useRef<HTMLInputElement>(null)
  const [plan, setPlan] = useState<RestorePlan | null>(null)
  const source = useRef<ReturnType<typeof parseBundle> | null>(null)
  const choices = useRef<Record<string, string>>({})
  const [fileName, setFileName] = useState('')
  const [busy, setBusy] = useState<'reading' | 'writing' | null>(null)

  function reset() {
    setPlan(null)
    setFileName('')
    if (fileInput.current) fileInput.current.value = ''
  }

  function reviewPlan(plan: RestorePlan) {
    setPlan(plan)
    const date = plan.exportedAt && Date.parse(plan.exportedAt)
    onChecked(
      !isBlocked(plan) && date && Number.isFinite(date)
        ? 'Checked file exported ' +
            new Date(date).toLocaleString() +
            ' · ' +
            plan.rows.length +
            ' entries, ' +
            (plan.obligations?.length ?? 0) +
            ' obligations, ' +
            (plan.audit?.length ?? 0) +
            ' history records. Later activity, legacy recurring templates and unresolved drafts are excluded.'
        : null,
    )
  }
  async function onPick(file: File) {
    onChecked(null)
    setBusy('reading')
    try {
      const bundle = parseBundle(await file.text())
      source.current = bundle
      choices.current = {}
      reviewPlan(await planRestoreFromBundle(bundle))
      setFileName(file.name)
    } catch (err) {
      reset()
      toast.show(errorMessage(err, 'read the backup'), 'error')
    } finally {
      setBusy(null)
    }
  }

  async function confirm(ready: RestorePlan) {
    setBusy('writing')
    try {
      await applyRestore(ready)
      bump()
      reset()
      toast.show(`Restored ${ready.newCount} records — syncing them up now`)
    } catch (err) {
      toast.show(errorMessage(err, 'restore the backup'), 'error')
    } finally {
      setBusy(null)
    }
  }

  const blocked = plan !== null && isBlocked(plan)

  return (
    <section className="card p-4">
      <h3 className="font-display text-[0.6875rem] leading-relaxed">Restore from a backup</h3>
      <p className="mt-1 mb-3 text-sm text-ink-soft">
        Read a <code className="text-ink">tin-export-….json</code> back in. Entries, linked
        financial records, subscriptions, installment plans, budget plans and goals — envelopes,
        categories and your 70/20/10 split are matched by name, never overwritten. Re-reading the
        same file changes nothing, so it is safe to retry.
      </p>

      {plan === null ? (
        <label className="press inline-block cursor-pointer rounded-xl border border-line px-3 py-2.5 font-semibold text-ink">
          {busy === 'reading' ? 'Reading…' : 'Choose a JSON backup'}
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void onPick(file)
            }}
          />
        </label>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="rounded-xl border border-line bg-base/60 px-3 py-2.5 text-sm">
            <p className="truncate font-medium text-ink">{fileName}</p>
            <p>
              File read locally · exported{' '}
              {plan.exportedAt && Number.isFinite(Date.parse(plan.exportedAt))
                ? new Date(plan.exportedAt).toLocaleString()
                : 'on an unknown date'}
            </p>
            <p>
              {plan.obligations?.length ?? 0} obligations · {plan.audit?.length ?? 0} history and
              plan records. Legacy recurring templates and unresolved drafts are excluded.
            </p>
            {plan.ambiguous?.map((a) => (
              <label key={a.source}>
                Choose a match for {a.name}
                <select
                  defaultValue=""
                  disabled={!!busy}
                  onChange={async (e) => {
                    choices.current[a.source] = e.target.value
                    setBusy('reading')
                    try {
                      reviewPlan(await planRestoreFromBundle(source.current!, choices.current))
                    } catch (err) {
                      reset()
                      toast.show(errorMessage(err, 'map backup'), 'error')
                    } finally {
                      setBusy(null)
                    }
                  }}
                >
                  <option value="" disabled>
                    Select one
                  </option>
                  {a.options.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name} · {o.id}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            {plan.conflicts?.map((id) => (
              <p key={id}>Conflict · {id} differs from this ledger. Nothing will be overwritten.</p>
            ))}
            <p className="mt-1 text-ink-soft tabular-nums">
              {plan.rows.length} ledger rows in {plan.groupCount} entries
            </p>
            <p className="mt-0.5 text-xs text-ink-mute tabular-nums">
              {plan.newCount} new · {plan.alreadyPresent} already here
              {plan.voids.length > 0 && ` · ${plan.voids.length} voided`}
            </p>
          </div>

          {(plan.missingEnvelopes.length > 0 || plan.missingCategories.length > 0) && (
            <div className="rounded-xl border border-neg/40 bg-neg/10 px-3 py-2.5 text-sm">
              {/* Refused UP FRONT and named, rather than let through to fail in
                  the outbox. The queue is strict FIFO, so a row the server
                  rejects on a foreign key stops every write behind it until
                  someone finds the Discard button in "A write is stuck". */}
              <p className="font-semibold text-neg">Nowhere to put some of this</p>
              <p className="mt-1 text-ink-soft">
                Create these in{' '}
                <Link to="/envelopes" className="text-accent">
                  Envelopes &amp; categories
                </Link>{' '}
                first, spelled the same way, then pick the file again:
              </p>
              <ul className="mt-2 list-inside list-disc text-ink-soft">
                {plan.missingEnvelopes.map((name) => (
                  <li key={`env-${name}`}>envelope “{name}”</li>
                ))}
                {plan.missingCategories.map((name) => (
                  <li key={`cat-${name}`}>category “{name}”</li>
                ))}
              </ul>
            </div>
          )}

          {!blocked && plan.newCount === 0 && (
            <p className="text-sm text-ink-soft">
              Every entry in this file is already on your ledger — there is nothing to restore.
            </p>
          )}

          <div className="flex gap-2">
            {/* Disabled, not merely unhelpful, when nothing is new: the line
                above already says there is nothing to restore, and a button
                offering to restore 38 entries beside it makes the panel say two
                different things about the same file. */}
            <button
              type="button"
              disabled={blocked || busy !== null || plan.newCount === 0}
              onClick={() => void confirm(plan)}
              className="press flex-1 rounded-xl bg-accent px-3 py-2.5 font-semibold text-on-accent disabled:opacity-40"
            >
              {busy === 'writing'
                ? 'Restoring…'
                : plan.newCount === 0
                  ? 'Nothing new to restore'
                  : `Restore ${plan.newCount} records`}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={reset}
              className="press rounded-xl border border-line px-3 py-2.5 text-ink-soft disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

/** Tell the person when this device holds records that no account claims. */
function UnownedRecordsNotice() {
  const [count, setCount] = useState(0)
  useEffect(() => {
    let active = true
    unownedRecordCount()
      .then((found) => {
        if (active) setCount(found)
      })
      // A store that cannot be read is left alone, the same as before.
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])
  if (count === 0) return null
  return (
    <section className="card p-4" aria-label="Older records on this device">
      <h3 className="font-semibold">
        {count} older {count === 1 ? 'record is' : 'records are'} stored on this device
      </h3>
      <p className="mt-1 text-sm text-ink-soft">
        An early version of Tin saved them without noting whose they are. They are not in your
        balances and were not sent anywhere. To keep them, do not clear this browser’s data.
      </p>
    </section>
  )
}

/**
 * Erase every trace of this account's data and hand back a first-run app.
 *
 * The ceremony here is not decoration. This is the only control in Tin that
 * destroys money history, the ledger is otherwise append-only by law (§1 rule
 * 3), and there is no undo anywhere in the stack — so the panel is built to be
 * hard to trigger by accident and impossible to trigger without understanding:
 * collapsed behind a button, itemised with the real counts, explicit about what
 * survives, offering the backup on the spot, and gated on typing a word.
 *
 * The backup button is the part that matters most. "Export first" as a sentence
 * is advice; a button that downloads the JSON without leaving the flow is the
 * difference between a recoverable mistake and a permanent one.
 */
function DangerZone({
  onBackup,
  backupBusy,
  lastExport,
  checkedFile,
}: {
  onBackup: () => void | Promise<void>
  backupBusy: boolean
  lastExport: string | null
  checkedFile: string | null
}) {
  const { session } = useSession()
  const { version, bump } = useLedger()
  const toast = useToast()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [counts, setCounts] = useState<LocalRowCounts | null>(null)
  const [pending, setPending] = useState(0)

  // Only once the panel is open: neither number is worth a read on a screen the
  // user came to for something else, and both must be fresh when it opens
  // rather than fresh from whenever Settings mounted.
  useEffect(() => {
    if (!open) return
    let active = true
    void Promise.all([localRowCounts(), outboxCount()])
      .then(([rows, queued]) => {
        if (!active) return
        setCounts(rows)
        setPending(queued)
      })
      .catch(() => {
        if (active) setCounts(null)
      })
    return () => {
      active = false
    }
  }, [open, version])

  function close() {
    setOpen(false)
    setTyped('')
  }

  async function run() {
    if (!session) return
    setBusy(true)
    try {
      const summary = await resetAccount(session.user.id)
      bump()
      close()
      toast.show(`${describeResetSummary(summary)} You're back to the starter envelopes.`)
      // Home, not this screen. What follows a reset is an empty tin asking for
      // opening balances, and leaving the user parked next to the form that
      // just erased everything invites a second look at a button there is now
      // nothing left for.
      void navigate('/')
    } catch (err) {
      toast.show(errorMessage(err, 'reset the account'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const armed = isResetConfirmed(typed)

  return (
    <section className="card border-neg/40 p-4">
      <h3 className="font-display text-[0.6875rem] leading-relaxed text-neg">Erase everything</h3>
      <p className="mt-1 text-sm text-ink-soft">
        Delete every entry, envelope, category, recurring template, subscription, installment plan,
        budget plan and goal on this account and start over as if it were new. This cannot be undone
        — not by Tin, and not by anyone else.
      </p>

      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="press mt-3 rounded-xl border border-neg/50 px-3 py-2.5 text-sm font-semibold text-neg"
        >
          Reset this account…
        </button>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          <div className="rounded-xl border border-neg/40 bg-neg/10 px-3 py-2.5 text-sm">
            <p className="font-semibold text-neg">What gets deleted</p>
            <ul className="mt-1 list-inside list-disc text-ink-soft tabular-nums">
              <li>
                {counts ? `${counts.entries} ledger rows` : 'every ledger row'} — income, expenses,
                transfers, opening balances, voided entries and all
              </li>
              <li>
                {counts ? `${counts.envelopes} envelopes` : 'your envelopes'} and{' '}
                {counts ? `${counts.categories} categories` : 'categories'}, back to the starter set
              </li>
              <li>every recurring template, subscription and installment plan</li>
              <li>
                your streak, {counts ? `${counts.checkIns} check-in days` : 'check-in days'} and any
                repair saves
              </li>
              <li>
                {counts
                  ? `${counts.obligations} repayment records and ${counts.audit} audit events`
                  : 'repayment records and financial audit events'}
              </li>
              <li>
                the saved online/cash targets, week preference, balance reminders and your last JSON
                download request date
              </li>
            </ul>
          </div>

          <div className="rounded-xl border border-line bg-base/60 px-3 py-2.5 text-sm">
            <p className="font-medium text-ink">What stays</p>
            <p className="mt-1 text-ink-soft">
              Your login, password and two-factor setup are untouched — you stay signed in on every
              device. This resets the data, it does not close the account.
            </p>
            <p className="mt-2 text-ink-mute">
              Offline devices can show the previous ledger until they reconnect. Unsent changes from
              that ledger are isolated for manual recovery in Settings. Export drafts before signing
              out.
            </p>
          </div>

          {/* The nudge is sized to how bad the situation is. Never having
              exported is a different problem from having exported last week,
              and one warning shown at the same weight for both teaches people
              to ignore it. */}
          <div
            className={`rounded-xl border px-3 py-2.5 text-sm ${
              lastExport === null
                ? 'border-accent/50 bg-raised text-accent'
                : 'border-line text-ink-soft'
            }`}
          >
            <p>
              {lastExport === null
                ? 'No JSON download recorded here. Check a saved file before resetting.'
                : `Last JSON download requested ${new Date(lastExport).toLocaleDateString()}. Verify the saved file in Restore before resetting.`}
            </p>
            <p>
              {checkedFile ??
                'No compatible file checked in this session. Open your JSON file in Restore to check it.'}
            </p>
            <button
              type="button"
              disabled={backupBusy || busy}
              onClick={() => void onBackup()}
              className="press mt-2 rounded-xl border border-line px-3 py-2 text-sm font-semibold text-ink disabled:opacity-50"
            >
              {backupBusy ? 'Exporting…' : 'Download a JSON backup first'}
            </button>
          </div>

          {pending > 0 && (
            <p className="rounded-xl border border-neg/40 px-3 py-2.5 text-sm text-ink-soft">
              {pending} write{pending === 1 ? '' : 's'} on this device{' '}
              {pending === 1 ? 'has' : 'have'} not reached the server yet. After reset, use Export
              recovery drafts to review these changes.
            </p>
          )}

          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-ink-soft">
              Type <span className="font-semibold text-ink">{RESET_CONFIRM_PHRASE}</span> to confirm
            </span>
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              aria-label={`Type ${RESET_CONFIRM_PHRASE} to confirm`}
              className="w-full rounded-xl border border-line bg-base px-3 py-2.5 tracking-[0.3em] text-ink outline-none focus:border-neg"
            />
          </label>

          <div className="flex gap-2">
            <button
              type="button"
              disabled={!armed || busy}
              onClick={() => void run()}
              className="press flex-1 rounded-xl bg-neg/20 px-3 py-2.5 font-semibold text-neg disabled:opacity-40"
            >
              {busy ? 'Erasing…' : 'Erase everything'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={close}
              className="press rounded-xl border border-line px-3 py-2.5 text-ink-soft disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  )
}

export function Settings() {
  const { hash } = useLocation()
  useEffect(() => {
    if (hash === '#appearance' || hash === '#current-money')
      document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' })
  }, [hash])
  const weekStart = useWeekStart()
  const { session } = useSession()
  const toast = useToast()
  const [busy, setBusy] = useState<'json' | 'csv' | null>(null)
  const [lastExport, setLastExport] = useState<string | null>(() => getLastExport())
  const [checkedFile, setCheckedFile] = useState<string | null>(null)
  const reminder = exportReminderStatus(lastExport, new Date())

  async function exportAs(kind: 'json' | 'csv') {
    setBusy(kind)
    try {
      const { entries, envelopes, categories, obligations, audit } = await readBackupSnapshot()
      const day = manilaDayKey(new Date())
      if (kind === 'json') {
        downloadFile(
          `tin-export-${day}.json`,
          entriesToJson(entries, envelopes, categories, { obligations, audit }),
          'application/json',
        )
      } else {
        const maps = {
          envelopeNames: new Map(envelopes.map((e) => [e.id as string, e.name as string])),
          categoryNames: new Map(categories.map((c) => [c.id as string, c.name as string])),
        }
        downloadFile(
          `tin-export-${day}.csv`,
          entriesToCsv(entries, maps, manilaDayKey, audit),
          'text/csv',
        )
      }
      if (kind === 'json') recordExport()
      setLastExport(getLastExport())
      toast.show(`Download requested for ${entries.length} entries. Check the saved file.`)
    } catch (err) {
      toast.show(errorMessage(err, 'export the backup'), 'error')
    } finally {
      setBusy(null)
    }
  }

  async function logout() {
    // ROADMAP 6.6: unsynced writes die with the wipe — never silently
    try {
      const db = await localDb()
      const pending =
        (await outboxCount()) +
        (await db.recovery.count()) +
        (await db.financialJournal.where('status').equals('conflict').count())
      if (pending > 0) {
        const ok = window.confirm(
          `${pending} write${pending === 1 ? '' : 's'} or recovery drafts remain. Cancel to sync or export drafts in Settings. ` +
            `Logging out deletes them from this device forever. Log out anyway?`,
        )
        if (!ok) return
      }
      await wipeLocalCaches()
      await supabase.auth.signOut()
    } catch (err) {
      // 7.4 audit: a failed wipe/sign-out must not fail silently — a half-wiped
      // session on a shared laptop is exactly what 6.6 exists to prevent
      toast.show(`Logout didn't finish cleanly: ${errorMessage(err, 'sign out')}`, 'error')
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col gap-7 px-6 py-8 md:max-w-3xl md:px-8 md:py-10">
      {/* The account identity is a subtitle rather than the card it used to be.
          It was a whole bordered box holding one line of text nobody came here
          to read — but it does answer "whose settings are these", which is worth
          a line at the top and not a card in the middle. */}
      <header>
        <h1 className="font-display text-[1rem] text-ink">Settings</h1>
        <p className="mt-1.5 text-sm text-ink-mute">
          <span className="text-ink-soft">{session?.user.email}</span>
        </p>
      </header>

      {/* Above every group and outside all of them: it is an alert, not a
          setting, and it is invisible unless something is actually wrong. */}
      <StuckWrites />

      {/* Order is by how often you come here for it, with the irreversible
          things last. Setup is the reason Settings gets opened; the danger zone
          is the reason it gets opened once. */}
      <SettingsGroup title="Budget & goals">
        <div className="settings-links grid gap-2 md:grid-cols-2">
          <NavCard to="/budget" title="Budget planning" />
          <NavCard to="/envelopes" title="Envelopes & categories" />
          <NavCard to="/goals" title="Goals & allocations" />
          <NavCard to="/recurring" title="Upcoming" />
        </div>
      </SettingsGroup>
      <SettingsGroup title="Appearance" id="appearance">
        <AppearanceSection />
      </SettingsGroup>

      <SettingsGroup title="Setup">
        <ReminderPreferencesPanel />
        <label className="card block p-4 text-sm">
          Week starts on
          <select
            aria-label="Week starts on"
            value={weekStart}
            onChange={(event) => {
              void saveWeekStart(event.target.value as 'monday' | 'sunday')
                .then(() => kickSync())
                .catch((error) => toast.show(errorMessage(error, 'save week preference'), 'error'))
            }}
            className="ml-3 rounded border border-line bg-base p-2"
          >
            <option value="monday">Monday</option>
            <option value="sunday">Sunday</option>
          </select>
          <span className="mt-2 block text-xs text-ink-mute">Manila time</span>
        </label>
        <div className="settings-links grid gap-2 md:grid-cols-2">
          <OpeningBalancesCard />
          <NavCard to="/import" title="Import a statement" />
          <NavCard to="/split" title="70/20/10 guide" />
        </div>
      </SettingsGroup>

      <SettingsGroup title="Money on hand">
        <MoneySummarySection />
      </SettingsGroup>

      <SettingsGroup title="Your data">
        <UnownedRecordsNotice />
        <section className="card p-4">
          <h3>Unsent changes and reset recovery</h3>
          <p>
            Review work isolated after a reset before entering it again. This private file is for
            manual recovery only.
          </p>
          <button
            className="underline"
            onClick={async () => {
              try {
                const db = await localDb()
                const data = await db.transaction('r', db.tables, async () => ({
                  isolated: await db.recovery.toArray(),
                  queue: await db.outbox.toArray(),
                  drafts: await db.financialJournal
                    .where('status')
                    .anyOf('pending', 'conflict')
                    .toArray(),
                }))
                downloadFile('tin-drafts.json', JSON.stringify(data, null, 2), 'application/json')
              } catch (err) {
                toast.show(errorMessage(err, 'export drafts'), 'error')
              }
            }}
          >
            Export recovery drafts
          </button>
        </section>
        <section className="card p-4">
          <h3 className="font-display text-[0.6875rem] leading-relaxed">Export ledger</h3>
          <p className="mt-1 mb-3 text-sm text-ink-soft">
            Includes voided entries. No automatic backups.
          </p>
          {reminder.due ? (
            <p className="mb-3 rounded-xl border border-accent/40 bg-raised px-3 py-2 text-sm text-accent">
              {reminder.message}
            </p>
          ) : (
            <p className="mb-3 text-xs text-ink-mute">{reminder.message}</p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => exportAs('json')}
              className="press flex-1 rounded-xl bg-accent px-3 py-2.5 font-semibold text-on-accent disabled:opacity-50"
            >
              {busy === 'json' ? 'Exporting…' : 'JSON (ledger)'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => exportAs('csv')}
              className="press flex-1 rounded-xl border border-line px-3 py-2.5 font-semibold text-ink disabled:opacity-50"
            >
              {busy === 'csv' ? 'Exporting…' : 'CSV (sheets)'}
            </button>
          </div>
        </section>

        <RestoreSection onChecked={setCheckedFile} />
      </SettingsGroup>

      <SettingsGroup title="Updates">
        <PatchNotesCard />
      </SettingsGroup>

      <SettingsGroup title="Account">
        <MfaSection />

        <section className="card p-4">
          <h3 className="font-display text-[0.6875rem] leading-relaxed">Log out</h3>
          <p className="mt-1 mb-3 text-sm text-ink-soft">
            Clears this device’s copy of your ledger.
          </p>
          <button
            type="button"
            onClick={logout}
            className="press rounded-xl border border-line px-3 py-2.5 text-sm font-semibold text-ink-soft"
          >
            Log out
          </button>
        </section>
      </SettingsGroup>

      <SettingsGroup title="Danger zone">
        <DangerZone
          onBackup={() => exportAs('json')}
          backupBusy={busy === 'json'}
          lastExport={lastExport}
          checkedFile={checkedFile}
        />
      </SettingsGroup>
    </main>
  )
}
