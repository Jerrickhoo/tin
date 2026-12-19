// @vitest-environment jsdom
//
// The sync conductor: 227 lines that decide when money moves between this
// device and the server, with no test of its own until now. The PIECES were
// covered (drainOutbox FIFO, cursor advancement, the mirror merges); the code
// that sequences them — single-flight, the dirty re-run, the offline short
// circuit, and which outcomes count as "something changed" — was not.
//
// Only ./remote is stubbed. Dexie is real, on fake-indexeddb, so the mirror
// semantics under test are the ones that ship.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EntryRow } from '../lib/groups'

const server = {
  generation: 0,
  generations: [] as number[],
  entries: [] as (EntryRow & { updated_at: string })[],
  envelopes: [] as unknown[],
  categories: [] as unknown[],
  streakSaves: [] as { day_key: string }[],
  checkIns: [] as { day_key: string }[],
  pushedEntries: [] as EntryRow[][],
  pushInsertFails: null as string | null,
  checkInFailures: [] as unknown[],
  pushGate: null as Promise<void> | null,
}
const seed = vi.fn(async () => {
  server.envelopes = [{ id: 'env-new', name: 'Needs', share_bp: 10000, sort_order: 0 }]
  server.categories = [{ id: 'cat-new', envelope_id: 'env-new', name: 'Food' }]
})
vi.mock('./seed', () => ({ ensureSeeded: () => seed() }))

vi.mock('./remote', () => ({
  readLedgerGeneration: async () => {
    const generation = server.generations.shift() ?? server.generation
    if (generation > 0) server.entries = []
    return generation
  },
  probeFinancialCapability: () => Promise.resolve(false),
  pushInsertEntries: async (rows: EntryRow[]) => {
    if (server.pushInsertFails) throw new Error(server.pushInsertFails)
    server.pushedEntries.push([...rows])
    await server.pushGate
  },
  pushVoidGroup: () => Promise.resolve(),
  // Present because the mock is the WHOLE module surface: `executeOp` switches
  // on the op type, so a missing function here is not a stub returning nothing,
  // it is a TypeError the moment that op reaches the queue.
  pushUnvoidGroup: () => Promise.resolve(),
  pullEntriesPage: () =>
    Promise.resolve({
      rows: server.entries.map((r) => {
        const row = { ...r } as EntryRow & { updated_at?: string }
        delete row.updated_at // the real pull maps the cursor column off the row
        return row as EntryRow
      }),
      updatedAts: server.entries.map((r) => r.updated_at),
      last: null,
    }),
  pullEnvelopes: () => Promise.resolve(server.envelopes),
  pullCategories: () => Promise.resolve(server.categories),
  pullStreakSaves: () => Promise.resolve(server.streakSaves),
  pullCheckIns: () => Promise.resolve(server.checkIns),
  pushCheckIns: async () => {
    if (server.checkInFailures.length) throw server.checkInFailures.shift()
    return true
  },
}))

const { localDb, openForUser, wipeLocalDb, getCursor, recordCheckIn, readCheckIns } =
  await import('./dexie')
const ledger = await import('./ledger-session')
const { addExpense } = await import('./entries')
const { getSyncSnapshot, settleSync, startSync, stopSync, syncNow } = await import('./sync')

const CATEGORY = {
  id: 'cat-food',
  envelope_id: 'env-needs',
  name: 'Food',
  emoji: '🍚',
  archived_at: null,
}

const entry = (id: string, updated_at: string): EntryRow & { updated_at: string } => ({
  id,
  group_id: `grp-${id}`,
  kind: 'expense',
  envelope_id: 'env-needs',
  category_id: 'cat-food',
  amount_centavos: -1000,
  note: null,
  occurred_at: '2026-07-20T04:00:00.000Z',
  voided_at: null,
  void_reason: null,
  updated_at,
})

const setOnline = (online: boolean) =>
  Object.defineProperty(navigator, 'onLine', { value: online, configurable: true })

let applied: number

