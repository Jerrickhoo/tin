import { personalKey } from '../../lib/local-keys'
import { SavingsTin, Wordmark } from '../../components/Tin'
import { SpendingChart } from './SpendingChart'
import { useSession } from '../auth/useSession'
import type { EntryRow } from '../../lib/groups'
import { AllowanceAmount } from '../budget/AllowanceAmount'
import { errorMessage } from '../../lib/errors'
import { ReminderHint } from '../recurring/Reminders'
import { useReportingClock, useWeekStart } from '../../lib/reporting-clock'
import { ReconciliationSheet } from '../entries/ReconciliationSheet'
import { manilaWeekStart } from '../../lib/dates'
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { Link, useNavigate } from 'react-router'
import { useAddSheet, useLedger, useToast } from '../../app-context'
import { buildEnvelopeCardFacts } from './envelope-card-facts'
import { entriesToJson } from '../../lib/export'
import { readBackupSnapshot } from '../../db/backup'
import { recordExport, getLastExport, exportReminderStatus } from '../../lib/exportReminder'
import {
  fetchEntriesBetween,
  hasAnyEntries,
  hasOpeningBalances,
  type Envelope,
} from '../../db/entries'
import { readCheckIns } from '../../db/dexie'
import { readStreakSaves, repairDay, undoRepair } from '../../db/streak'
import { allowancePerDay, spentTodayByEnvelope } from '../../lib/allowance'
import { envelopePace, paceReasonText, type EnvelopePace } from '../../lib/envelope-month'
import { daysRemainingInMonth, manilaDayKey, manilaHour, monthLabel } from '../../lib/dates'
import {
  computeStreak,
  loggingStrip,
  spentInRange,
  spentOnDay,
  STREAK_WINDOW_DAYS,
  type LoggedDay,
  type StreakState,
} from '../../lib/logging-streak'
import { formatPHP } from '../../lib/money'
import { DISMISSED_GAP_KEY, OPENING_SKIPPED_KEY } from '../../lib/local-keys'
import { readPaceChoices, savePaceChoice, showsPace } from '../../lib/pace-preference'
import { loggedDayCount, shouldOfferOpeningBalances } from '../../lib/onboarding'
import {
  emptyMoneyTypeTotals,
  MONEY_TYPE_UPDATED_EVENT,
  moneyTypeSummaryFromTotals,
  readMoneyTypeSnapshot,
  summarizeMoneyTypeTotals,
  type MoneyTypeSnapshot,
  type MoneyTypeTotals,
} from '../../lib/money-type'
import { OpeningBalancesSheet } from '../entries/OpeningBalancesSheet'
import { readBudgetSnapshot } from '../../db/budget'
import { balancesFromEntries } from '../../lib/balances'
import {
  envelopeAvailability,
  scheduleFor,
  selectedDays,
  type Availability,
} from '../../lib/budget'
import { billPaymentChains } from '../../lib/schedules'

interface Card extends Envelope {
  balanceCentavos: number
  availability?: Availability
  spendingDays?: number
  selectedSchedule?: boolean
  /** the days-left count was typed in, so it does not move with the calendar */
  manualDays?: boolean
}

const manilaDate = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  day: 'numeric',
  month: 'short',
})

/** Weekday of a day key, for naming the gap a save would repair. */
const gapDay = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  weekday: 'long',
})

/**
 * The gap the user has already said "let it go" about.
 *
 * Device-local and deliberately a SINGLE key rather than a set: only one gap is
 * ever offered at a time, and a newer one is a new decision that should be
 * asked about. That also means it needs no pruning — the next dismissal
 * overwrites the last, and a stale key simply never matches again.
 *
 * localStorage rather than the ledger, because this is a UI choice about a
 * prompt, not a fact about the money. Storage failures are swallowed the same
 * way lib/texture.ts swallows them: the dismissal then holds for the session
 * only, which is exactly the old behaviour.
 */
function readDismissedGap(): string | null {
  try {
    return localStorage.getItem(personalKey(DISMISSED_GAP_KEY))
  } catch {
    return null
  }
}

function writeDismissedGap(dayKey: string): void {
  try {
    localStorage.setItem(personalKey(DISMISSED_GAP_KEY), dayKey)
  } catch {
    /* private mode — the dismissal holds for this session and is forgotten */
  }
}

/**
 * Whether this device has been told to stop offering opening balances.
 *
 * Same storage argument as the gap dismissal above: it is a choice about a
 * prompt, not a fact about the money, so it does not belong in the ledger. The
 * offer expires on its own anyway (lib/onboarding.ts) — this is only the user
 * saying so sooner, and Settings keeps the door open either way.
 */
function readOpeningSkipped(): boolean {
  try {
    return localStorage.getItem(personalKey(OPENING_SKIPPED_KEY)) === '1'
  } catch {
    return false
  }
}

function writeOpeningSkipped(): void {
  try {
    localStorage.setItem(personalKey(OPENING_SKIPPED_KEY), '1')
  } catch {
    /* private mode — the skip holds for this session */
  }
}

