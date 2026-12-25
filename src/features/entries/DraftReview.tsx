import { useState } from 'react'
import { Link } from 'react-router'
import { useLedger, useToast } from '../../app-context'
import { BottomSheet } from '../../components/BottomSheet'
import type { FinancialJournal } from '../../db/dexie'
import {
  discardDraft,
  draftPath,
  prepareDraft,
  recordDraft,
  type PreparedDraft,
} from '../../db/draft'
import type { Envelope } from '../../db/entries'
import { draftSummary } from '../../lib/draft-summary'
import { errorMessage } from '../../lib/errors'

const button =
  'press inline-flex min-h-11 items-center justify-center rounded-xl border border-line px-3 py-2 text-sm font-semibold disabled:opacity-50'
const primary = `${button} bg-accent text-on-accent`

/** One rejected change, what it would do, and the way to bring it back. */
export function DraftReview({
  draft,
  envelopes,
  onCorrect,
}: {
  draft: FinancialJournal
  envelopes: ReadonlyMap<string, Envelope>
  onCorrect: () => void
}) {
  const { bump } = useLedger()
  const toast = useToast()
  const [review, setReview] = useState<PreparedDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const op = draft.operation
  const path = draftPath(op)
  const name = (id: string) => envelopes.get(id)?.name ?? 'Unavailable envelope'
  const lines = draftSummary(op, name)

  async function run(action: () => Promise<void>, what: string) {
    if (busy) return
    setBusy(true)
    try {
      await action()
    } catch (error) {
      toast.show(error instanceof RangeError ? error.message : errorMessage(error, what), 'error')
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    await discardDraft(draft.id)
    setReview(null)
    bump()
  }

  return (
    <section role="alert" className="card space-y-3 border-neg p-4 text-sm">
      <div className="space-y-1">
        <h2 className="font-semibold">This change was not saved</h2>
        <p className="text-ink-soft">Your balances no longer include it. {draft.rejection}</p>
      </div>
      <ul className="space-y-1 break-words tabular-nums">
        {lines.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        {path === 'again' && (
          <button
            type="button"
            className={primary}
            disabled={busy}
            onClick={() =>
              run(async () => setReview(await prepareDraft(draft)), 'review this draft')
            }
          >
            {busy && !review ? 'Checking…' : 'Record again'}
          </button>
        )}
        {path === 'correct' && (
          <button type="button" className={primary} onClick={onCorrect}>
            Review saved correction draft
          </button>
        )}
        {path === 'balance' && (
          <Link className={primary} to="/settings/balances">
            Check the balance again in Settings
          </Link>
        )}
        {path === 'restore' && (
          <Link className={primary} to="/settings/data">
            Choose the backup again in Settings
          </Link>
        )}
        <button
          type="button"
          className={button}
          disabled={busy}
          onClick={() => {
            if (window.confirm('Permanently remove this rejected draft?'))
              void run(remove, 'discard this draft')
          }}
        >
          Discard draft
        </button>
      </div>
      {op.budget_event && (
        <Link
          className="inline-block py-2 text-accent underline"
          to={`/budget?month=${op.budget_event.month}`}
        >
          Review current budget
        </Link>
      )}
      {!!op.goal_events?.length && (
        <Link className="inline-block py-2 text-accent underline" to="/goals">
          Review current goals
        </Link>
      )}
      {!!op.schedule_events?.length && (
        <Link className="inline-block py-2 text-accent underline" to="/recurring">
          Review current Upcoming items
        </Link>
      )}
      <details>
        <summary className="min-h-11 cursor-pointer py-3 text-ink-soft">
          Review complete draft
        </summary>
        <textarea
          readOnly
          className="w-full rounded-xl border border-line bg-base p-2 font-mono text-xs"
          aria-label="Complete draft"
          value={JSON.stringify(op, null, 2)}
        />
      </details>
      {review && (
        <BottomSheet
          open
          label="Record this draft again"
          onClose={() => {
            if (!busy) setReview(null)
          }}
        >
          <div className="space-y-4 p-4 text-sm">
            <h2 className="text-balance text-[1rem] font-semibold">
              {review.alreadySaved ? 'This is already in your ledger' : 'Record this now?'}
            </h2>
            {!review.alreadySaved && (
              <ul className="space-y-1 break-words tabular-nums">
                {draftSummary(review.operation, name).map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            )}
            {review.replacesNewer && !review.alreadySaved && (
              <p className="text-warn">
                This plan was changed after the draft was made. Recording it replaces the newer
                version.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={`${primary} flex-1`}
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    if (review.alreadySaved) return remove()
                    await recordDraft(review)
                    setReview(null)
                    bump()
                    toast.show('Recorded again', 'ok')
                  }, 'record this draft')
                }
              >
                {review.alreadySaved ? 'Remove the draft' : busy ? 'Recording…' : 'Record now'}
              </button>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => setReview(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </BottomSheet>
      )}
    </section>
  )
}
