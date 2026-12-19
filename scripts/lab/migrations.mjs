import { REPO } from './paths.mjs'
// Checks the local stand-in with the real client, then races resets on real Postgres.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { startDatabase } from './db.mjs'
import { createLab } from './rest.mjs'
const repo = REPO
const { createClient } = createRequire(repo + '/package.json')('@supabase/supabase-js')
const PORT = 46591
const done = []
const ok = (name) => {
  done.push(name)
  console.log('ok  ', name)
}
const db = await startDatabase({ repo, upTo: '014' })
const users = ['a', 'b', 'old'].map((n) => ({
  id: randomUUID(),
  email: `${n}@lab.test`,
  password: 'synthetic-pass',
}))
const lab = createLab({ tx: db.tx, users })
let failed = false
try {
  for (const u of users) await db.addUser(u.id)
  const [a, b, old] = users
  // An account with money that predates 015 to 017.
  const oldEnv = randomUUID(),
    oldRow = randomUUID()
  await db.admin('insert into public.envelopes(id,user_id,name) values($1,$2,$3)', [
    oldEnv,
    old.id,
    'Needs',
  ])
  await db.admin(
    "insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,occurred_at) values($1,$2,$1,'income',$3,500000,now())",
    [oldRow, old.id, oldEnv],
  )
  await db.apply('015', '017')
  ok('migrations 001-014 then 015-017 apply on PostgreSQL 18')
  await lab.listen(PORT)
  const device = async (user, ua, stamp) => {
    const c = createClient(`http://127.0.0.1:${PORT}`, 'offline-synthetic', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        headers: {
          'User-Agent': ua,
          'X-Client-Info': 'tin-ledger/2',
          'X-Tin-Goals': '1',
          'X-Tin-Schedules': '1',
          ...(stamp ?? {}),
        },
      },
    })
    const { error } = await c.auth.signInWithPassword({
      email: user.email,
      password: user.password,
    })
    assert.equal(error, null)
    return c
  }
  const stamp = (u, g) => ({ 'x-tin-owner': u.id, 'x-tin-generation': String(g) })
  const row = (env, amount) => {
    const id = randomUUID()
    return {
      id,
      group_id: id,
      kind: amount < 0 ? 'expense' : 'income',
      envelope_id: env,
      category_id: null,
      amount_centavos: amount,
      note: null,
      occurred_at: new Date().toISOString(),
    }
  }
  const good = (r, what) => {
    assert.equal(r.error, null, what + ': ' + JSON.stringify(r.error))
    return r.data
  }

  // An old client with no generation header still works at generation zero.
  const legacy = await device(old, 'old')
  good(
    await legacy.from('entries').upsert([row(oldEnv, -10000)], { ignoreDuplicates: true }),
    'legacy write',
  )
  assert.equal((await legacy.from('entries').select('id')).data.length, 2)
  ok('upgraded account keeps its money and generation zero accepts an unstamped client')

  const A = await device(a, 'dev-a', stamp(a, 0)),
    B = await device(a, 'dev-b', stamp(a, 0))
  const env = good(
    await A.from('envelopes')
      .upsert([{ name: 'Needs', share_bp: 10000 }], {
        onConflict: 'user_id,name',
        ignoreDuplicates: true,
      })
      .select('id')
      .single(),
    'seed',
  ).id
  const same = row(env, 500000)
  for (let i = 0; i < 2; i++)
    good(await A.from('entries').upsert([same], { ignoreDuplicates: true }), 'insert')
  const page = good(
    await B.from('entries')
      .select('id, updated_at')
      .order('updated_at')
      .order('id')
      .limit(1000)
      .or(
        `updated_at.gt.1970-01-01T00:00:00Z,and(updated_at.eq.1970-01-01T00:00:00Z,id.gt.${randomUUID()})`,
      ),
    'page',
  )
  assert.equal(page.length, 1)
  assert.equal((await B.from('envelopes').select('id', { count: 'exact', head: true })).count, 1)
  ok('replayed insert lands once; paging filter and exact count work')

  const stranger = await device(b, 'dev-c', stamp(b, 0))
  assert.equal((await stranger.from('entries').select('id')).data.length, 0)
  assert.equal((await stranger.rpc('require_ledger_generation')).error.code, '42501')
  assert.equal((await stranger.rpc('reset_account_before_generation')).error.code, '42501')
  assert.equal((await stranger.from('ledger_generations').select('*')).error.code, '42501')
  ok('other owner sees nothing; private helpers and generation table are denied')

  const wrongOwner = await device(a, 'dev-x', stamp(b, 0))
  assert.equal(
    (await wrongOwner.from('entries').upsert([row(env, -1)], { ignoreDuplicates: true })).error
      .code,
    'PT409',
  )
  ok('owner header mismatch is refused')

  // B has passed its generation check and its push is in transit while A resets.
  const held = lab.arm({ ua: 'dev-b', method: 'POST', path: /\/entries/ })
  const stale = row(env, -10000)
  const push = B.from('entries')
    .upsert([stale], { ignoreDuplicates: true })
    .then((r) => r)
  await held.reached
  assert.equal(good(await A.rpc('reset_account'), 'reset').generation, 1)
  held.release()
  const refused = await push
  assert.equal(refused.error.code, 'PT409')
  assert.equal(refused.status, 409)
  assert.equal(
    (await db.admin('select count(*)::int n from public.entries where user_id=$1', [a.id]))[0].n,
    0,
  )
  ok('in-transit push after reset gets HTTP 409 PT409 and writes nothing')

  // Every unguarded direct write path must refuse the old generation too.
  for (const [name, run] of Object.entries({
    entries_update: () => B.from('envelopes').insert({ name: 'Late' }),
    categories: () => B.from('categories').insert({ name: 'Late', envelope_id: env }),
    recurring: () =>
      B.from('recurring_templates').insert({
        kind: 'income',
        amount_centavos: 100,
        day_of_month: 1,
        next_run_on: '2026-12-01',
      }),
    checkin: () =>
      B.from('checkin_days').upsert([{ day_key: '2026-12-19' }], {
        onConflict: 'user_id,day_key',
        ignoreDuplicates: true,
      }),
    streak: () => B.from('streak_saves').insert({ day_key: '2026-12-18' }),
    financial: () => B.rpc('apply_financial_operation', { p_operation: { id: randomUUID() } }),
    reset: () => B.rpc('reset_account'),
  }))
    assert.equal((await run()).error?.code, 'PT409', name)
  const week = await B.from('profiles').update({ week_start: 'sunday' }).eq('id', a.id)
  console.log('note stale profiles.week_start write ->', week.error?.code ?? 'accepted')
  ok('stale envelopes, categories, templates, habits, commands and reset are refused')

  // Real parallel connections: several resets and a burst of writes at once.
  const A1 = await device(a, 'dev-a1', stamp(a, 1))
  const env1 = good(
    await A1.from('envelopes').insert({ name: 'Needs' }).select('id').single(),
    'reseed',
  ).id
  const [resets, writes] = await Promise.all([
    Promise.all(Array.from({ length: 4 }, () => A1.rpc('reset_account').then((r) => r))),
    Promise.all(
      Array.from({ length: 12 }, () =>
        A1.from('entries')
          .upsert([row(env1, 100)], { ignoreDuplicates: true })
          .then((r) => r),
      ),
    ),
  ])
  assert.equal(resets.filter((r) => !r.error).length, 1)
  assert.ok(resets.filter((r) => r.error).every((r) => r.error.code === 'PT409'))
  const codes = {}
  for (const w of writes) {
    const k = w.error?.code ?? 'accepted'
    codes[k] = (codes[k] ?? 0) + 1
  }
  console.log('note burst outcomes ->', JSON.stringify(codes))
  assert.equal(
    (await db.admin('select count(*)::int n from public.entries where user_id=$1', [a.id]))[0].n,
    0,
  )
  ok('four parallel resets advance once and no racing write survives')
} catch (error) {
  failed = true
  console.error('FAILED', error)
  console.error(
    lab.log
      .slice(-4)
      .map((l) => [l.device, l.method, l.path, l.status, l.code].join(' '))
      .join('\n'),
  )
} finally {
  await lab.close().catch(() => {})
  await db.stop()
}
console.log(`${done.length} checks passed${failed ? ', then a failure' : ''}`)
process.exit(failed ? 1 : 0)