describe('the sync loop', () => {
  beforeEach(async () => {
    await wipeLocalDb()
    await openForUser('user-sync')
    server.generation = 0
    server.generations = []
    server.entries = []
    server.envelopes = []
    server.categories = []
    server.streakSaves = []
    server.checkIns = []
    server.pushedEntries = []
    server.pushInsertFails = null
    server.checkInFailures = []
    server.pushGate = null
    seed.mockClear()
    applied = 0
    setOnline(true)
    startSync({ onApplied: () => (applied += 1) })
  })

  afterEach(() => {
    stopSync()
  })

  it('drops a pull that crossed a reset and repeats from a clean cursor', async () => {
    server.entries = [entry('stale', '2026-10-01T04:00:00.000Z')]
    server.generations = [0, 1]
    server.generation = 1
    await syncNow()
    const db = await localDb()
    expect(await db.entries.count()).toBe(0)
    expect(await getCursor()).toBeNull()
    expect(applied).toBeGreaterThan(0)
  })
  it('moves to the new ledger at once when a reset refuses a request mid-pass', async () => {
    await recordCheckIn('2026-07-20')
    server.entries = [entry('stale', '2026-10-01T04:00:00.000Z')]
    server.generations = [0]
    server.generation = 1
    server.checkInFailures = [new Error('reset', { cause: { code: 'PT409' } })]
    await syncNow()
    expect(ledger.ledgerSession?.generation).toBe(1)
    expect(await (await localDb()).entries.count()).toBe(0)
    expect(getSyncSnapshot().lastError).toBeNull()
  })
  it('stops after one pass when a refusal is not caused by a reset', async () => {
    await recordCheckIn('2026-07-20')
    server.checkInFailures = [1, 2, 3].map(
      () => new Error('wrong owner', { cause: { code: 'PT409' } }),
    )
    await syncNow()
    expect(server.checkInFailures).toHaveLength(2)
    expect(getSyncSnapshot().lastError).not.toBeNull()
  })
  it('finishes a reset that was cut off before the starter envelopes were made', async () => {
    server.generation = 1
    await syncNow()
    expect(seed).toHaveBeenCalledOnce()
    expect(await (await localDb()).envelopes.count()).toBe(1)
    await syncNow()
    expect(seed).toHaveBeenCalledOnce()
  })
  it('sends a queued entry once when two tabs sync together', async () => {
    // A small stand-in for the browser lock that tabs share.
    let last: Promise<unknown> = Promise.resolve()
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: (_name: string, work: () => Promise<unknown>) =>
          (last = last.catch(() => {}).then(work)),
      },
    })
    stopSync()
    vi.resetModules()
    const tab = {
      dexie: await import('./dexie'),
      sync: await import('./sync'),
    }
    try {
      await addExpense({ amountCentavos: 5000, category: CATEGORY })
      await tab.dexie.openForUser('user-sync')
      let open!: () => void
      server.pushGate = new Promise<void>((resolve) => (open = resolve))
      startSync({ onApplied: () => {} })
      tab.sync.startSync({ onApplied: () => {} })
      const passes = [syncNow(), tab.sync.syncNow()]
      await vi.waitFor(() => expect(server.pushedEntries.length).toBeGreaterThan(0))
      open()
      await Promise.all(passes)
      expect(server.pushedEntries).toHaveLength(1)
      expect(await tab.dexie.outboxCount()).toBe(0)
    } finally {
      tab.sync.stopSync()
      await tab.dexie.closeForUser('user-sync')
      Reflect.deleteProperty(navigator, 'locks')
    }
  })
  it('isolates a pending offline expense before any push after reset', async () => {
    setOnline(false)
    await addExpense({ category: CATEGORY, amountCentavos: 10000 })
    await settleSync()
    server.generation = 1
    setOnline(true)
    await syncNow()
    const db = await localDb()
    expect(server.pushedEntries).toHaveLength(0)
    expect(await db.entries.count()).toBe(0)
    expect(await db.outbox.count()).toBe(0)
    expect((await db.recovery.toArray())[0].queue).toHaveLength(1)
  })
  it('does nothing over the network while offline, and says so', async () => {
    setOnline(false)
    await syncNow()

    expect(server.pushedEntries).toHaveLength(0)
    expect(getSyncSnapshot().online).toBe(false)
  })

  it('publishes pending writes and current connectivity when restarting offline without a network pass', async () => {
    stopSync()
    await addExpense({ amountCentavos: 5000, category: CATEGORY })
    setOnline(false)
    startSync({ onApplied: () => (applied += 1) })
    await vi.waitFor(() => {
      expect(getSyncSnapshot().online).toBe(false)
      expect(getSyncSnapshot().pending).toBe(1)
    })
    expect(server.pushedEntries).toHaveLength(0)
  })

  it('pushes a queued write and advances the cursor to the server clock', async () => {
    await addExpense({ amountCentavos: 5000, category: CATEGORY })
    server.entries = [entry('e1', '2026-07-20T09:00:00+00:00')]

    await syncNow()

    expect(server.pushedEntries).toHaveLength(1)
    expect(await getCursor()).toBe('2026-07-20T09:00:00+00:00')
    expect(getSyncSnapshot().pending).toBe(0)
    expect(getSyncSnapshot().syncing).toBe(false)
  })

  // The §12.2 defect class: a pull that changed nothing must not claim it did,
  // and a pull that changed something must never stay silent. Every screen
  // redraws off this callback.
  it('does not announce a pass that changed nothing', async () => {
    await syncNow()
    expect(applied).toBe(0)
  })

  it('announces a pass that brought down a new entry', async () => {
    server.entries = [entry('e1', '2026-07-20T09:00:00+00:00')]
    await syncNow()
    expect(applied).toBe(1)
  })

  it('announces another device’s check-in, which only the mirror can tell it about', async () => {
    server.checkIns = [{ day_key: '2026-07-19' }]
    await syncNow()

    expect(applied).toBe(1)
    expect(await readCheckIns()).toContain('2026-07-19')

    // …and a second pass over the same server state is silent
    await syncNow()
    expect(applied).toBe(1)
  })

  it('merges a pulled check-in without dropping one recorded offline', async () => {
    await recordCheckIn('2026-07-20')
    server.checkIns = [{ day_key: '2026-07-19' }]
    await syncNow()

    const days = await readCheckIns()
    expect(days).toContain('2026-07-19')
    expect(days).toContain('2026-07-20')
  })

  it('coalesces concurrent calls into one in-flight pass', async () => {
    server.entries = [entry('e1', '2026-07-20T09:00:00+00:00')]
    const a = syncNow()
    const b = syncNow()
    expect(a).toBe(b) // the second caller joins the first, never a second loop
    await Promise.all([a, b])
    await settleSync()
  })

  it('surfaces a stuck outbox as lastError and keeps the row pending', async () => {
    await addExpense({ amountCentavos: 5000, category: CATEGORY })
    server.pushInsertFails = 'network down'

    await syncNow()

    expect(getSyncSnapshot().lastError).toBe(
      'Could not sync this change. Check your connection and try again.',
    )
    expect(getSyncSnapshot().pending).toBe(1)
  })

  it('recovers on the next pass once the push succeeds', async () => {
    await addExpense({ amountCentavos: 5000, category: CATEGORY })
    server.pushInsertFails = 'network down'
    await syncNow()
    expect(getSyncSnapshot().pending).toBe(1)

    server.pushInsertFails = null
    await syncNow()

    expect(getSyncSnapshot().lastError).toBeNull()
    expect(getSyncSnapshot().pending).toBe(0)
  })

  it('stays quiet after stopSync, so a wiped database is never written into', async () => {
    server.entries = [entry('e1', '2026-07-20T09:00:00+00:00')]
    stopSync()
    await syncNow()

    expect(applied).toBe(0)
    expect(server.pushedEntries).toHaveLength(0)
  })
})