export function Home() {
  const userId = useSession().session?.user.id
  const [checking, setChecking] = useState(false)
  const reportingNow = useReportingClock(),
    weekStart = useWeekStart()
  const reportingDay = manilaDayKey(reportingNow)
  const { version, bump } = useLedger()
  const toast = useToast()
  const addSheet = useAddSheet()
  const navigate = useNavigate()
  const [series, setSeries] = useState<{ rows: EntryRow[]; asOf: Date } | null>(null)
  const [selected, setSelected] = useState('')
  const [cards, setCards] = useState<Card[] | null>(null)
  // Two different emptinesses, and they gate different things. `empty` is a
  // ledger with nothing on it at all, which is the only state where the evening
  // nudge is noise. `needsOpening` is a ledger that has never been told what was
  // already in the tin, which can stay true forever — so gating the nudge on it
  // too would silently retire the nudge for anyone who skips onboarding.
  const [empty, setEmpty] = useState(false)
  const [needsOpening, setNeedsOpening] = useState(false)
  // Distinct days the ledger has entries on. The opening-balances offer is an
  // offer with a shelf life rather than a permanent card — see lib/onboarding.ts
  // for why it is days and not entries, and why it expires at all.
  const [loggedDays, setLoggedDays] = useState(0)
  const [openingSkipped, setOpeningSkipped] = useState(readOpeningSkipped)
  const [openingOpen, setOpeningOpen] = useState(false)
  // Balances cover every envelope; cards cover only the un-archived ones. The
  // difference is real money on the real ledger, so it belongs in the total
  // even though it has no card to sit on — otherwise archiving an envelope
  // makes its balance quietly disappear from the one number you check daily.
  const [offCardCentavos, setOffCardCentavos] = useState(0)
  const [strip, setStrip] = useState<LoggedDay[] | null>(null)
  const [todayCentavos, setTodayCentavos] = useState(0)
  // Calendar week-to-date; the separate rolling seven-day preset stays in History.
  const [weekCentavos, setWeekCentavos] = useState(0)
  const [spentToday, setSpentToday] = useState<Map<string, number>>(new Map())
  const [paces, setPaces] = useState<Map<string, EnvelopePace>>(new Map())
  const [streak, setStreak] = useState<StreakState | null>(null)
  // The money-type card is two independent inputs and they change on completely
  // different triggers: the ledger totals move when entries do, the saved targets
  // move when Settings is saved. They used to be collapsed into one derived state
  // slot, and the collapse is what broke both halves — the "targets changed"
  // listener recomputed the whole summary from an EMPTY row array, so saving in
  // Settings reset the Home card to ₱0.00 until something else forced a refetch.
  const [moneyTotals, setMoneyTotals] = useState<MoneyTypeTotals>(emptyMoneyTypeTotals)
  const [moneySnapshot, setMoneySnapshot] = useState<MoneyTypeSnapshot>(readMoneyTypeSnapshot)
  const [repairing, setRepairing] = useState(false)
  const [exportBusy, setExportBusy] = useState(false)
  // A failed read used to leave `cards` at null forever, which renders as the
  // loading state: a blinking cursor under "opening the tin…" on a screen that
  // had in fact given up. The toast that carried the error was gone in four
  // seconds and there was no way to try again short of reloading the app. This
  // holds the failure so the hero can say so, and `reload` is what the retry
  // button turns — separate from `version` so retrying costs no other screen a
  // refetch.
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    // Re-reads ONLY the saved targets. The ledger has not changed — Settings
    // wrote a device-local preference — so refetching it here would be wasted
    // work, and recomputing the totals from nothing (which is what this did) is
    // worse than wasted.
    const handleMoneyTypeUpdated = () => setMoneySnapshot(readMoneyTypeSnapshot())
    // Same-document events only; `storage` would be needed to follow another
    // tab, and a second tab editing your targets mid-glance is not a case worth
    // the extra listener.
    window.addEventListener(MONEY_TYPE_UPDATED_EVENT, handleMoneyTypeUpdated)
    return () => {
      window.removeEventListener(MONEY_TYPE_UPDATED_EVENT, handleMoneyTypeUpdated)
    }
  }, [])

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        // Widened from 8 days to ~13 months when the streak arrived: a run can
        // be arbitrarily long, and a window that clipped it would silently cap
        // the number. This is a Dexie read, so the extra rows cost no network
        // and one personal ledger-year is a few thousand of them at most. The
        // strip and today's spend keep taking their days out of the same
        // result rather than issuing a second query.
        const since = new Date(Date.now() - STREAK_WINDOW_DAYS * 86_400_000).toISOString()
        const until = new Date(Date.now() + 86_400_000).toISOString()
        const [budget, anyEntries, openingDone, recent, saves, checkIns] = await Promise.all([
          readBudgetSnapshot(),
          hasAnyEntries(),
          hasOpeningBalances(),
          fetchEntriesBetween(since, until),
          readStreakSaves(),
          readCheckIns(),
        ])
        if (!active) return
        const asOf = new Date(Math.max(reportingNow.getTime(), Date.now()))
        const { rows: allEntries, audit: budgetAudit } = budget
        const envs = budget.envelopes.filter((e) => !e.archived_at)
        const actualRows = allEntries.filter((r) => Date.parse(r.occurred_at) <= asOf.getTime())
        const balances = balancesFromEntries(
          budget.envelopes.map((e) => e.id),
          actualRows,
        )
        const posted = recent.filter((r) => Date.parse(r.occurred_at) <= asOf.getTime())
        // Shared by the daily allowance and the bar's mark, so both run on the
        // same days — including an envelope set to weekdays only.
        const schedules = new Map(
          envs.map((env) => {
            const config = scheduleFor(budgetAudit, env.id, reportingDay.slice(0, 7))
            const days = selectedDays(
              reportingDay.slice(0, 7),
              reportingDay,
              config.schedule,
              config.monthConfig,
            )
            return [env.id, { ...config, days }]
          }),
        )
        setSeries({ rows: posted, asOf })
        setError(null)
        setCards(
          envs.map((env) => {
            const availability = envelopeAvailability(allEntries, budgetAudit, env.id, asOf)
            const config = schedules.get(env.id)!
            return {
              ...env,
              balanceCentavos: balances.get(env.id) ?? 0,
              availability,
              spendingDays: config.days.remaining,
              manualDays: config.days.override,
              selectedSchedule:
                !!config.schedule &&
                (config.schedule.weekdays !== null ||
                  config.monthConfig?.remaining_days != null ||
                  !!config.monthConfig?.excluded.length ||
                  !!config.monthConfig?.extra.length),
            }
          }),
        )
        const onCard = new Set(envs.map((e) => e.id))
        let off = 0
        for (const [id, balance] of balances) if (!onCard.has(id)) off += balance
        setOffCardCentavos(off)
        setEmpty(!anyEntries)
        setNeedsOpening(!openingDone)
        // Fifth use of the same 13-month window, also free.
        setLoggedDays(loggedDayCount(recent))
        const todayKey = reportingDay
        setStrip(loggingStrip(recent, checkIns))
        setTodayCentavos(spentOnDay(posted, todayKey))
        // Sixth use of the same 13-month window, also free.
        setWeekCentavos(spentInRange(posted, manilaWeekStart(todayKey, weekStart), todayKey))
        // Same window, third use — the per-envelope daily allowance. Free.
        setSpentToday(spentTodayByEnvelope(posted, todayKey))
        // Fourth use, also free: each envelope's month so far. The wider window
        // is what lets it tell a spending envelope from an untouched one.
        const billChains = billPaymentChains(budgetAudit)
        setPaces(
          new Map(
            envs.map((env) => [
              env.id,
              envelopePace(
                posted,
                env.id,
                balances.get(env.id) ?? 0,
                todayKey,
                schedules.get(env.id)!.days,
                billChains,
              ),
            ]),
          ),
        )
        setStreak(computeStreak(recent, saves, checkIns))
        // Voided rows are excluded inside the summariser, so these three buckets
        // sum to exactly the balance the hero above is showing.
        setMoneyTotals(summarizeMoneyTypeTotals(actualRows))
      } catch (err) {
        // No toast: the hero carries this now, and a four-second toast beside a
        // permanent error card would say the same thing twice and then take
        // half of it away.
        if (active) setError(errorMessage(err, 'load Home'))
      }
    })()
    return () => {
      active = false
    }
    // The exhaustive-deps suppression that used to live here is gone: the only
    // thing it was covering for was `toast` in the catch, and the failure now
    // goes to state instead. Everything else the effect touches is a setter.
  }, [version, reload, reportingDay, reportingNow, weekStart])

  // NOT named `useSave`: the hooks lint rule keys on the `use` prefix, and a
  // "hook" called from an onClick is exactly what it exists to reject.
  async function spendSave(dayKey: string) {
    setRepairing(true)
    try {
      await repairDay(dayKey)
      // The undo migration 003 wrote its DELETE policy for. That policy exists
      // on this one table — the only one in the schema with it — and its stated
      // reason is that "the user must be able to take one back if they spend it
      // on the wrong day". Until this toast there was no way to. A save is
      // scarce and the prompt is one tap, so the moment it is spent is exactly
      // when a mis-tap gets noticed; the same Undo idiom AddSheet and the
      // recurring catch-up already use.
      toast.show('Day repaired — your streak is intact.', 'ok', {
        label: 'Undo',
        run: () => void giveSaveBack(dayKey),
      })
      bump() // re-reads the mirror syncNow just refreshed
    } catch (err) {
      toast.show(errorMessage(err, 'repair the activity streak'), 'error')
    } finally {
      setRepairing(false)
    }
  }

  async function giveSaveBack(dayKey: string) {
    try {
      await undoRepair(dayKey)
      toast.show('Save returned — that day is a gap again.', 'ok')
      bump()
    } catch (err) {
      toast.show(errorMessage(err, 'undo the streak repair'), 'error')
    }
  }

  async function exportNow() {
    if (exportBusy) return
    setExportBusy(true)
    try {
      const { entries, envelopes, categories, audit, obligations } = await readBackupSnapshot()
      const day = manilaDayKey(new Date())
      const blob = new Blob(
        [entriesToJson(entries, envelopes, categories, { audit, obligations })],
        {
          type: 'application/json',
        },
      )
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `tin-export-${day}.json`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
      recordExport()
      toast.show('JSON download requested. Check your saved file.')
    } catch (err) {
      toast.show(errorMessage(err, 'export the backup'), 'error')
    } finally {
      setExportBusy(false)
    }
  }

  const now = reportingNow
  const total = (cards ?? []).reduce((sum, c) => sum + c.balanceCentavos, 0) + offCardCentavos
  // The forward-looking half of the screen. Deliberately per envelope and never
  // summed into one "safe to spend" figure — see lib/allowance.ts: with no flag
  // marking which envelope is savings, an aggregate would quietly invite you to
  // spend the savings envelope.
  const daysLeft = daysRemainingInMonth(manilaDayKey(now))
  const focused =
    cards?.find((c) => c.id === selected) ??
    cards?.find((c) => c.selectedSchedule || paces.get(c.id)?.hasSpending) ??
    cards?.[0]
  const backupReminder = exportReminderStatus(getLastExport(), now)
  const offerOpening = shouldOfferOpeningBalances({
    hasOpeningBalances: !needsOpening,
    loggedDays,
    dismissed: openingSkipped,
  })

  const moneyTypeSummary = useMemo(
    () => moneyTypeSummaryFromTotals(moneyTotals, moneySnapshot, false),
    [moneyTotals, moneySnapshot],
  )
  // What the three lines add up to, versus what is actually in the tin. These
  // agree by construction while every line is live; a saved target is a number
  // the user asserted rather than one the ledger produced, so it can pull the sum
  // away from the balance — and when it does, the card has to say so instead of
  // quietly presenting a total that contradicts the hero.
  const moneySummedCentavos = moneyTypeSummary.reduce((sum, item) => sum + item.valueCentavos, 0)
  const moneyHasTargets = moneyTypeSummary.some((item) => item.fromSnapshot)
  const moneyDriftCentavos = moneySummedCentavos - total

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col gap-4 px-5 py-7 md:max-w-4xl md:gap-5 md:px-8 md:py-10">
      <header className="home-heading">
        <h1>
          <span className="sr-only">Tin</span>
          <Wordmark />
        </h1>
        <Link to="/calendar" className="calendar-button ml-auto" aria-label="Open calendar">
          {manilaDate.format(now)}
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            aria-hidden
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <rect x="3" y="5" width="18" height="16" rx="4" />
            <path d="M7 3v4m10-4v4M3 10h18M8 15h2m4 0h2" />
          </svg>
        </Link>
        <Link
          to="/settings"
          aria-label="Settings"
          className="flex size-11 items-center justify-center text-ink-soft md:hidden"
        >
          <svg
            aria-hidden
            width="22"
            height="22"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth="1.8"
            fill="none"
            strokeLinejoin="round"
          >
            <path d="m10 2-.6 2.4-2 .9-2.2-1.1-2 3.5 2 1.7v2.9l-2 1.8 2 3.5 2.2-.9 2 1.1L10 21h4l.6-3.2 2-1.1 2.2.9 2-3.5-2-1.8V9.4l2-1.7-2-3.5-2.2 1.1-2-.9L14 2Z" />
            <circle cx="12" cy="11.5" r="3.3" />
          </svg>
        </Link>
      </header>
      {focused && cards && !error && (
        <AllowanceCard
          card={focused}
          cards={cards}
          pace={paces.get(focused.id)}
          daysLeft={daysLeft}
          onSelect={setSelected}
          today={reportingDay}
          spent={spentToday.get(focused.id) ?? 0}
        />
      )}
      {!cards && !error && (
        <p role="status" className="py-12 text-center text-sm text-ink-soft">
          Loading your budget…
        </p>
      )}
      {cards && !error && (
        <>
          <ReminderHint />
          <details className="balance-details">
            <summary className="flex items-center gap-3">
              <span className="mr-auto">Total balance</span>
              <strong className={total < 0 ? 'text-neg' : ''}>{formatPHP(total)}</strong>
            </summary>
            <section className="money-snapshot" aria-label="All envelopes">
              <Link to="/history" state={{ from: reportingDay, to: reportingDay }}>
                <span>Net today</span>
                <strong>{formatPHP(todayCentavos)}</strong>
              </Link>
              <Link to="/history" state={{ period: 'this-week' }}>
                <span>Net this week</span>
                <strong>{formatPHP(weekCentavos)}</strong>
              </Link>
              <a href="#accounts" className="flex items-center text-sm text-accent">
                Accounts
              </a>
            </section>
            {offCardCentavos !== 0 && (
              <p className="mb-3 text-xs text-ink-mute">
                Includes {formatPHP(offCardCentavos)} in other envelopes.
              </p>
            )}
          </details>
          {!empty && series && (
            <SpendingChart key={userId} userId={userId} {...series} envelope={focused} />
          )}
        </>
      )}

      {error && (
        <section className="card border-neg/40 bg-neg/10 px-4 py-3.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-display text-[0.625rem] leading-relaxed text-neg">
                COULDN'T READ THE LEDGER
              </h2>
              <p className="mt-1.5 text-sm text-ink-soft">
                The tin hit a ledger problem. Your data is still safe on this device — try again in
                a moment.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setReload((n) => n + 1)}
              className="press shrink-0 rounded-xl bg-accent px-3.5 py-2.5 text-sm font-semibold text-on-accent"
            >
              Try again
            </button>
          </div>
          <div className="mt-3 rounded-xl border border-neg/20 bg-base/70 p-2.5">
            <p className="text-[0.65rem] font-semibold uppercase tracking-[0.24em] text-ink-mute">
              Details
            </p>
            <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words border-0 bg-transparent p-0 text-xs leading-relaxed text-ink-soft">
              {error}
            </pre>
          </div>
        </section>
      )}

      {/* The two habit prompts, outside the hero so neither ever pushes the
          balance off the first screen. At most one is shown: a repairable gap
          is a decision with a deadline, so it outranks the evening reminder,
          which is only ever a suggestion. */}
      {streak?.repair ? (
        <RepairPrompt
          // Keyed by the day, so "Let it go" dismisses THAT gap and not the
          // slot: if a different day later becomes repairable, the prompt is a
          // new component and comes back.
          key={streak.repair.dayKey}
          dayKey={streak.repair.dayKey}
          streakIfRepaired={streak.repair.streakIfRepaired}
          // The candidate's own month's budget, not this month's — see
          // RepairCandidate.savesRemaining.
          savesLeft={streak.repair.savesRemaining}
          inCurrentMonth={streak.repair.inCurrentMonth}
          busy={repairing}
          onRepair={() => spendSave(streak.repair!.dayKey)}
        />
      ) : (
        // Suppressed on a ledger with nothing on it: "spent anything you haven't
        // put in yet?" is a nudge about a habit that has not started, and it
        // stacked directly on the setup card below, giving a first-run evening
        // two competing calls to action.
        streak &&
        !streak.todayHasEntry &&
        !empty && <NoEntryYetBanner onAdd={() => addSheet.open()} />
      )}

      {/* An OFFER, not a permanent fixture. It retires once the ledger has been
          in real use for a few days — by then the envelopes already hold your
          information, and a card headed "START FROM THE TRUTH" is telling you to
          begin something you plainly have. Settings → Balances keeps the sheet
          reachable forever, which is what lets this expire safely: the reason it
          was made permanent in the first place was that closing it left the
          sheet with no door at all. */}
      {offerOpening && cards && !error && (
        <section className="flex items-center justify-between gap-2 border-y border-line">
          <button
            type="button"
            onClick={() => setOpeningOpen(true)}
            className="min-h-11 flex-1 text-left"
            aria-label="Record opening balances"
          >
            <p className="font-display text-[0.625rem] leading-relaxed text-accent">
              Set opening balances
            </p>
          </button>
          <button
            type="button"
            onClick={() => {
              writeOpeningSkipped()
              setOpeningSkipped(true)
            }}
            className="min-h-11 min-w-11 text-sm text-ink-mute"
          >
            Skip
          </button>
        </section>
      )}

      {empty && (
        <button
          type="button"
          onClick={() => addSheet.open()}
          className="press min-h-12 bg-accent font-semibold text-on-accent"
        >
          Add first entry
        </button>
      )}

      {cards && !error && !empty && backupReminder.due && (
        <section className="flex items-center justify-between gap-3 text-sm">
          <p className="text-ink-soft">
            {backupReminder.neverExported
              ? 'No JSON download recorded'
              : 'JSON download requested ' + backupReminder.daysSince + ' days ago'}
          </p>
          <button
            type="button"
            disabled={exportBusy}
            onClick={() => void exportNow()}
            className="min-h-11 text-accent disabled:opacity-50"
          >
            {exportBusy ? 'Exporting…' : 'Export now'}
          </button>
        </section>
      )}

      {/* Stacked on a phone; side by side on a desktop, where three envelopes
          in a 384px column is a lot of scrolling past a lot of empty room —
          and where seeing all three meters at once is the whole point. */}
      {cards && !error && (
        <>
          <div className="flex items-center justify-between">
            <h2 className="home-section-title text-lg font-semibold">Envelopes</h2>
            <Link className="py-3 text-sm text-accent" to="/budget">
              Budget
            </Link>
          </div>
          <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {cards.map((card) => (
              <EnvelopeCard
                key={card.id}
                card={card}
                pace={paces.get(card.id) ?? null}
                daysLeft={daysLeft}
                todayKey={reportingDay}
                spentTodayCentavos={spentToday.get(card.id) ?? 0}
                // "Where did Needs go?" is asked standing right here, and the
                // answer already exists one screen over. History owns the filter
                // UI; this hands it a starting query through router state, the
                // same way Insights hands it a category.
                onOpenLedger={() =>
                  void navigate('/history', { state: { envelopeIds: [card.id] } })
                }
                onCover={() =>
                  addSheet.open({
                    mode: 'transfer',
                    toEnvelopeId: card.id,
                    amountCentavos:
                      card.availability &&
                      card.availability.shortfall > -card.balanceCentavos &&
                      window.confirm(
                        'Cover the full funding gap of ' +
                          formatPHP(card.availability.shortfall) +
                          '? Cancel to cover just the negative balance.',
                      )
                        ? card.availability.shortfall
                        : -card.balanceCentavos,
                  })
                }
              />
            ))}
          </section>

          <section id="accounts" className="ledger-section">
            <h2 className="home-section-title">Accounts</h2>
            {/* Three buckets, not two. Money nobody has tagged is money the app
                cannot honestly file under either heading, and the old card had
                two ways of pretending otherwise — it put the WHOLE ledger under
                Online when nothing was tagged, and dropped untagged rows from
                both columns the moment anything was. Showing the residual is
                what makes the three numbers add up to the balance above.
                The untagged line is hidden at zero, so a fully-tagged ledger is
                back to the two lines it should be. */}
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {moneyTypeSummary
                .filter((item) => item.key !== 'untagged' || item.valueCentavos !== 0)
                .map((item) => {
                  return (
                    <div
                      key={item.key}
                      className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5 text-sm"
                    >
                      <span className="text-ink-soft">
                        {item.label}
                        {item.fromSnapshot && ' target'}
                      </span>
                      <strong className={item.valueCentavos < 0 ? 'text-neg' : 'text-ink'}>
                        {formatPHP(item.valueCentavos)}
                      </strong>
                    </div>
                  )
                })}
            </div>
            <button
              type="button"
              onClick={() => setChecking(true)}
              className="press mt-3 rounded border border-line px-3 py-2 text-sm text-accent"
            >
              Check balance
            </button>
            {(moneySnapshot.online !== null || moneySnapshot.reallife !== null) && (
              <p className="mt-2 text-xs text-ink-mute">
                Legacy targets: Online{' '}
                {moneySnapshot.online === null ? 'unset' : formatPHP(moneySnapshot.online)} · Cash{' '}
                {moneySnapshot.reallife === null ? 'unset' : formatPHP(moneySnapshot.reallife)}.
                These are references; the balances above come from the ledger.
              </p>
            )}
            {moneyHasTargets && moneyDriftCentavos !== 0 && (
              <p className="mt-2 text-xs text-ink-mute">
                Your saved targets are {formatPHP(Math.abs(moneyDriftCentavos))}{' '}
                {moneyDriftCentavos > 0 ? 'above' : 'below'} what's actually in the tin —{' '}
                <Link to="/settings/balances" className="text-accent">
                  update them
                </Link>
                .
              </p>
            )}
            {!moneyHasTargets && moneyTotals.untagged !== 0 && (
              <p className="mt-2 text-xs text-ink-mute">
                Untagged money is from entries made before money types, or from recurring and
                imported entries with no type set.
              </p>
            )}
          </section>
        </>
      )}

      {strip && <LoggingStrip days={strip} streak={streak} />}
      {/* mounted only while open, so each visit starts with empty inputs
          instead of whatever was typed and abandoned last time */}
      {checking && <ReconciliationSheet onClose={() => setChecking(false)} />}
      {openingOpen && (
        <OpeningBalancesSheet open envelopes={cards ?? []} onClose={() => setOpeningOpen(false)} />
      )}
    </main>
  )
}

