import { Wordmark } from './Tin'

/** Matches the initial HTML while the session and local ledger become ready. */
export function OpeningScreen({ error }: { error?: string | null }) {
  return (
    <main className="tin-launch">
      <Wordmark />
      {error ? (
        <div className="grid max-w-sm gap-4 px-6">
          <h1 className="text-xl font-semibold text-ink">Couldn’t open Tin</h1>
          <p role="alert" className="text-sm">
            {error}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="press rounded-xl bg-accent px-4 py-3 font-semibold text-on-accent"
          >
            Try again
          </button>
        </div>
      ) : (
        <p role="status">Opening Tin…</p>
      )}
    </main>
  )
}
