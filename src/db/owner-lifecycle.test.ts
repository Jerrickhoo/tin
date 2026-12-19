import 'fake-indexeddb/auto'
import { afterEach, expect, it } from 'vitest'
import Dexie from 'dexie'
import { localDb, openForUser, unownedRecordCount, wipeLocalDb } from './dexie'

afterEach(async () => {
  await wipeLocalDb()
})

it('serializes rapid account changes and isolates the prior owner data', async () => {
  await openForUser('original')
  const db = await localDb()
  await db.envelopes.add({
    id: 'private-envelope',
    name: 'Private',
    share_bp: 10000,
    sort_order: 0,
    color: null,
    archived_at: null,
  })
  await db.meta.put({ key: 'private-preference', value: 'private' })
  await Promise.all([openForUser('first-switch'), openForUser('final-owner')])
  expect(db.isOpen()).toBe(false)
  const switched = await localDb()
  expect((await switched.meta.get('owner'))?.value).toBe('final-owner')
  expect(await switched.envelopes.count()).toBe(0)
  expect(await switched.meta.get('private-preference')).toBeUndefined()
  await openForUser('original')
  expect(await (await localDb()).envelopes.count()).toBe(1)
})

it('finishes logout before adopting a new account instead of deleting its reopened database', async () => {
  await openForUser('original')
  await Promise.all([wipeLocalDb(), openForUser('next-account')])
  expect((await (await localDb()).meta.get('owner'))?.value).toBe('next-account')
})

it('keeps two offline expenses isolated over expiry and restart and drains each ID once', async () => {
  const { closeForUser, applyLocalInsert } = await import('./dexie')
  const { personalKey } = await import('../lib/local-keys')
  const { drainOutbox } = await import('./outbox')
  await openForUser('a')
  const key = personalKey('balance')
  for (const id of ['one', 'two'])
    await applyLocalInsert([
      {
        id,
        group_id: id,
        kind: 'expense',
        category_id: null,
        envelope_id: 'needs',
        occurred_at: new Date().toISOString(),
        note: null,
        amount_centavos: -10000,
      },
    ])
  await closeForUser('a')
  await openForUser('b')
  expect(personalKey('balance')).not.toBe(key)
  expect(await (await localDb()).outbox.count()).toBe(0)
  await openForUser('a')
  expect(personalKey('balance')).toBe(key)
  const seen: string[] = []
  for (let retry = 0; retry < 2; retry++)
    await drainOutbox(async (op) => {
      if (op.op === 'insert_entries') seen.push(op.rows[0].id)
    })
  expect(seen).toEqual(['one', 'two'])
})

it('counts records that have no owner without opening them for anyone', async () => {
  await wipeLocalDb()
  await Dexie.delete('tin-local')
  const old = new Dexie('tin-local')
  old.version(5).stores({ entries: 'id', outbox: '++seq', meta: 'key' })
  await old.table('entries').add({ id: 'old-entry' })
  old.close()
  await openForUser('someone')
  expect(await (await localDb()).entries.count()).toBe(0)
  expect(await unownedRecordCount()).toBe(1)
  await wipeLocalDb()
  await Dexie.delete('tin-local')
})