/**
 * Seven blocks: filled for a day you logged something, hollow for a gap.
 *
 * The counts are deliberately absent. This answers "am I still doing this?"
 * and nothing else; putting an amount or an entry count here would turn a
 * glance into arithmetic, and would make a cheap day look like a bad one.
 *
 * The streak now rides alongside it rather than replacing it, and the pairing
 * is the point: the number is the motivator, the strip is the evidence. A
 * streak alone can be true and still misleading (repairs are invisible in it);
 * seven honest squares next to it keep the week legible.
 *
 * Accessibility: the row is one labelled group with a text summary rather than
 * seven announced squares, because seven "logged / not logged" nodes is noise
 * to a screen reader. Colour is not the only encoding — today carries a border
 * as well as a fill, and the summary states the count in words.
 */
function LoggingStrip({ days, streak }: { days: LoggedDay[]; streak: StreakState | null }) {
  const logged = days.filter((d) => d.logged).length
  const checkedIn = days.filter((d) => d.checkedIn).length

  // Three states, three fills. A check-in day is drawn as an outline rather
  // than a fainter solid: at 10px, "dimmer" and "different" are the same
  // thing to the eye, and the whole point of separating them is that you can
  // tell at a glance which days you actually tracked money on.
  const summary =
    checkedIn > 0
      ? `${logged} of the last ${days.length} days with entries, ${checkedIn} opened without logging`
      : `Logged on ${logged} of the last ${days.length} days`

  return (
    <div className="mt-5">
      <div className="flex items-center gap-1" role="img" aria-label={summary}>
        {days.map((d) => (
          <span
            key={d.dayKey}
            aria-hidden
            title={d.dayKey}
            className={`h-2.5 flex-1 ${
              d.logged
                ? 'bg-accent'
                : d.checkedIn
                  ? 'border-2 border-accent/60 bg-transparent'
                  : 'bg-line'
            } ${d.isToday ? 'ring-2 ring-ink-soft' : ''}`}
          />
        ))}
      </div>
      <div className="mt-2 flex items-baseline justify-between gap-3 text-xs">
        <p className="text-ink-mute">
          {logged === days.length
            ? `every day this week — ${logged}/${days.length}`
            : `Logged on ${logged} of ${days.length} days`}
          {checkedIn > 0 &&
            ` · Opened Tin without logging on ${checkedIn} ${checkedIn === 1 ? 'day' : 'days'}`}
        </p>
        {/* Hidden at zero. "0 day streak" is a scoreboard reading nil, which is
            the discouraging framing this feature was built to avoid — with no
            run going, the strip alone says everything true. */}
        {streak && streak.current > 0 && (
          <p className="shrink-0 font-semibold text-accent tabular-nums">
            {streak.current}
            <span className="ml-1 font-normal text-ink-mute">
              day{streak.current === 1 ? '' : 's'}
            </span>
          </p>
        )}
      </div>
    </div>
  )
}

