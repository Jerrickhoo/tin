// Automatic postings against a real server, with two separate devices.
// Runs only in the local lab, which sets VITE_TIN_LAB_USERS.
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface LabUser {
  id: string
  email: string
  password: string
}
const users = (
  JSON.parse((import.meta.env.VITE_TIN_LAB_USERS as string | undefined) ?? '[]') as LabUser[]
).slice(-12)
const realFetch = globalThis.fetch
type Rule = { path: RegExp; method?: string; act: 'refuse' | 'offline' | 'lose reply' }
let rules: Rule[] = []

let turn = 0
let user: LabUser

/** A device has its own modules, its own session and its own database. */
async function device(disk = new IDBFactory()) {
  vi.resetModules()
  const d = {
    disk,
    dexie: await import('./dexie'),
    recurring: await import('./recurring'),
    sync: await import('./sync'),
    entries: await import('./entries'),
    supabase: (await import('./supabase')).supabase,
  }
  const { error } = await d.supabase.auth.signInWithPassword(user)
  if (error) throw error
  Dexie.dependencies = { indexedDB: disk, IDBKeyRange }
  await d.dexie.openForUser(user.id)
  await d.sync.syncNow()
  return d
}
type Device = Awaited<ReturnType<typeof device>>

async function template(d: Device, over: Record<string, unknown>) {
  const { data: env } = await d.supabase
    .from('envelopes')
    .insert({ name: 'Needs', share_bp: 10000 })
    .select('id')
    .single()
  const { data: category } = await d.supabase
    .from('categories')
    .insert({ name: 'Rent', envelope_id: env!.id })
    .select('id')
    .single()
  const { error } = await d.supabase.from('recurring_templates').insert({
    kind: 'expense',
    category_id: category!.id,
    amount_centavos: 50000,
    note: 'Rent',
    money_type: 'online',
    ...over,
  })
  if (error) throw error
  await d.sync.syncNow()
}
async function server(d: Device) {
  const { data: rows } = await d.supabase
    .from('entries')
    .select('group_id, amount_centavos, occurred_at, voided_at')
    .order('occurred_at')
  const { data: templates } = await d.supabase.from('recurring_templates').select('next_run_on')
  return {
    days: rows!.map((r) => r.occurred_at.slice(0, 10)),
    groups: new Set(rows!.map((r) => r.group_id)).size,
    live: rows!.filter((r) => !r.voided_at).length,
    next: templates![0].next_run_on as string,
  }
}
const drafts = async (d: Device) =>
  (await (await d.dexie.localDb()).financialJournal.where('status').equals('conflict').toArray())
    .length

beforeEach(() => {
  user = users[turn++]
  rules = []
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T09:00:00+08:00'))
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    const at = rules.findIndex((r) => r.path.test(path) && (!r.method || r.method === init?.method))
    const rule = at < 0 ? undefined : rules.splice(at, 1)[0]
    if (rule?.act === 'offline') throw new TypeError('Failed to fetch')
    if (rule?.act === 'refuse')
      return new Response(JSON.stringify({ code: '23514', message: 'refused for the test' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    const response = await realFetch(input, init)
    if (rule?.act === 'lose reply') throw new TypeError('Failed to fetch')
    return response
  }
})
afterEach(() => {
  globalThis.fetch = realFetch
  vi.useRealTimers()
})

const push = /apply_financial_operation$/
const cursor = /recurring_templates$/

describe.skipIf(!users.length)('automatic postings on the server', () => {
  it('retries a month the server refused, and never skips it', async () => {
    const a = await device()
    await template(a, { day_of_month: 1, next_run_on: '2026-12-01' })
    rules = [{ path: push, act: 'refuse' }]
    const first = await a.recurring.runCatchUp()
    expect(await server(a)).toMatchObject({ groups: 0, next: '2026-12-01' })
    expect(first.warnings.join()).not.toContain('Waiting for accepted')
    expect(first.postedCount).toBe(0)
    await a.recurring.runCatchUp()
    expect(await server(a)).toMatchObject({ days: ['2026-12-01'], live: 1, next: '2027-01-01' })
  })

  it('survives a failed date update and a lost reply', async () => {
    const a = await device()
    await template(a, { day_of_month: 1, next_run_on: '2026-11-01' })
    rules = [
      { path: push, act: 'lose reply' },
      { path: cursor, method: 'PATCH', act: 'offline' },
    ]
    await a.recurring.runCatchUp()
    // Second open: both months are saved, but moving the date fails.
    const second = await device(a.disk)
    await second.recurring.runCatchUp()
    expect(await server(second)).toMatchObject({ live: 2, next: '2026-11-01' })
    const again = await device(a.disk)
    await again.recurring.runCatchUp()
    expect(await server(again)).toMatchObject({
      days: ['2026-11-01', '2026-12-01'],
      live: 2,
      next: '2027-01-01',
    })
    expect(await (await again.dexie.localDb()).outbox.count()).toBe(0)
    expect(await drafts(again)).toBe(0)
  })

  it('posts once when two devices catch up together', async () => {
    const a = await device()
    await template(a, { day_of_month: 1, next_run_on: '2026-10-01' })
    const b = await device()
    await Promise.all([a.recurring.runCatchUp(), b.recurring.runCatchUp()])
    await a.recurring.runCatchUp()
    await b.recurring.runCatchUp()
    expect(await server(a)).toMatchObject({ groups: 3, live: 3, next: '2027-01-01' })
    for (const d of [a, b]) {
      await d.sync.syncNow()
      expect((await (await d.dexie.localDb()).entries.toArray()).length).toBe(3)
      expect(await (await d.dexie.localDb()).outbox.count()).toBe(0)
      expect(await drafts(d)).toBe(0)
    }
  })

  it('keeps every month when the 31st does not exist', async () => {
    const a = await device()
    await template(a, { day_of_month: 31, next_run_on: '2026-08-31' })
    await a.recurring.runCatchUp()
    expect(await server(a)).toMatchObject({
      days: ['2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30'],
      next: '2026-12-31',
    })
  })

  it('does not bring back a posting that was removed on purpose', async () => {
    const a = await device()
    await template(a, { day_of_month: 1, next_run_on: '2026-12-01' })
    rules = [{ path: cursor, method: 'PATCH', act: 'offline' }]
    const first = await a.recurring.runCatchUp()
    await a.entries.voidGroup(first.postedGroupIds[0], 'not paid')
    await a.sync.syncNow()
    await a.recurring.runCatchUp()
    const b = await device()
    await b.recurring.runCatchUp()
    expect(await server(b)).toMatchObject({ groups: 1, live: 0, next: '2027-01-01' })
  })
})
