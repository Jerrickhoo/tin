// A reset whose reply goes missing. The server may have deleted everything,
// so the app must find out before it says anything or tries again.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const OWNER = 'user-reset-reply'
const server = vi.hoisted(() => ({
  generation: 0,
  resets: 0,
  reply: 'ok' as 'ok' | 'lost' | 'cut' | 'refused',
  reachable: true,
}))
const seed = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./seed', () => ({ ensureSeeded: seed }))
vi.mock('./sync', () => ({
  isOffline: () => false,
  suspendSync: async () => {},
  resumeSync: () => {},
  syncNow: async () => {},
}))
vi.mock('./supabase', () => ({
  supabase: {
    rpc: async (name: string) => {
      if (name === 'ledger_generation')
        return server.reachable
          ? { data: { owner: OWNER, generation: server.generation }, error: null }
          : { data: null, error: { message: 'Failed to fetch' } }
      if (server.reply === 'refused') return { data: null, error: { code: '42501', message: 'no' } }
      server.resets += 1
      server.generation += 1
      // 'lost' drops one reply. 'cut' takes the whole connection down.
      if (server.reply === 'cut') server.reachable = false
      if (server.reply !== 'ok') {
        return { data: null, error: { message: 'Failed to fetch' } }
      }
      return { data: { entries: 1, generation: server.generation }, error: null }
    },
  },
}))

const { applyLocalInsert, localDb, openForUser, wipeLocalDb } = await import('./dexie')
const { resetAccount } = await import('./reset')

beforeEach(async () => {
  Object.assign(server, { generation: 0, resets: 0, reply: 'ok', reachable: true })
  seed.mockClear()
  await openForUser(OWNER)
  await applyLocalInsert([
    {
      id: 'pending',
      group_id: 'pending',
      kind: 'expense',
      envelope_id: 'needs',
      category_id: null,
      amount_centavos: -10000,
      note: null,
      occurred_at: '2026-12-18T01:00:00.000Z',
    },
  ])
})
afterEach(wipeLocalDb)

it('finishes a reset whose reply was lost and keeps the unsent expense', async () => {
  server.reply = 'lost'
  expect((await resetAccount(OWNER)).uncounted).toBe(true)
  const db = await localDb()
  expect(await db.entries.count()).toBe(0)
  expect((await db.recovery.toArray())[0].queue).toHaveLength(1)
  expect(seed).toHaveBeenCalledOnce()
})

it('does not reset twice when the first result was unknown', async () => {
  server.reply = 'cut'
  await expect(resetAccount(OWNER)).rejects.toThrow('could not confirm whether the reset finished')
  server.reachable = true
  expect((await resetAccount(OWNER)).uncounted).toBe(true)
  expect(server.resets).toBe(1)
  expect(seed).toHaveBeenCalledOnce()
})

it('keeps the ledger when the server refused the reset', async () => {
  server.reply = 'refused'
  await expect(resetAccount(OWNER)).rejects.toMatchObject({ code: '42501' })
  expect(await (await localDb()).entries.count()).toBe(1)
  expect(seed).not.toHaveBeenCalled()
})