/**
 * The one place a save can be spent.
 *
 * Shown only when `computeStreak` found a single missed day flanked by logged
 * ones, so by the time this renders the save is guaranteed to be worth
 * something. `streakIfRepaired` is computed, never estimated — this card makes
 * a promise about a number and then has to keep it.
 *
 * "Let it go" is a real, equally-weighted option rather than a dismissal X.
 * The whole design rests on a broken streak being survivable; hiding the exit
 * would say the opposite — and the dismissal is persisted for the same reason.
 * A gap stays repairable for two days, so a choice held only in component state
 * meant letting it go in the morning and being asked again after lunch, which
 * makes the exit decorative.
 */
function RepairPrompt({
  dayKey,
  streakIfRepaired,
  savesLeft,
  inCurrentMonth,
  busy,
  onRepair,
}: {
  dayKey: string
  streakIfRepaired: number
  savesLeft: number
  inCurrentMonth: boolean
  busy: boolean
  onRepair: () => void
}) {
  const [dismissed, setDismissed] = useState(() => readDismissedGap() === dayKey)
  if (dismissed) return null

  function letItGo() {
    writeDismissedGap(dayKey)
    setDismissed(true)
  }

  // Noon UTC parse: the key is a calendar day, and midday cannot be tipped
  // into a neighbouring one by the +08:00 shift.
  const weekday = gapDay.format(new Date(`${dayKey}T12:00:00.000Z`))
  // Only ever the month just ended, and only on the 1st or 2nd — but on those
  // days "this month" would name the wrong budget entirely.
  const budgetMonth = monthLabel(dayKey.slice(0, 7))

  return (
    <section className="card border-accent/50 px-4 py-3.5">
      <h2 className="font-display text-[0.625rem] leading-relaxed text-accent">
        YOU MISSED {weekday.toUpperCase()}
      </h2>
      <p className="mt-1.5 text-sm text-ink-soft">
        Repair it and your streak stands at{' '}
        <span className="font-semibold text-ink tabular-nums">{streakIfRepaired} days</span>.
      </p>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={onRepair}
          className="press flex-1 bg-accent px-3 py-2.5 font-semibold text-on-accent disabled:opacity-50"
        >
          {busy ? 'Repairing…' : `Use a save · ${savesLeft} left`}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={letItGo}
          className="press border-2 border-line px-3 py-2.5 text-sm text-ink-soft disabled:opacity-50"
        >
          Let it go
        </button>
      </div>
      <p className="mt-2 text-xs text-ink-mute">
        {inCurrentMonth ? (
          <>
            {savesLeft === 1 ? 'Last save this month.' : `${savesLeft} saves left this month.`} They
            reset on the 1st.
          </>
        ) : (
          <>
            {savesLeft === 1
              ? `Last save left for ${budgetMonth}.`
              : `${savesLeft} saves left for ${budgetMonth}.`}{' '}
            A repair spends the budget of the day it mends, not today's.
          </>
        )}
      </p>
    </section>
  )
}

