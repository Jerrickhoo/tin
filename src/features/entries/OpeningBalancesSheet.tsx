import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useLedger, useToast } from '../../app-context'
import { BottomSheet } from '../../components/BottomSheet'
import { addOpeningBalances, openingTotals, type Envelope } from '../../db/entries'
import { errorMessage } from '../../lib/errors'
import { sumCentavos } from '../../lib/financial'
import { formatPHP, parseAmountToCentavos } from '../../lib/money'
import type { MoneyBucket, MoneyTypeTotals } from '../../lib/money-type'

const COLUMNS: { bucket: MoneyBucket; label: string }[] = [
  { bucket: 'reallife', label: 'Cash' },
  { bucket: 'online', label: 'Online' },
  { bucket: 'untagged', label: 'Not sure' },
]

// Records what was already in the tin, so day one starts from the truth. Both
// accounts go in one review and save as one entry, which can be undone in
// History. Home offers this at first, and Settings always has it.
export function OpeningBalancesSheet({
  open,
  envelopes,
  alreadyRecorded = false,
  onClose,
}: {
  open: boolean
  envelopes: Envelope[]
  /** Saving again adds to the balances, so first ask which one was meant. */
  alreadyRecorded?: boolean
  onClose: () => void
}) {
  const { bump } = useLedger()
  const toast = useToast()
  const [values, setValues] = useState<Record<string, string>>({})
  const [unsure, setUnsure] = useState(false)
  const [adding, setAdding] = useState(!alreadyRecorded)
  const [recorded, setRecorded] = useState<MoneyTypeTotals | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!alreadyRecorded) return
    let active = true
    openingTotals().then(
      (totals) => active && setRecorded(totals),
      // The choice below still works without the figures.
      () => {},
    )
    return () => {
      active = false
    }
  }, [alreadyRecorded])

  const columns = COLUMNS.filter((column) => column.bucket !== 'untagged' || unsure)
  const parsed = envelopes.flatMap((env) =>
    columns.map(({ bucket }) => {
      const raw = (values[env.id + bucket] ?? '').trim()
      return { env, bucket, centavos: raw === '' ? 0 : parseAmountToCentavos(raw) }
    }),
  )
  const invalid = parsed.some((p) => p.centavos === null)
  const totalOf = (bucket?: MoneyBucket) =>
    sumCentavos(parsed.filter((p) => !bucket || p.bucket === bucket).map((p) => p.centavos ?? 0))
  const total = totalOf()

  async function save() {
    if (invalid || busy || total === 0) return
    setBusy(true)
    try {
      await addOpeningBalances(
        parsed.map((p) => ({
          envelopeId: p.env.id,
          amountCentavos: p.centavos ?? 0,
          moneyType: p.bucket === 'untagged' ? null : p.bucket,
        })),
      )
      bump()
      toast.show('Opening balances recorded')
      onClose()
    } catch (err) {
      toast.show(errorMessage(err, 'save opening balances'), 'error')
    } finally {
      setBusy(false)
    }
  }

  if (!adding)
    return (
      <BottomSheet open={open} onClose={onClose}>
        <h2 className="text-lg font-semibold">Add an account or correct a balance?</h2>
        {recorded && (
          <p className="mt-1 text-sm tabular-nums text-ink-soft">
            Already recorded:{' '}
            {COLUMNS.filter(({ bucket }) => recorded[bucket] !== 0)
              .map(({ bucket, label }) => `${label} ${formatPHP(recorded[bucket])}`)
              .join(' · ')}
          </p>
        )}
        <div className="mt-4 space-y-4 text-sm text-ink-soft">
          <div>
            <Link
              to="/settings/balances#current-money"
              onClick={onClose}
              className="block min-h-12 rounded-xl bg-accent px-4 py-3 text-center font-semibold text-on-accent"
            >
              Correct a balance
            </Link>
            <p className="mt-1">
              Compare Cash or Online with what you have and fix the difference.
            </p>
          </div>
          <div>
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="press min-h-12 w-full rounded-xl border border-line px-4 py-3 font-semibold text-ink"
            >
              Add money I left out
            </button>
            <p className="mt-1">This adds to what is already recorded. It replaces nothing.</p>
          </div>
        </div>
      </BottomSheet>
    )

  return (
    <BottomSheet open={open} onClose={onClose}>
      <h2 className="text-lg font-semibold">
        {alreadyRecorded ? 'How much did you leave out?' : "What's in the tin right now?"}
      </h2>
      <p className="mt-1 mb-4 text-sm text-ink-soft">
        Count each account once. A blank means zero, and this does not count as income.
      </p>
      <div className={`grid gap-x-2 gap-y-2 ${unsure ? 'grid-cols-3' : 'grid-cols-2'}`}>
        {columns.map(({ bucket, label }) => (
          <span key={bucket} aria-hidden className="text-right text-xs text-ink-soft">
            {label}
          </span>
        ))}
        {envelopes.map((env) => (
          <fieldset key={env.id} className="contents">
            <legend className="sr-only">{env.name}</legend>
            <span aria-hidden className="col-span-full mt-1 flex items-center gap-2 text-sm">
              <span className="size-2" style={{ backgroundColor: env.color ?? '#AFA7C2' }} />
              {env.name}
            </span>
            {columns.map(({ bucket, label }) => (
              <input
                key={bucket}
                inputMode="decimal"
                placeholder="0.00"
                aria-label={`${env.name} ${label}`}
                value={values[env.id + bucket] ?? ''}
                onChange={(e) => setValues({ ...values, [env.id + bucket]: e.target.value })}
                className="min-h-11 w-full min-w-0 rounded-xl border border-line bg-base px-2 py-2 text-right tabular-nums text-ink outline-none placeholder:text-ink-mute focus:border-accent"
              />
            ))}
          </fieldset>
        ))}
      </div>
      {!unsure && (
        <button
          type="button"
          onClick={() => setUnsure(true)}
          className="press mt-2 min-h-11 text-sm text-accent"
        >
          I'm not sure where some of it is
        </button>
      )}
      {invalid && (
        <p role="alert" className="mt-2 text-sm text-neg">
          Enter amounts like 1,250.00, with up to two decimals.
        </p>
      )}
      <dl className="mt-4 space-y-1 text-sm tabular-nums" aria-label="Review">
        {columns.map(({ bucket, label }) => (
          <div key={bucket} className="flex justify-between text-ink-soft">
            <dt>{label}</dt>
            <dd>{formatPHP(totalOf(bucket))}</dd>
          </div>
        ))}
        <div className="flex justify-between text-[1rem] font-semibold">
          <dt>{alreadyRecorded ? 'Total to add' : 'Total'}</dt>
          <dd>{formatPHP(total)}</dd>
        </div>
      </dl>
      <button
        type="button"
        disabled={invalid || busy || total === 0}
        onClick={save}
        className="mt-4 w-full rounded-xl bg-accent px-4 py-3 font-semibold text-on-accent disabled:opacity-50"
      >
        {busy ? 'Recording…' : 'Record opening balances'}
      </button>
    </BottomSheet>
  )
}
