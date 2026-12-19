// Milestone 1 in real browsers. Usage: node reset.mjs [scenario ...]
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { startDatabase } from './db.mjs'
import { createLab } from './rest.mjs'
import { buildApp, newProfile, REPO, serveApp } from './app.mjs'
import { OUT } from './paths.mjs'
const API = 46582,
  WEB = 46583,
  BASE = `http://127.0.0.1:${WEB}`
const dist = OUT + '/dist'
const [db] = await Promise.all([
  startDatabase({ repo: REPO, port: 55440 }),
  process.env.REUSE ? null : buildApp(dist, API),
])
const users = []
const lab = createLab({ tx: db.tx, users })
await lab.listen(API)
const stopWeb = await serveApp(dist, WEB)
const PASS = 'synthetic-pass'
async function account(name, extra = {}) {
  const user = { id: randomUUID(), email: `${name}@lab.test`, password: PASS, ...extra }
  users.push(user)
  await db.addUser(user.id)
  return user
}
async function until(what, read, want, ms = 15000) {
  const end = Date.now() + ms
  let last
  for (;;) {
    try {
      last = await read()
      if (want(last)) return last
    } catch (e) {
      last = e.message
    }
    if (Date.now() > end)
      throw new Error(`timed out: ${what}; last saw ${JSON.stringify(last)?.slice(0, 300)}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}
async function login(page, user) {
  await page.goto(BASE + '/')
  await page.getByLabel('Email').fill(user.email)
  await page.locator('#login-password').fill(PASS)
  await page.getByRole('button', { name: 'Log in' }).click()
}
const ready = (page) => page.getByRole('heading', { name: 'Envelopes', exact: true }).waitFor()
const seeded = (u, g) =>
  until(
    `seeded at generation ${g}`,
    () => server(u),
    (x) => x.generation === g && x.envelopes === 3 && x.categories === 8,
  )
async function enter(page, u, g = 0) {
  await login(page, u)
  await ready(page)
  await seeded(u, g)
}
const total = (page) =>
  page
    .locator('main')
    .getByText('Total balance')
    .locator('..')
    .locator('strong')
    .first()
    .innerText()
const showsTotal = (page, text) =>
  until(
    `total ${text}`,
    () => total(page),
    (t) => t === text,
  )
async function spend(page, pesos) {
  await page.getByRole('button', { name: 'Add an entry' }).click()
  const sheet = page.getByRole('dialog')
  await sheet.getByLabel('Amount in pesos').fill(String(pesos))
  await sheet.getByRole('button', { name: 'Online', exact: true }).click()
  await sheet.getByRole('button', { name: 'Food' }).click()
  await sheet.waitFor({ state: 'hidden' })
}
async function reset(page, u) {
  await clickReset(page)
  await seeded(u, 1)
}
async function clickReset(page) {
  await page.goto(BASE + '/settings')
  await page.getByRole('button', { name: /Reset this account/ }).click()
  await page.getByLabel('Type RESET to confirm').fill('RESET')
  await page.getByRole('button', { name: 'Erase everything' }).click()
}
/** Raw read of the browser database, independent of app code. */
const local = (page, name) =>
  page.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return null
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open(name)
      r.onsuccess = () => res(r.result)
      r.onerror = () => rej(r.error)
    })
    const out = { version: db.version }
    const tx = db.transaction([...db.objectStoreNames], 'readonly')
    await Promise.all(
      [...db.objectStoreNames].map(
        (s) =>
          new Promise((res) => {
            const r = tx.objectStore(s).getAll()
            r.onsuccess = () => {
              out[s] = r.result
              res()
            }
          }),
      ),
    )
    db.close()
    return out
  }, name)
const store = (u) => 'tin-local:' + u.id
const meta = (l, key) => l?.meta.find((m) => m.key === key)?.value
const server = async (u) => ({
  rows: await db.admin(
    'select id,amount_centavos::int amount from public.entries where user_id=$1 and voided_at is null order by created_at',
    [u.id],
  ),
  envelopes: (
    await db.admin('select count(*)::int n from public.envelopes where user_id=$1', [u.id])
  )[0].n,
  categories: (
    await db.admin('select count(*)::int n from public.categories where user_id=$1', [u.id])
  )[0].n,
  generation:
    (
      await db.admin('select generation::int g from public.ledger_generations where user_id=$1', [
        u.id,
      ])
    )[0]?.g ?? 0,
})
async function deposit(u, centavos, count = 1) {
  const env = (
    await db.admin("select id from public.envelopes where user_id=$1 and name='Needs'", [u.id])
  )[0].id
  await db.admin(
    "insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,money_type,occurred_at) select g,$1,g,'income',$2,$3,'online',now()-interval '1 hour' from (select gen_random_uuid() g from generate_series(1,$4)) x",
    [u.id, env, centavos, count],
  )
}
const moneyWrites = (ua) =>
  lab.log.filter(
    (l) =>
      l.device === ua &&
      (/apply_financial_operation/.test(l.path) ||
        (/\/rest\/v1\/entries/.test(l.path) && l.method !== 'GET')),
  )

const scenarios = {
  async stale({ open, check }) {
    const u = await account('stale')
    const a = await open('stale-a'),
      b = await open('stale-b')
    await enter(a.page, u)
    await deposit(u, 500000)
    await login(b.page, u)
    await ready(b.page)
    await showsTotal(b.page, '₱5,000.00')
    const tab2 = await b.context.newPage()
    await tab2.goto(BASE + '/')
    await ready(tab2)
    await showsTotal(tab2, '₱5,000.00')
    await b.context.setOffline(true)
    await spend(b.page, 100)
    await showsTotal(b.page, '₱4,900.00')
    const queued = (await local(b.page, store(u))).outbox
    check('one offline expense is queued', queued.length === 1, queued.length)
    // A half-finished form in the other tab must not survive the reset.
    await tab2.getByRole('button', { name: 'Add an entry' }).click()
    await tab2.getByRole('dialog').getByLabel('Amount in pesos').fill('77')
    await reset(a.page, u)
    await ready(a.page)
    await showsTotal(a.page, '₱0.00')
    const before = moneyWrites('stale-b').length
    await b.context.setOffline(false)
    await showsTotal(b.page, '₱0.00')
    const l = await until(
      'B reaches generation 1',
      () => local(b.page, store(u)),
      (x) => meta(x, 'generation') === '1',
    )
    check(
      'B sends zero stale money writes',
      moneyWrites('stale-b').length === before,
      moneyWrites('stale-b')
        .slice(before)
        .map((w) => w.status),
    )
    check(
      'B queue is empty and draft is kept once',
      l.outbox.length === 0 && l.recovery.length === 1 && l.recovery[0].queue.length === 1,
      { outbox: l.outbox.length, recovery: l.recovery.length },
    )
    check(
      'recovered command is identical',
      JSON.stringify(l.recovery[0]?.queue[0]?.payload) === JSON.stringify(queued[0].payload),
    )
    const after = await until(
      'B rebuilt envelopes',
      () => local(b.page, store(u)),
      (x) => x.envelopes.length === 3,
    )
    check('B holds no old entries', after.entries.length === 0, after.entries.length)
    await until(
      'second tab shows the new ledger',
      () => total(tab2),
      (t) => t === '₱0.00',
    ).then(
      () => check('second tab refreshes', true),
      (e) => check('second tab refreshes', false, e.message),
    )
    const open2 = await tab2.getByRole('dialog').count()
    check('second tab closes its stale form', open2 === 0, `${open2} dialog open`)
    await b.page.goto(BASE + '/settings')
    const [file] = await Promise.all([
      b.page.waitForEvent('download'),
      b.page.getByRole('button', { name: 'Export recovery drafts' }).click(),
    ])
    const text = readFileSync(await file.path(), 'utf8'),
      id = JSON.stringify(queued[0].payload).match(/"id":"([^"]+)"/)[1]
    check('export holds the original ID and amount', text.includes(id) && text.includes('-10000'))
    check('server holds nothing from the old ledger', (await server(u)).rows.length === 0)
  },
  async push({ open, check }) {
    const u = await account('push')
    const a = await open('push-a'),
      b = await open('push-b')
    await enter(a.page, u)
    await deposit(u, 500000)
    await login(b.page, u)
    await ready(b.page)
    await showsTotal(b.page, '₱5,000.00')
    const hold = lab.arm({
      ua: 'push-b',
      method: 'POST',
      path: /apply_financial_operation|\/rest\/v1\/entries/,
    })
    await spend(b.page, 100)
    await hold.reached
    const id = JSON.stringify((await local(b.page, store(u))).outbox[0].payload).match(
      /"id":"([^"]+)"/,
    )[1]
    await reset(a.page, u)
    hold.release()
    const refused = await until(
      'refusal',
      async () => moneyWrites('push-b').at(-1),
      (w) => w?.status,
    )
    check(
      'held push is refused with PT409',
      refused.status === 409 && refused.code === 'PT409',
      refused.status + ' ' + refused.code,
    )
    const mid = await local(b.page, store(u))
    check(
      'refusal is not a permanent rejection',
      !mid.financialJournal.some((j) => j.status === 'conflict') &&
        !mid.recovery.some((r) => r.drafts.some((d) => d.status === 'conflict')),
    )
    // No reload and no tap: does the open app recover by itself?
    const alone = await until(
      'self recovery',
      () => local(b.page, store(u)),
      (x) => meta(x, 'generation') === '1',
      6000,
    ).then(
      () => true,
      () => false,
    )
    check(
      'B recovers without a nudge',
      alone,
      alone ? '' : 'stays on the old ledger until focus, reload or another write',
    )
    if (!alone) await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    const l = await until(
      'B rebuilt',
      () => local(b.page, store(u)),
      (x) => meta(x, 'generation') === '1' && x.envelopes.length === 3,
    )
    check(
      'command is in recovery and queue is empty',
      l.outbox.length === 0 && JSON.stringify(l.recovery).includes(id),
    )
    await showsTotal(b.page, '₱0.00')
    check('server kept nothing stale', (await server(u)).rows.length === 0)
  },
  async pull({ open, check }) {
    const u = await account('pull')
    const a = await open('pull-a'),
      b = await open('pull-b')
    await enter(a.page, u)
    await deposit(u, 100, 1500)
    const hold = lab.arm({ ua: 'pull-b', method: 'GET', path: /\/rest\/v1\/entries/, skip: 1 })
    await login(b.page, u)
    await hold.reached
    await reset(a.page, u)
    hold.release()
    const l = await until(
      'B settles',
      () => local(b.page, store(u)),
      (x) => meta(x, 'generation') === '1' && x.envelopes.length === 3,
    )
    check('no row from the first page survives', l.entries.length === 0, l.entries.length)
    await ready(b.page)
    await showsTotal(b.page, '₱0.00')
    const ids = (await db.admin('select id from public.envelopes where user_id=$1', [u.id]))
      .map((r) => r.id)
      .sort()
      .join()
    check(
      'B shows the new envelopes',
      l.envelopes
        .map((e) => e.id)
        .sort()
        .join() === ids,
    )
  },
  async lostReply({ open, check }) {
    const u = await account('lost')
    const a = await open('lost-a')
    await enter(a.page, u)
    await deposit(u, 500000)
    await a.page.reload()
    await showsTotal(a.page, '₱5,000.00')
    const drop = lab.arm({
      ua: 'lost-a',
      path: /rpc\/reset_account$/,
      when: 'after',
      action: 'drop',
    })
    await clickReset(a.page)
    await drop.reached
    await until(
      'old ledger leaves the device',
      () => local(a.page, store(u)),
      (x) => meta(x, 'generation') === '1',
    )
    const s = await until(
      'starter envelopes return',
      () => server(u),
      (x) => x.envelopes === 3 && x.categories === 8,
      6000,
    ).catch(() => server(u))
    check('account is seeded after a lost reply', s.envelopes === 3 && s.categories === 8, s)
    const said = await a.page
      .getByText(/has been reset/)
      .waitFor({ timeout: 5000 })
      .then(
        () => true,
        () => false,
      )
    check('person is told it was reset, not to try again', said)
    // Retry exactly as a person would.
    if (
      (await a.page.getByRole('button', { name: /Reset this account/ }).count()) ||
      (await a.page.getByLabel('Type RESET to confirm').count())
    )
      check('screen still offers reset after an unknown result', true)
    await a.page.goto(BASE + '/')
    await ready(a.page).catch(() => {})
    const end = await until(
      'seed after reload',
      () => server(u),
      (x) => x.envelopes === 3,
    ).catch(() => server(u))
    check(
      'one reset only, and reload leaves a usable account',
      end.generation === 1 && end.envelopes === 3,
      end,
    )
  },
  async lostLine({ open, check }) {
    const u = await account('line')
    const a = await open('line-a')
    await enter(a.page, u)
    await deposit(u, 500000)
    await a.page.reload()
    await showsTotal(a.page, '₱5,000.00')
    const hold = lab.arm({
      ua: 'line-a',
      path: /rpc\/reset_account$/,
      when: 'after',
      action: 'holdDrop',
    })
    await clickReset(a.page)
    await hold.reached
    await a.context.setOffline(true)
    hold.release()
    const said = await a.page
      .getByText(/could not confirm whether the reset finished/)
      .waitFor({ timeout: 8000 })
      .then(
        () => true,
        () => false,
      )
    check('unknown result is described as unknown', said)
    await a.context.setOffline(false)
    const s = await seeded(u, 1).catch(() => server(u))
    check('reconnecting finishes the same reset', s.generation === 1 && s.envelopes === 3, s)
    await a.page.goto(BASE + '/')
    await ready(a.page)
    await showsTotal(a.page, '₱0.00')
  },
  async seedCut({ open, check }) {
    const u = await account('cut')
    const a = await open('cut-a')
    await enter(a.page, u)
    await deposit(u, 500000)
    await a.page.reload()
    await showsTotal(a.page, '₱5,000.00')
    const cut = lab.arm({
      ua: 'cut-a',
      method: 'POST',
      path: /\/rest\/v1\/categories/,
      action: 'drop',
    })
    await clickReset(a.page)
    await cut.reached
    const s = await seeded(u, 1).then(
      () => server(u),
      () => server(u),
    )
    check(
      'setup cut between envelopes and categories repairs itself',
      s.envelopes === 3 && s.categories === 8 && s.generation === 1,
      s,
    )
    await a.page.goto(BASE + '/')
    await ready(a.page)
    await showsTotal(a.page, '₱0.00')
    await spend(a.page, 20)
    await showsTotal(a.page, '-₱20.00')
    check('an expense can be filed straight after', true)
  },
  async killed({ open, check }) {
    const u = await account('killed')
    const a = await open('killed-a')
    await enter(a.page, u)
    await deposit(u, 500000)
    await a.page.reload()
    await showsTotal(a.page, '₱5,000.00')
    const hold = lab.arm({ ua: 'killed-a', path: /rpc\/reset_account$/, when: 'after' })
    await clickReset(a.page)
    await hold.reached
    await a.context.close()
    hold.release()
    const again = await open('killed-a', a.profile)
    await again.page.goto(BASE + '/')
    await ready(again.page)
    await showsTotal(again.page, '₱0.00')
    const l = await until(
      'rebuild',
      () => local(again.page, store(u)),
      (x) => meta(x, 'generation') === '1' && x.envelopes.length === 3,
    )
    const s = await server(u)
    check(
      'reopening rebuilds once',
      s.generation === 1 && s.envelopes === 3 && l.entries.length === 0,
      s,
    )
  },
  async offlineBoot({ open, check }) {
    const u = await account('boot')
    const a = await open('boot-a'),
      b = await open('boot-b')
    await enter(a.page, u)
    await deposit(u, 500000)
    await login(b.page, u)
    await ready(b.page)
    await showsTotal(b.page, '₱5,000.00')
    await b.page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
    await b.page.reload()
    await ready(b.page)
    await b.context.setOffline(true)
    await b.page.reload()
    await ready(b.page)
    await showsTotal(b.page, '₱5,000.00')
    check('cold start works offline with the last snapshot', true)
    await spend(b.page, 100)
    await reset(a.page, u)
    // The new pull fails: old figures must still go once the reset is known.
    const broken = lab.arm({
      ua: 'boot-b',
      method: 'GET',
      path: /\/rest\/v1\/entries/,
      action: 'drop',
    })
    await b.context.setOffline(false)
    await broken.reached
    await showsTotal(b.page, '₱0.00').then(
      () => check('old balance goes even when the new pull fails', true),
      (e) => check('old balance goes even when the new pull fails', false, e.message),
    )
    check('no stale write after an offline boot', moneyWrites('boot-b').length === 0)
    await b.page.evaluate(() => window.dispatchEvent(new Event('online')))
    const l = await until(
      'rebuild',
      () => local(b.page, store(u)),
      (x) => x.envelopes.length === 3,
    )
    check('draft kept', l.recovery.length === 1 && l.outbox.length === 0)
  },
  async owners({ open, check }) {
    const A = await account('owner-a'),
      B = await account('owner-b')
    const setup = await open('owners-setup')
    await enter(setup.page, A)
    const env = (
      await db.admin("select id from public.envelopes where user_id=$1 and name='Needs'", [A.id])
    )[0].id
    const cat = (
      await db.admin("select id from public.categories where user_id=$1 and name='Food'", [A.id])
    )[0].id
    const d = await open('owners-d')
    await d.page.goto(BASE + '/manifest.webmanifest')
    const ids = [randomUUID(), randomUUID()]
    // The store exactly as the previous release left it: Dexie v4 is IndexedDB 40.
    await d.page.evaluate(
      async ({ owner, env, cat, ids }) => {
        const db = await new Promise((res, rej) => {
          const r = indexedDB.open('tin-local', 40)
          r.onerror = () => rej(r.error)
          r.onupgradeneeded = () => {
            const x = r.result,
              e = x.createObjectStore('entries', { keyPath: 'id' })
            e.createIndex('group_id', 'group_id')
            e.createIndex('occurred_at', 'occurred_at')
            e.createIndex('[occurred_at+id]', ['occurred_at', 'id'])
            x.createObjectStore('envelopes', { keyPath: 'id' }).createIndex(
              'sort_order',
              'sort_order',
            )
            x.createObjectStore('categories', { keyPath: 'id' }).createIndex('name', 'name')
            x.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
            x.createObjectStore('meta', { keyPath: 'key' })
            x.createObjectStore('streakSaves', { keyPath: 'day_key' })
            x.createObjectStore('checkIns', { keyPath: 'day_key' }).createIndex('synced', 'synced')
            x.createObjectStore('obligations', { keyPath: 'id' }).createIndex(
              'origin_group_id',
              'origin_group_id',
            )
            x.createObjectStore('audit', { keyPath: 'id' }).createIndex('group_id', 'group_id')
            x.createObjectStore('financialJournal', { keyPath: 'id' }).createIndex(
              'status',
              'status',
            )
          }
          r.onsuccess = () => res(r.result)
        })
        const tx = db.transaction([...db.objectStoreNames], 'readwrite'),
          put = (s, v) => tx.objectStore(s).put(v)
        put('meta', { key: 'owner', value: owner })
        put('meta', { key: 'entriesCursor', value: '2026-12-18T00:00:00+00:00' })
        put('envelopes', {
          id: env,
          name: 'Needs',
          share_bp: 7000,
          sort_order: 0,
          color: null,
          archived_at: null,
        })
        put('categories', {
          id: cat,
          envelope_id: env,
          name: 'Food',
          emoji: null,
          archived_at: null,
        })
        ids.forEach((id, i) => {
          const row = {
            id,
            group_id: id,
            kind: 'expense',
            envelope_id: env,
            category_id: cat,
            amount_centavos: -10000,
            note: 'private to A',
            occurred_at: `2026-12-18T0${i + 1}:00:00.000Z`,
            money_type: 'online',
          }
          put('entries', { ...row, voided_at: null, void_reason: null })
          put('outbox', {
            seq: 7 + i,
            created_at: row.occurred_at,
            attempts: 0,
            last_error: null,
            payload: { op: 'insert_entries', rows: [row] },
          })
        })
        await new Promise((res, rej) => {
          tx.oncomplete = res
          tx.onerror = () => rej(tx.error)
        })
        db.close()
      },
      { owner: A.id, env, cat, ids },
    )
    const hold = lab.arm({ ua: 'owners-d', path: /rpc\/ledger_generation$/ })
    await login(d.page, A)
    await ready(d.page)
    await hold.reached
    check(
      'v4 money shows after the upgrade',
      (await total(d.page)) === '-₱200.00' || (await total(d.page)) === '−₱200.00',
      await total(d.page),
    )
    // A's session expires while sync is in flight.
    lab.revokeSessions()
    await d.page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('sb-')) localStorage.removeItem(k)
    })
    await d.page.reload()
    hold.release()
    await d.page.getByLabel('Email').waitFor()
    const kept = await local(d.page, 'tin-local')
    check(
      'expiry keeps both queued writes and their order',
      kept.version === 50 &&
        kept.outbox.map((o) => o.payload.rows[0].id).join() === ids.join() &&
        kept.outbox[0].seq === 7,
      { version: kept.version, seq: kept.outbox.map((o) => o.seq) },
    )
    await login(d.page, B)
    await ready(d.page)
    await showsTotal(d.page, '₱0.00')
    await d.page.goto(BASE + '/history')
    await d.page.locator('main').waitFor()
    check('B never sees A', !(await d.page.locator('body').innerText()).includes('private to A'))
    const second = await d.context.newPage()
    await second.goto(BASE + '/')
    await ready(second)
    await d.context.close()
    const back = await open('owners-d', d.profile)
    await back.page.goto(BASE + '/')
    await ready(back.page)
    await showsTotal(back.page, '₱0.00')
    check('restart stays on B', true)
    check(
      'nothing of A left as B',
      !lab.log.some(
        (l) => l.device === 'owners-d' && l.sub === B.id && ids.some((id) => l.body?.includes(id)),
      ),
    )
    // Switch owner in one tab while the other tab stays open.
    const other = await back.context.newPage()
    await other.goto(BASE + '/')
    await ready(other)
    await back.page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('sb-')) localStorage.removeItem(k)
    })
    await login(back.page, A)
    await ready(back.page)
    await showsTotal(back.page, '-₱200.00')
    const s = await until(
      'A drains',
      () => server(A),
      (x) => x.rows.length >= 2,
    )
    const pushed = moneyWrites('owners-d')
      .filter((w) => w.status < 300)
      .flatMap((w) => ids.filter((id) => w.body.includes(id)))
    check(
      'two original IDs land once, in order',
      pushed.join() === ids.join() &&
        s.rows.length === 2 &&
        s.rows.reduce((n, r) => n + r.amount, 0) === -20000,
      { pushed: pushed.length, rows: s.rows },
    )
    await showsTotal(other, '-₱200.00').then(
      () => check('other tab follows the owner switch', true),
      (e) => check('other tab follows the owner switch', false, e.message),
    )
  },
  async mfa({ open, check }) {
    const A = await account('mfa-a'),
      B = await account('mfa-b')
    const d = await open('mfa-d')
    await enter(d.page, A)
    await deposit(A, 500000)
    await d.page.reload()
    await showsTotal(d.page, '₱5,000.00')
    await d.context.setOffline(true)
    await spend(d.page, 100)
    await showsTotal(d.page, '₱4,900.00')
    A.totp = randomUUID()
    await d.page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('sb-')) localStorage.removeItem(k)
    })
    await d.context.setOffline(false)
    await login(d.page, A)
    await d.page.getByLabel('Authenticator code').waitFor()
    check(
      'ledger is hidden at the code screen',
      !(await d.page.locator('body').innerText()).includes('₱'),
    )
    await d.page.getByRole('button', { name: /Sign out/ }).click()
    await d.page.getByLabel('Email').waitFor()
    await login(d.page, B)
    await ready(d.page)
    await showsTotal(d.page, '₱0.00')
    check(
      'leaving the code screen keeps the queued expense',
      (await local(d.page, store(A))).outbox.length === 1,
    )
    await d.page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('sb-')) localStorage.removeItem(k)
    })
    await login(d.page, A)
    await d.page.getByLabel('Authenticator code').fill('123456')
    await d.page.getByRole('button', { name: 'Verify' }).click()
    await ready(d.page)
    await until(
      'A drains',
      () => server(A),
      (x) => x.rows.length === 2,
    )
    await showsTotal(d.page, '₱4,900.00')
    check('expense lands once after the code', true)
  },
}

const wanted = process.argv.slice(2),
  queue = Object.entries(scenarios).filter(([n]) => !wanted.length || wanted.includes(n))
const results = []
async function worker() {
  for (let next; (next = queue.shift());) {
    const [name, run] = next,
      contexts = [],
      profiles = new Set(),
      lines = [],
      errors = [],
      t = Date.now()
    const open = async (ua, profile = newProfile(ua)) => {
      profiles.add(profile)
      const context = await profile.open()
      contexts.push(context)
      const page = context.pages()[0] ?? (await context.newPage())
      context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)))
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('dialog', (x) => x.accept())
      return { context, page, profile }
    }
    const check = (what, pass, detail) => lines.push({ what, pass: !!pass, detail })
    try {
      await run({ open, check })
    } catch (e) {
      const text = await contexts
        .at(-1)
        ?.pages()[0]
        ?.locator('body')
        .innerText()
        .catch(() => '')
      lines.push({
        what: 'scenario ran to the end',
        pass: false,
        detail:
          e.message.split('\n')[0] +
          ' | at ' +
          (e.stack.match(/m1\.mjs:\d+/) ?? '') +
          ' | screen: ' +
          (text ?? '').replace(/\s+/g, ' ').slice(0, 220),
      })
    }
    if (errors.length)
      lines.push({
        what: 'no uncaught page errors',
        pass: false,
        detail: [...new Set(errors)].slice(0, 3),
      })
    for (const c of contexts) await c.close().catch(() => {})
    for (const p of profiles) p.remove()
    results.push({ name, lines })
    console.log(`\n${name} (${((Date.now() - t) / 1000).toFixed(0)}s)`)
    for (const l of lines)
      console.log(
        `  ${l.pass ? 'PASS' : 'FAIL'} ${l.what}${!l.pass && l.detail !== undefined ? ' -> ' + JSON.stringify(l.detail) : ''}`,
      )
  }
}
await Promise.all([worker(), worker(), worker()])
// Across every request of every scenario: the owner header must match the signed-in user.
const stamped = lab.log.filter((l) => l.path.startsWith('/rest/') && l.sub)
const crossed = stamped.filter((l) => l.owner && l.owner !== l.sub),
  bare = stamped.filter((l) => !l.owner)
console.log(
  `\nheaders: ${stamped.length} requests, ${crossed.length} owner mismatches, ${bare.length} unstamped`,
)
for (const l of [...crossed.slice(0, 4), ...bare.slice(0, 4)])
  console.log('  ', l.device, l.method, l.path.slice(0, 80), l.status, l.code)
await stopWeb()
await lab.close()
await db.stop()
const all = results.flatMap((r) => r.lines)
console.log(`${all.filter((l) => l.pass).length}/${all.length} checks passed`)
process.exit(all.every((l) => l.pass) ? 0 : 1)