/**
 * Evening nudge when nothing has been recorded today.
 *
 * Gated to 18:00 PHT and later. Earlier than that it is noise — the day is
 * young, and an app that pesters you at breakfast about midnight is one you
 * learn to tune out, which costs it the one moment it needed to be heard.
 *
 * It deliberately does NOT mention the streak, and that is a correction rather
 * than a style choice. Since opening the app keeps a streak alive, by the time
 * you can read this the streak is already safe — the old copy ("your 12-day
 * streak needs one entry") would have been claiming a risk that no longer
 * exists. So it keys off `todayHasEntry`, not the streak, and asks the plain
 * question instead. A prompt that lies about stakes is worth less than no
 * prompt.
 *
 * This is the in-app half of the reminder. It cannot reach you with the app
 * closed; that needs Web Push and a server to send it, which is deliberately
 * not built (ROADMAP §9.3).
 */
function NoEntryYetBanner({ onAdd }: { onAdd: () => void }) {
  if (manilaHour(new Date()) < 18) return null

  return (
    <section className="card border-line px-4 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-[0.625rem] leading-relaxed text-ink-soft">
            No entries today
          </h2>
        </div>
        <button
          type="button"
          onClick={onAdd}
          className="press shrink-0 bg-accent px-3.5 py-2.5 font-semibold text-on-accent"
        >
          Log now
        </button>
      </div>
    </section>
  )
}

function AllowanceCard({
  card,
  cards,
  pace,
  daysLeft,
  onSelect,
  today,
  spent,
}: {
  card: Card
  cards: Card[]
  pace?: EnvelopePace
  daysLeft: number
  onSelect: (id: string) => void
  today: string
  spent: number
}) {
  const free = card.availability?.available ?? Math.max(0, card.balanceCentavos)
  const days = card.spendingDays ?? daysLeft
  const rate = days > 0 && (card.selectedSchedule || pace?.hasSpending)
  const amount = rate ? allowancePerDay(free, days) : free
  const basis = pace?.setAsideCentavos ?? 0
  const pct = basis > 0 ? Math.min(100, (100 * free) / basis) : 0
  const money = formatPHP(amount)
  return (
    <section className="allowance" aria-label="Budget progress">
      <div className="allowance-body">
        <div className="min-w-0">
          <label className="envelope-switch">
            <span aria-hidden>{card.name}</span>
            <svg
              aria-hidden
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
            >
              <path d="m3 6 5 5 5-5" />
            </svg>
            <select
              aria-label="Allowance envelope"
              value={card.id}
              onChange={(e) => onSelect(e.target.value)}
            >
              {cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {rate && card.availability ? (
            <AllowanceAmount
              availability={card.availability}
              days={days}
              rate={amount}
              envelopeId={card.id}
            />
          ) : (
            <>
              <p className="text-sm text-ink-soft">Available balance</p>
              <p className="allowance-number tabular-nums" data-long={money.length >= 9}>
                {money.slice(0, -3)}
                <span>{money.slice(-3)}</span>
              </p>
            </>
          )}
          <p className="text-sm text-ink-soft">
            {days === 0 ? 'No days left' : rate && days + (days === 1 ? ' day left' : ' days left')}
          </p>
        </div>
        <SavingsTin />
      </div>
      <div className="budget-scale">
        {(basis > 0 || rate) && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm text-ink-soft">
            <span>
              <strong className="font-semibold text-ink">{formatPHP(free)}</strong>
              {basis > 0 ? ' of ' + formatPHP(basis) : ' free'}
            </span>
            {basis > 0 && (
              <span className="font-semibold text-accent">{Math.round(pct)}% free</span>
            )}
          </div>
        )}
        {basis > 0 && (
          <svg
            viewBox="0 0 302 32"
            preserveAspectRatio="none"
            className="budget-ruler"
            role="img"
            aria-label={formatPHP(free) + ' free of ' + formatPHP(basis) + ' set aside'}
          >
            {Array.from({ length: 61 }, (_, i) => (
              <path
                key={i}
                d={'M' + (1 + i * 5) + ' 31 V' + (i % 6 === 0 ? 8 : 15)}
                stroke={i * 100 < pct * 60 ? 'var(--color-accent)' : 'var(--color-line)'}
                strokeWidth="2"
              />
            ))}
            <path d={'M' + (1 + 3 * pct) + ' 1v30'} stroke="var(--color-ink)" strokeWidth="2" />
          </svg>
        )}
        <div className="flex flex-wrap items-center justify-between gap-x-2 text-sm">
          <Link
            to="/history"
            state={{ from: today, to: today, envelopeIds: [card.id] }}
            className="py-3 text-ink-soft"
            aria-label={card.name + ' net spending today ' + formatPHP(spent)}
          >
            {spent < 0 ? 'Net returned' : 'Spent'} today · {formatPHP(Math.abs(spent))}
          </Link>
          <Link
            className="flex min-h-11 min-w-11 items-center justify-end text-accent"
            to={'/budget?envelope=' + card.id}
            aria-label="Edit budget"
          >
            <svg
              aria-hidden
              width="20"
              height="20"
              viewBox="0 0 24 24"
              stroke="currentColor"
              fill="none"
              strokeWidth="1.7"
              strokeLinejoin="round"
            >
              <path d="M4 15 16 3a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L9 20l-6 1 1-6ZM14 5l5 5M4 15l5 5" />
            </svg>
          </Link>
        </div>
      </div>
      {!!card.availability?.shortfall && (
        <p className="mt-2 text-sm text-neg">
          Shortfall · {formatPHP(card.availability.shortfall)}
        </p>
      )}
      {!rate && !!(card.availability?.held || card.availability?.reserved) && (
        <p className="mt-2 text-xs text-ink-soft">Free excludes money held or reserved.</p>
      )}
    </section>
  )
}

/**
 * One envelope: what is left of this month's money, and whether it will last.
 *
 * The full bar is everything the envelope had to work with this month and the
 * fill is what is left, so the balance above and "used of" below always add up
 * to what is drawn. See lib/envelope-month.ts for why the month is the window.
 *
 * The mark and its verdict are one thing in two channels, drawn together or not
 * at all: a mark nobody explains is noise, and the §6 colour-vision audit is why
 * a comparison of two positions is never left as the only way to read it.
 */
function EnvelopeCard({
  card,
  pace,
  daysLeft,
  todayKey,
  spentTodayCentavos,
  onCover,
  onOpenLedger,
}: {
  card: Card
  pace: EnvelopePace | null
  daysLeft: number
  todayKey: string
  spentTodayCentavos: number
  onCover: () => void
  onOpenLedger: () => void
}) {
  const color = card.color ?? '#AFA7C2'
  const red = card.balanceCentavos < 0
  const available = card.availability?.available ?? Math.max(0, card.balanceCentavos)
  const divisor = card.spendingDays ?? daysLeft
  const perDay = divisor > 0 ? allowancePerDay(available, divisor) : 0
  // Hidden on an envelope nothing has recently been spent from — the honest way
  // to recognise savings without a flag the app cannot have. "₱82.66/day" on the
  // savings card is an invitation to start, which is the one thing a 70/20/10
  // tracker must not print.
  const spendable = (pace?.hasSpending ?? false) || card.selectedSchedule === true
  const showRate = perDay > 0 && spendable
  const month = pace !== null && pace.setAsideCentavos > 0 ? pace : null
  const [choices, setChoices] = useState(readPaceChoices)
  const bare = !showsPace(card, choices)
  // No mark on an envelope that is not being spent from (there is nothing to
  // pace), on a red one (the card already says so), while part of the balance is
  // held or reserved (that money would pass for being ahead), or against a typed
  // days-left count, which stays put while the calendar it is compared with moves.
  const showPace =
    month !== null &&
    !bare &&
    spendable &&
    !red &&
    !card.manualDays &&
    !card.availability?.held &&
    !card.availability?.reserved
  const overPace = month ? Math.max(0, month.paceCentavos - month.leftCentavos) : 0

  const [expanded, setExpanded] = useState(false)
  const meterLabel = month
    ? `${card.name}: ${formatPHP(month.leftCentavos)} left of ${formatPHP(
        month.setAsideCentavos,
      )} this month`
    : `${card.name}: ${formatPHP(card.balanceCentavos)}`

  const facts = buildEnvelopeCardFacts({
    red,
    perDay,
    showRate,
    spentTodayCentavos,
    balanceCentavos: card.balanceCentavos,
  }).filter((fact) => expanded || fact.key === 'low-balance' || fact.key === 'over')

  return (
    <article className="envelope-card">
      {/* The header is the door to this envelope's entries. Only the header —
          the card also carries a meter with its own aria-label and, when the
          envelope is red, a "cover from" button, and nesting either inside a
          button is both invalid and a mis-tap waiting to happen on a card you
          are only trying to read. */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={onOpenLedger}
          aria-label={`${card.name}: ${formatPHP(card.balanceCentavos)} — show these entries`}
          className="press flex min-h-11 min-w-0 flex-1 flex-wrap items-center justify-between gap-3 rounded-lg px-1 text-left transition-colors hover:bg-raised/40"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: color }}
            />

            <span className="truncate font-semibold">{card.name}</span>
          </span>
          <span className={`shrink-0 text-lg font-bold tabular-nums ${red ? 'text-neg' : ''}`}>
            {formatPHP(card.balanceCentavos)}
          </span>
        </button>
        <button
          type="button"
          className="envelope-toggle flex size-11 shrink-0 items-center justify-end"
          aria-label={card.name + ' details'}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        />
      </div>
      <div className="meter mt-3" role="img" aria-label={meterLabel}>
        {/* Flat fill, not a gradient: the meter is already segmented into
            cells by theme.css, and a left-to-right ramp underneath made the
            first cells read as a different colour from the last. */}
        <div
          className="meter-fill"
          style={{ width: `${month?.leftPct ?? 0}%`, backgroundColor: color }}
        />
        {showPace && (
          // --tick, not left: theme.css clamps it, because a tick at 100% would
          // otherwise sit just outside the track.
          <span className="meter-pace" style={{ '--tick': `${month.pacePct}%` } as CSSProperties} />
        )}
      </div>
      {month && !bare && (
        <p className="mt-2 flex flex-wrap justify-between gap-x-3 px-1 text-xs tabular-nums text-ink-soft">
          <span>
            {month.usedCentavos > 0
              ? `${formatPHP(month.usedCentavos)} used of ${formatPHP(month.setAsideCentavos)}`
              : 'Untouched this month'}
          </span>
          {showPace && (
            <span className={overPace > 0 ? 'text-warn' : undefined}>
              {overPace > 0 ? `${formatPHP(overPace)} over pace` : 'On pace'}
            </span>
          )}
        </p>
      )}
      {/* Says where the gap came from, so an old big day is not read as
          overspending now. */}
      {month && !bare && showPace && overPace > 0 && month.behind && (
        <p className="mt-1 px-1 text-xs tabular-nums text-ink-soft text-pretty">
          {paceReasonText(month.behind, todayKey)}
        </p>
      )}

      {facts.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-y-1 px-1 text-xs tabular-nums text-ink-soft">
          {facts.map((fact, i) => (
            <span key={fact.key} className={`inline ${fact.className}`}>
              {i > 0 && <span className="mx-1 text-ink-mute opacity-50">•</span>}
              {fact.text}
            </span>
          ))}
        </div>
      )}

      {red && (
        <button
          type="button"
          onClick={onCover}
          className="press mt-3 w-full rounded-xl border border-neg/40 bg-neg/10 py-2 text-sm font-semibold text-neg"
        >
          Cover from another envelope
        </button>
      )}
      {!!card.availability?.held && (
        <p className="mt-2 text-sm text-ink-soft">
          {formatPHP(available)} available · {formatPHP(card.availability.held)} assigned to future
          months
        </p>
      )}
      {!!card.availability?.reserved && (
        <p className="mt-2 text-xs text-ink-soft">
          {formatPHP(available)} free · {formatPHP(card.availability.reserved)} reserved for goals
          and payments
        </p>
      )}
      {!!card.availability?.shortfall && (
        <p className="mt-2 text-sm text-warn">
          Funding shortfall: {formatPHP(card.availability.shortfall)}
        </p>
      )}
      {divisor === 0 && card.selectedSchedule && (
        <p className="mt-2 text-sm text-ink-soft">No selected days remaining</p>
      )}
      {expanded && (
        <>
          <Link
            className="mt-1 mr-5 inline-block min-h-11 py-3 text-sm text-accent"
            to={`/budget?envelope=${card.id}`}
          >
            Budget
          </Link>
          <Link
            className="mt-1 inline-block min-h-11 py-3 text-sm text-accent"
            to={`/goals?envelope=${card.id}`}
          >
            Goals
          </Link>
          <button
            type="button"
            aria-pressed={!bare}
            className="press mt-1 ml-5 min-h-11 text-sm text-accent"
            onClick={() => {
              savePaceChoice(card.id, bare)
              setChoices({ ...choices, [card.id]: bare })
            }}
          >
            {bare ? 'Show pace' : 'Hide pace'}
          </button>
        </>
      )}
    </article>
  )
}
