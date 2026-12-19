// Milestone 2 screens in a real browser. Usage: node screens.mjs [scenario ...]
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { startDatabase } from './db.mjs'
import { createLab } from './rest.mjs'
import { buildApp, newProfile, REPO, serveApp } from './app.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { OUT } from './paths.mjs'
const API = 46582,
  WEB = 46583,
  BASE = `http://127.0.0.1:${WEB}`
const dist = OUT + '/dist',
  out = pathToFileURL(OUT + '/screens/')
mkdirSync(out, { recursive: true })
const [db] = await Promise.all([
  startDatabase({ repo: REPO, port: 55440 }),
  process.env.REUSE ? null : buildApp(dist, API),
])
const users = [],
  lab = createLab({ tx: db.tx, users, tokenSeconds: 864000 })
await lab.listen(API)
const stopWeb = await serveApp(dist, WEB)
async function until(what, read, want, ms = 12000) {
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
const today = () => new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10)
async function account(name) {
  const u = { id: randomUUID(), email: `${name}@lab.test`, password: 'synthetic-pass' }
  users.push(u)
  await db.addUser(u.id)
  return u
}
/** Sign in, wait for the starter set, add money on the server, then pull it. */
async function enter(page, u, rows = []) {
  await page.goto(BASE + '/')
  await page.getByLabel('Email').fill(u.email)
  await page.locator('#login-password').fill(u.password)
  await page.getByRole('button', { name: 'Log in' }).click()
  await page.getByRole('heading', { name: 'Envelopes', exact: true }).waitFor()
  await until(
    'seed',
    async () =>
      (await db.admin('select count(*)::int n from public.categories where user_id=$1', [u.id]))[0]
        .n,
    (n) => n === 8,
  )
  for (const [env, centavos, money, at, note] of rows)
    await db.admin(
      'insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,money_type,occurred_at,note) select g,$1,g,$2,e.id,$3,$4,$5,$6 from public.envelopes e,(select gen_random_uuid() g) x where e.user_id=$1 and e.name=$7',
      [u.id, centavos < 0 ? 'expense' : 'income', centavos, money, at, note ?? null, env],
    )
  await page.reload()
  await page.getByRole('heading', { name: 'Envelopes', exact: true }).waitFor()
}
const total = (page) =>
  page
    .locator('main')
    .getByText('Total balance')
    .locator('..')
    .locator('strong')
    .first()
    .innerText()
const body = async (page) => (await page.locator('body').innerText()).replace(/\s+/g, ' ')
const money = async (u) =>
  await db.admin(
    'select amount_centavos::int a, occurred_at from public.entries where user_id=$1 and voided_at is null order by created_at',
    [u.id],
  )
async function openExpense(page, amount, account = 'Online') {
  await page.getByRole('button', { name: 'Add an entry' }).click()
  const sheet = page.getByRole('dialog')
  await sheet.getByLabel('Amount in pesos').fill(amount)
  await sheet.getByRole('button', { name: account, exact: true }).click()
  return sheet
}

const notesOut = []
const scenarios = {
  // 45 pesos at 09:00 after choosing today again, then a noon entry and midnight.
  async today({ open, check, note }) {
    const u = await account('today'),
      day = today()
    const { page, context } = await open('today')
    await context.clock.install({ time: new Date(`${day}T09:00:00+08:00`) })
    await enter(page, u, [
      ['Needs', 2015000, 'online', `${day}T08:00:00+08:00`],
      ['Needs', -10000, 'online', `${day}T12:00:00+08:00`, 'old noon entry'],
    ])
    await until(
      'opening total',
      () => total(page),
      (t) => t === '₱20,150.00',
    )
    const sheet = await openExpense(page, '45')
    await sheet.getByText(/^Note ·/).click()
    await sheet.getByLabel('Manila date').fill(day)
    await sheet.getByRole('button', { name: 'Food' }).click()
    await sheet.waitFor({ state: 'hidden' })
    await until(
      '45 off Home at once',
      () => total(page),
      (t) => t === '₱20,105.00',
    ).then(
      () => check('Home counts it at 09:00', true),
      (e) => check('Home counts it at 09:00', false, e.message),
    )
    for (const [path, want] of [
      ['/history', '45.00'],
      ['/insights', '45.00'],
      ['/calendar', '45.00'],
      ['/budget', '20,105.00'],
    ]) {
      await page.goto(BASE + path)
      if (path === '/budget')
        await page.locator('button.budget-envelope', { hasText: 'Needs' }).click()
      const seen = await until(
        path,
        () => body(page),
        (t) => t.includes(want),
        8000,
      ).then(
        () => true,
        () => false,
      )
      check(`${path} shows ${want}`, seen, seen ? '' : await body(page))
    }
    await page.goto(BASE + '/history')
    await until(
      'history',
      () => body(page),
      (t) => t.includes('45.00'),
    )
    note('history at 09:00: ' + (await body(page)).slice(0, 420))
    await page.goto(BASE + '/')
    await until(
      'home',
      () => total(page),
      (t) => t === '₱20,105.00',
    )
    await context.clock.pauseAt(new Date(`${day}T11:59:50+08:00`))
    check(
      'noon entry is still out at 11:59',
      (await total(page)) === '₱20,105.00',
      await total(page),
    )
    await context.clock.runFor(20000)
    await until(
      'noon',
      () => total(page),
      (t) => t === '₱20,005.00',
      6000,
    ).then(
      () => check('noon entry joins at noon without a reload', true),
      (e) => check('noon entry joins at noon without a reload', false, e.message),
    )
    await context.clock.pauseAt(new Date(`${day}T23:59:50+08:00`))
    await context.clock.runFor(20000)
    await until(
      'midnight',
      () => body(page),
      (t) => /Spent today · ₱0\.00/.test(t),
      6000,
    ).then(
      () => check('spent today restarts at midnight', true),
      (e) => check('spent today restarts at midnight', false, e.message),
    )
  },
  async warn({ open, check }) {
    const u = await account('warn'),
      at = `${today()}T00:01:00+08:00`
    const { page, dialogs } = await open('warn')
    await enter(page, u, [
      ['Wants', 520000, 'reallife', at],
      ['Needs', 15000, 'reallife', at],
    ])
    await until(
      'total',
      () => total(page),
      (t) => t === '₱5,350.00',
    )
    dialogs.accept = false
    let sheet = await openExpense(page, '6000', 'Cash')
    await sheet.getByRole('button', { name: 'Games' }).click()
    await until(
      'warning',
      async () => dialogs.seen.length,
      (n) => n === 1,
    )
    check(
      'account gap 650 and envelope gap 800',
      dialogs.seen[0].includes('Account short by ₱650.00') &&
        dialogs.seen[0].includes('Envelope short by ₱800.00'),
      dialogs.seen[0],
    )
    check(
      'cancel keeps the form and saves nothing',
      (await sheet.isVisible()) && (await money(u)).length === 2,
    )
    dialogs.accept = true
    await sheet.getByRole('button', { name: 'Games' }).evaluate((b) => {
      b.click()
      b.click()
      b.click()
    })
    await sheet.waitFor({ state: 'hidden' })
    await until(
      'saved',
      () => total(page),
      (t) => t === '-₱650.00',
    )
    const rows = await until(
      'pushed',
      () => money(u),
      (r) => r.length >= 3,
    )
    check(
      'three fast taps post once',
      rows.filter((r) => r.a === -600000).length === 1 && dialogs.seen.length === 2,
      { rows: rows.length, dialogs: dialogs.seen.length },
    )
  },
  async amounts({ open, check }) {
    const u = await account('amounts')
    const { page } = await open('amounts', { hasTouch: true, isMobile: true })
    await enter(page, u)
    await page.getByRole('button', { name: 'Add an entry' }).click()
    const sheet = page.getByRole('dialog'),
      field = sheet.getByLabel('Amount in pesos')
    await sheet.getByRole('button', { name: 'Online', exact: true }).click()
    for (const text of ['100*2', '45/3', '1,50', '125.009']) {
      await field.fill(text)
      check(
        `${text} stays visible and cannot be saved`,
        (await field.inputValue()) === text &&
          (await sheet.getByRole('button', { name: 'Food' }).isDisabled()),
        await field.inputValue(),
      )
    }
    for (const [text, shown] of [
      ['₱1,250.00', '1250.00'],
      ['500−120', '500-120'],
    ]) {
      await field.fill(text)
      check(
        `${text} is accepted`,
        (await field.inputValue()) === shown &&
          (await sheet.getByRole('button', { name: 'Food' }).isEnabled()),
        await field.inputValue(),
      )
    }
    await field.fill('100*2')
    const show = sheet.getByRole('button', { name: /keypad/i }).first()
    const back = sheet.getByRole('button', { name: /delete|backspace|erase/i }).first()
    if (!(await back.isVisible().catch(() => false)) && (await show.count())) await show.click()
    await field.evaluate((el) => el.setSelectionRange(5, 5))
    await back.click()
    check(
      'keypad can delete a malformed amount',
      (await field.inputValue()) === '100*',
      await field.inputValue(),
    )
  },
  // Break local reads, first on refresh and then on first load, and look.
  async failures({ open, check, note }) {
    const u = await account('failures'),
      at = `${today()}T00:01:00+08:00`
    const { page } = await open('failures')
    await enter(page, u, [
      ['Needs', 1234500, 'online', at],
      ['Needs', -6700, 'online', at],
    ])
    await until(
      'total',
      () => total(page),
      (t) => t === '₱12,278.00',
    )
    const breakReads = () =>
      page.evaluate(() => {
        window.__real ??= {
          a: IDBObjectStore.prototype.getAll,
          b: IDBObjectStore.prototype.openCursor,
          c: IDBIndex.prototype.getAll,
          d: IDBIndex.prototype.openCursor,
          e: IDBObjectStore.prototype.getAllRecords,
        }
        const stop = (real) =>
          function (...args) {
            if ((this.objectStore ?? this).name === 'entries')
              throw new DOMException('synthetic read failure', 'UnknownError')
            return real.apply(this, args)
          }
        IDBObjectStore.prototype.getAll = stop(window.__real.a)
        IDBObjectStore.prototype.openCursor = stop(window.__real.b)
        IDBIndex.prototype.getAll = stop(window.__real.c)
        IDBIndex.prototype.openCursor = stop(window.__real.d)
        if (window.__real.e) IDBObjectStore.prototype.getAllRecords = stop(window.__real.e)
      })
    const mend = () =>
      page.evaluate(() => {
        IDBObjectStore.prototype.getAll = window.__real.a
        IDBObjectStore.prototype.openCursor = window.__real.b
        IDBIndex.prototype.getAll = window.__real.c
        IDBIndex.prototype.openCursor = window.__real.d
        if (window.__real.e) IDBObjectStore.prototype.getAllRecords = window.__real.e
      })
    for (const path of [
      '/',
      '/settings',
      '/budget',
      '/insights',
      '/goals',
      '/recurring',
      '/calendar',
      '/history',
      '/debts',
    ]) {
      await page.goto(BASE + path)
      await page.getByRole('navigation').first().waitFor()
      const good = await until(
        'settled ' + path,
        () => body(page),
        (t) =>
          t.length > 60 &&
          !/Loading|Opening /i.test(t) &&
          (path === '/settings' ||
            path === '/goals' ||
            path === '/recurring' ||
            path === '/debts' ||
            /₱/.test(t)),
        8000,
      ).catch(() => body(page))
      note(`${path} starts with ${(good.match(/₱[\d,.]+/g) ?? []).length} figures`)
      await breakReads()
      for (const kind of ['refresh', 'first load']) {
        await page.evaluate(
          (k) => window.dispatchEvent(new Event(k === 'refresh' ? 'focus' : 'tin-ledger-reset')),
          kind,
        )
        const said = await until(
          'failure notice',
          () => body(page),
          (t) => /could not|couldn.t|unavailable|failed/i.test(t),
          2500,
        ).then(
          () => true,
          () => false,
        )
        const text = await body(page),
          amounts = [
            ...new Set((await page.locator('body').innerText()).match(/-?₱[\d,.]+/g) ?? []),
          ]
        const same = text === good
        // Nothing reread means nothing went wrong; otherwise figures need a notice.
        check(
          `${path} ${kind}: no unmarked figures`,
          (kind === 'refresh' && same) || said || !amounts.length,
          { amounts: amounts.slice(0, 6) },
        )
        writeFileSync(
          new URL(`${path.slice(1) || 'home'}-${kind.replace(' ', '-')}.txt`, out),
          `notice: ${said}\namounts: ${amounts}\n${text}`,
        )
        note(
          `${path} ${kind}: notice=${said} unchanged=${same} amounts=${amounts.slice(0, 5).join(' ') || 'none'}`,
        )
      }
      await mend()
      const retry = page.getByRole('button', { name: /try again|retry/i }).first()
      if (await retry.isVisible().catch(() => false)) await retry.click()
      else await page.evaluate(() => window.dispatchEvent(new Event('tin-ledger-reset')))
      const want = (good.match(/₱[\d,.]+/g) ?? []).sort().join()
      await until(
        'figures return',
        () => body(page),
        (t) => (t.match(/₱[\d,.]+/g) ?? []).sort().join() === want,
        5000,
      ).then(
        () => check(`${path} recovers every figure`, true),
        (e) =>
          check(`${path} recovers every figure`, false, {
            want: want.slice(0, 160),
            got: e.message.slice(-260),
          }),
      )
    }
  },

  // A real refusal from the server, with an unrelated expense behind it.
  async drafts({ open, check }) {
    const u = await account('drafts'),
      at = `${today()}T00:01:00+08:00`
    const first = await open('drafts')
    let page = first.page
    await enter(page, u, [['Needs', 100000, 'online', at]])
    await until(
      'total',
      () => total(page),
      (t) => t === '₱1,000.00',
    )
    await db.admin(
      "create function public.lab_refuse() returns trigger language plpgsql as $$ begin if new.amount_centavos=-4500 then raise exception 'lab refusal' using errcode='23514'; end if; return new; end $$",
    )
    await db.admin(
      'create trigger lab_refuse before insert on public.entries for each row execute function public.lab_refuse()',
    )
    await first.context.setOffline(true)
    for (const pesos of ['45', '20']) {
      const sheet = await openExpense(page, pesos)
      await sheet.getByRole('button', { name: 'Food' }).click()
      await sheet.waitFor({ state: 'hidden' })
    }
    await until(
      'both off',
      () => total(page),
      (t) => t === '₱935.00',
    )
    // The reply to the second write is lost, then the browser closes at once.
    const lost = lab.arm({
      ua: 'drafts',
      method: 'POST',
      path: /apply_financial_operation/,
      when: 'after',
      action: 'drop',
      skip: 1,
    })
    await first.context.setOffline(false)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await lost.reached
    await first.context.close()
    const back = await open('drafts', undefined, first.profile)
    page = back.page
    await page.goto(BASE + '/')
    await until(
      'only the good one',
      () => total(page),
      (t) => t === '₱980.00',
    )
    await until(
      'sent once',
      () => money(u),
      (r) => r.filter((x) => x.a === -2000).length === 1 && r.length === 2,
    )
    check('the unrelated expense is saved once after a lost reply and restart', true)
    await page.goto(BASE + '/history')
    const draft = page.getByRole('alert').filter({ hasText: 'This change was not saved' })
    await draft.waitFor()
    check(
      'the draft reads in plain words',
      /Expense · -₱45\.00 · Needs · Online/.test(await draft.innerText()),
      (await draft.innerText()).slice(0, 300),
    )
    await page.screenshot({ path: fileURLToPath(new URL('draft.png', out)) })
    await db.admin('drop trigger lab_refuse on public.entries')
    await db.admin('drop function public.lab_refuse()')
    await draft.getByRole('button', { name: 'Record again' }).click()
    const sheet = page.getByRole('dialog')
    await sheet.getByRole('button', { name: 'Record now' }).waitFor()
    await page.screenshot({ path: fileURLToPath(new URL('draft-sheet.png', out)) })
    await sheet.getByRole('button', { name: 'Record now' }).evaluate((b) => {
      b.click()
      b.click()
    })
    await draft.waitFor({ state: 'detached' })
    const rows = await until(
      'recorded',
      () => money(u),
      (r) => r.some((x) => x.a === -4500),
    )
    check(
      'recording it again saves it once',
      rows.filter((r) => r.a === -4500).length === 1 && rows.length === 3,
      rows,
    )
    await page.goto(BASE + '/')
    await until(
      'final',
      () => total(page),
      (t) => t === '₱935.00',
    )
    check('Home agrees', true)
  },
  async directions({ open, check }) {
    const u = await account('directions'),
      at = `${today()}T00:01:00+08:00`
    const { page } = await open('directions')
    await enter(page, u, [['Needs', 100000, 'online', at]])
    const run = async () => {
      await page.goto(BASE + '/import')
      await page
        .getByRole('textbox')
        .fill(
          `Date\tDescription\tReference\tAmount\tType\n${today()}\tPadala\tR1\t-300.00\tCash In`,
        )
      await page.getByRole('button', { name: /Next/ }).click()
      await page.getByLabel(/Statement source/).fill('wallet')
      await page.getByRole('button', { name: /review each row/ }).click()
      await page.getByText('Was this money in or out?').waitFor()
    }
    await run()
    check(
      'nothing can be imported before choosing',
      await page.getByRole('button', { name: /^Import 0/ }).isDisabled(),
    )
    await page.screenshot({ path: fileURLToPath(new URL('directions.png', out)) })
    await page.getByRole('button', { name: 'Row 1: money in' }).click()
    await page.getByRole('checkbox', { name: 'Import Padala' }).waitFor()
    await page
      .getByRole('button', { name: 'Online', exact: true })
      .click()
      .catch(() => {})
    await page.getByRole('button', { name: 'Import 1 entry' }).click()
    const sum = async () => (await money(u)).reduce((t, r) => t + r.a, 0)
    await until('imported', sum, (t) => t === 130000)
    check('the chosen direction is saved', true)
    await run()
    await page.getByRole('button', { name: 'Row 1: money in' }).click()
    check(
      'the same file adds nothing twice',
      (await page
        .getByText('Already imported — nothing to do.')
        .waitFor()
        .then(
          () => true,
          () => false,
        )) && (await sum()) === 130000,
    )
  },
  async correction({ open, check }) {
    const u = await account('correction'),
      at = `${today()}T00:01:00+08:00`
    const { page } = await open('correction')
    await enter(page, u, [['Needs', 100000, 'online', at]])
    await page.getByRole('button', { name: 'Add an entry' }).click()
    let sheet = page.getByRole('dialog')
    await sheet
      .getByRole('button', { name: /transfer/i })
      .or(sheet.getByRole('tab', { name: /transfer/i }))
      .first()
      .click()
    await sheet.getByLabel('Transfer purpose').selectOption('accounts')
    await sheet.getByRole('button', { name: /Needs/ }).first().click()
    await sheet.getByLabel('From account').selectOption('online')
    await sheet.getByLabel('To account').selectOption('reallife')
    await sheet.getByLabel('Amount in pesos').fill('600')
    await sheet.getByRole('button', { name: 'Move between accounts' }).click()
    await sheet.waitFor({ state: 'hidden' })
    await page.goto(BASE + '/history')
    await page
      .getByRole('button', { name: /transfer/i })
      .last()
      .click()
    await page.getByRole('button', { name: 'Fix', exact: true }).click()
    sheet = page.getByRole('dialog')
    await sheet.getByLabel('Amount in pesos').fill('500')
    const shown = await until(
      'preview',
      () => sheet.innerText(),
      (t) => /Source in this envelope/.test(t),
    )
    check(
      'correction previews 400 to 500 online',
      /Source in this envelope: ₱400\.00 → ₱500\.00\./.test(shown),
      shown.match(/Source in this envelope.*/)?.[0],
    )
    await sheet.getByRole('button', { name: 'Move between accounts' }).click()
    await sheet.waitFor({ state: 'hidden' })
    const online = async () =>
      (
        await db.admin(
          "select coalesce(sum(amount_centavos),0)::int a from public.entries where user_id=$1 and voided_at is null and money_type='online'",
          [u.id],
        )
      )[0].a
    await until('500 online', online, (a) => a === 50000)
    check('500 stays online after the correction', true)
  },
  // Money moves on another device while the amount is already typed.
  async concurrent({ open, check }) {
    const u = await account('concurrent'),
      at = `${today()}T00:01:00+08:00`
    const { page, dialogs } = await open('concurrent')
    await enter(page, u, [['Needs', 100000, 'online', at]])
    await until(
      'total',
      () => total(page),
      (t) => t === '₱1,000.00',
    )
    dialogs.accept = false
    const sheet = await openExpense(page, '800')
    await db.admin(
      "insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,money_type,occurred_at) select gen_random_uuid(),$1,gen_random_uuid(),'expense',e.id,-50000,'online',$2 from public.envelopes e where e.user_id=$1 and e.name='Needs'",
      [u.id, at],
    )
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await until(
      'pulled',
      () => total(page),
      (t) => t === '₱500.00',
    )
    await sheet.getByRole('button', { name: 'Food' }).click()
    await until(
      'fresh warning',
      async () => dialogs.seen.length,
      (n) => n === 1,
    )
    check(
      'the warning uses the new balance',
      dialogs.seen[0].includes('Account short by ₱300.00') &&
        dialogs.seen[0].includes('Envelope short by ₱300.00'),
      dialogs.seen[0],
    )
    check('canceling saves nothing', (await money(u)).length === 2)
  },
  // Personal settings follow the account; the look of the app stays.
  async prefs({ open, check }) {
    const A = await account('prefs-a'),
      B = await account('prefs-b'),
      at = `${today()}T00:01:00+08:00`
    const { page } = await open('prefs')
    await enter(page, A, [['Needs', 100000, 'reallife', at]])
    const sheet = await openExpense(page, '10', 'Cash')
    await sheet.getByRole('button', { name: 'Food' }).click()
    await sheet.waitFor({ state: 'hidden' })
    const offer = page.getByText('No JSON download recorded', { exact: true }).locator('..'),
      fromHome = page.waitForEvent('download')
    await offer.getByRole('button').click()
    await (await fromHome).cancel()
    const homeSaid = await until(
      'home note',
      () => body(page),
      (t) => /download requested/i.test(t),
    )
    check(
      'Home also calls a canceled download a request',
      /Check your saved file/.test(homeSaid) && !/backed up/i.test(homeSaid),
    )
    await page.goto(BASE + '/settings')
    await page.getByLabel('Week starts on').selectOption('sunday')
    const target = page.getByLabel(/target in pesos/).first()
    await target.fill('321')
    await page.getByRole('button', { name: 'Save balance targets' }).click()
    const ask = page.waitForEvent('download')
    await page.getByRole('button', { name: 'JSON (ledger)' }).click()
    await (await ask).cancel()
    const said = await until(
      'export note',
      () => body(page),
      (t) => /Download requested/.test(t),
    )
    check(
      'a canceled download is only called a request',
      /Check the saved file/.test(said) && !/backed up/i.test(said),
    )
    await page.getByRole('button', { name: /Reset this account/ }).click()
    check(
      'reset still asks for a checked file',
      (await body(page)).includes('No compatible file checked in this session'),
    )
    await page.evaluate(() => localStorage.setItem('tin.texture', 'lab-look'))
    const mine = () =>
      page.evaluate(() =>
        Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('tin.'))),
      )
    const before = await mine()
    const expire = () =>
      page.evaluate(() => {
        for (const k of Object.keys(localStorage))
          if (k.startsWith('sb-')) localStorage.removeItem(k)
      })
    await expire()
    await enter(page, B)
    await page.goto(BASE + '/settings')
    await page.getByLabel('Week starts on').waitFor()
    await until(
      'B settings settled',
      () => body(page),
      (t) => /No JSON download recorded/.test(t),
    )
    check(
      'B gets defaults',
      (await page.getByLabel('Week starts on').inputValue()) === 'monday' &&
        (await page
          .getByLabel(/target in pesos/)
          .first()
          .inputValue()) !== '321',
      await page.getByLabel('Week starts on').inputValue(),
    )
    const during = await mine()
    check(
      'every personal key names its account',
      Object.keys(before).filter((k) => before[k] !== during[k]).length === 0 &&
        Object.keys(before)
          .filter((k) => /snapshot|lastExport|week-start|entry-prefs/.test(k))
          .every((k) => k.endsWith(A.id)),
      Object.keys(before).map((k) => k.replace(A.id, '<A>')),
    )
    check('the look of the app stays with the device', during['tin.texture'] === 'lab-look')
    await expire()
    await page.goto(BASE + '/')
    await page.getByLabel('Email').fill(A.email)
    await page.locator('#login-password').fill(A.password)
    await page.getByRole('button', { name: 'Log in' }).click()
    await page.getByRole('heading', { name: 'Envelopes', exact: true }).waitFor()
    await page.goto(BASE + '/settings')
    await until(
      'A is back',
      () => page.getByLabel('Week starts on').inputValue(),
      (v) => v === 'sunday',
    ).then(
      () => check('A finds their own settings again', true),
      (e) => check('A finds their own settings again', false, e.message),
    )
    check(
      'A keeps the saved target',
      /^321/.test(
        await page
          .getByLabel(/target in pesos/)
          .first()
          .inputValue(),
      ),
      await page
        .getByLabel(/target in pesos/)
        .first()
        .inputValue(),
    )
  },
  // A very old store that never recorded its owner.
  async legacy({ open, check }) {
    const u = await account('legacy')
    const { page } = await open('legacy')
    await page.goto(BASE + '/manifest.webmanifest')
    await page.evaluate(async () => {
      const x = await new Promise((res, rej) => {
        const r = indexedDB.open('tin-local', 10)
        r.onerror = () => rej(r.error)
        r.onsuccess = () => res(r.result)
        r.onupgradeneeded = () => {
          const d = r.result,
            e = d.createObjectStore('entries', { keyPath: 'id' })
          e.createIndex('group_id', 'group_id')
          e.createIndex('occurred_at', 'occurred_at')
          e.createIndex('[occurred_at+id]', ['occurred_at', 'id'])
          d.createObjectStore('envelopes', { keyPath: 'id' }).createIndex(
            'sort_order',
            'sort_order',
          )
          d.createObjectStore('categories', { keyPath: 'id' }).createIndex('name', 'name')
          d.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
          d.createObjectStore('meta', { keyPath: 'key' })
        }
      })
      const tx = x.transaction('entries', 'readwrite')
      tx.objectStore('entries').put({
        id: 'old-private',
        group_id: 'g',
        kind: 'expense',
        amount_centavos: -777700,
        occurred_at: '2026-01-01T00:00:00.000Z',
        note: 'old private note',
        envelope_id: 'e',
        category_id: null,
        voided_at: null,
        void_reason: null,
      })
      await new Promise((r) => (tx.oncomplete = r))
      x.close()
    })
    await enter(page, u)
    check('old money is not counted', (await total(page)) === '₱0.00', await total(page))
    await page.goto(BASE + '/settings')
    const notice = page.getByRole('region', { name: 'Older records on this device' })
    check(
      'Settings says the records exist',
      await notice.waitFor().then(
        async () => (await notice.innerText()).includes('1 older record is stored'),
        () => false,
      ),
    )
    check('their contents stay hidden', !(await body(page)).includes('old private note'))
    const kept = await page.evaluate(async () => {
      const d = await new Promise((r) => {
        const q = indexedDB.open('tin-local')
        q.onsuccess = () => r(q.result)
      })
      const n = await new Promise((r) => {
        const q = d.transaction('entries').objectStore('entries').getAll()
        q.onsuccess = () => r(q.result)
      })
      d.close()
      return n.map((e) => e.id).join()
    })
    check(
      'the old store is untouched and never sent',
      kept === 'old-private' && !lab.log.some((l) => l.body?.includes('old-private')),
      kept,
    )
  },

  // Two bills, one overspent envelope and an untagged expense, on every screen.
  async bills({ open, check, note }) {
    const u = await account('bills'),
      at = `${today()}T00:01:00+08:00`,
      month = today().slice(0, 7)
    const { page } = await open('bills')
    const last = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate()
    await enter(page, u, [
      ['Wants', 60000, 'online', at],
      ['Needs', 540000, 'online', at],
    ])
    const wants = (
      await db.admin("select id from public.envelopes where user_id=$1 and name='Wants'", [u.id])
    )[0].id
    const games = (
      await db.admin("select id from public.categories where user_id=$1 and name='Games'", [u.id])
    )[0].id
    const send = async (events) => {
      const refusal = await page.evaluate(
        async ({ api, owner, op }) => {
          const token = JSON.parse(
            localStorage.getItem(
              Object.keys(localStorage).find(
                (k) => k.startsWith('sb-') && k.endsWith('auth-token'),
              ),
            ),
          ).access_token
          const reply = await fetch(api + '/rest/v1/rpc/apply_financial_operation', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              apikey: 'offline-synthetic',
              authorization: 'Bearer ' + token,
              'x-tin-owner': owner,
              'x-tin-generation': '0',
              'x-client-info': 'tin-ledger/2',
              'x-tin-goals': '1',
              'x-tin-schedules': '1',
            },
            body: JSON.stringify({ p_operation: op }),
          })
          return reply.ok ? '' : await reply.text()
        },
        {
          api: `http://127.0.0.1:${API}`,
          owner: u.id,
          op: {
            id: randomUUID(),
            action: 'post',
            recorded_at: new Date().toISOString(),
            rows: [],
            schedule_events: events,
          },
        },
      )
      if (refusal)
        throw new Error('bill setup refused: ' + refusal.replace(/\s+/g, ' ').slice(0, 300))
    }
    for (const [name, day] of [
      ['Later bill', last],
      ['Sooner bill', last - 1],
    ]) {
      const sid = randomUUID(),
        def = randomUUID(),
        key = `due:${sid}:${month}`,
        due = `${month}-${day}`
      await send([
        {
          id: def,
          key: `schedule:${sid}`,
          previous_event_id: null,
          type: 'schedule',
          schedule_id: sid,
          name,
          kind: 'subscription',
          envelope_id: wants,
          category_id: games,
          money_type: 'online',
          start_on: due,
          day,
          effective_month: month,
          state: 'active',
          amounts: [30000],
          fees: [0],
          purchase_reviewed: false,
          legacy_template_id: null,
          cutover_on: null,
        },
      ])
      await send([
        {
          id: randomUUID(),
          key,
          previous_event_id: null,
          type: 'occurrence',
          schedule_id: sid,
          definition_id: def,
          period: month,
          due_on: due,
          amount_centavos: 30000,
          fee_centavos: 0,
        },
        {
          id: randomUUID(),
          key: 'reservation:' + key,
          previous_event_id: null,
          type: 'reservation',
          occurrence_key: key,
          amount_centavos: 30000,
        },
      ])
    }
    for (const [env, centavos, kind] of [
      ['Wants', -25000, 'online'],
      ['Needs', -10000, null],
    ])
      await db.admin(
        "insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,money_type,occurred_at) select gen_random_uuid(),$1,gen_random_uuid(),'expense',e.id,$2,$3,$4 from public.envelopes e where e.user_id=$1 and e.name=$5",
        [u.id, centavos, kind, at, env],
      )
    await page.goto(BASE + '/')
    await until(
      'home total',
      () => total(page),
      (t) => t === '₱5,650.00',
    )
    const home = await body(page)
    check(
      'Home shows the 250 gap and the untagged 100',
      /Shortfall · ₱250\.00|Funding shortfall: ₱250\.00/i.test(home) &&
        /Not tagged/i.test(home) &&
        home.includes('-₱100.00'),
      home.slice(0, 500),
    )
    await page.goto(BASE + '/insights')
    const insights = await until(
      'insights',
      () => body(page),
      (t) => /shortfall/i.test(t),
    ).catch(() => body(page))
    check(
      'Insights shows the same gap and total',
      insights.includes('₱250.00') && insights.includes('₱5,650.00'),
      insights.slice(0, 600),
    )
    note('insights: ' + insights.slice(0, 330))
    await page.goto(BASE + '/budget')
    await page.locator('button.budget-envelope', { hasText: 'Wants' }).click()
    const budget = await until(
      'budget',
      () => body(page),
      (t) => /Shortfall/i.test(t),
    ).catch(() => body(page))
    check('Budget shows the same gap', /Shortfall · ₱250\.00/i.test(budget), budget.slice(0, 500))
    await page.goto(BASE + '/goals?envelope=' + wants)
    const goals = await until(
      'goals',
      () => body(page),
      (t) => /shortfall/i.test(t),
    ).catch(() => body(page))
    check('Goals shows the same gap', goals.includes('₱250.00'), goals.slice(0, 500))
    const covered = {}
    for (const name of ['Sooner bill', 'Later bill']) {
      await page.goto(BASE + '/recurring')
      await page
        .getByText(/Subscriptions/)
        .first()
        .click()
      await page.getByText(name).first().click()
      await page.getByRole('button', { name: 'Close subscription' }).waitFor()
      await page.evaluate(() =>
        document.querySelectorAll('details').forEach((d) => (d.open = true)),
      )
      const text = await body(page)
      covered[name] =
        text
          .match(/backed (₱[\d,.]+) · uncovered (₱[\d,.]+)/)
          ?.slice(1)
          .join(' / ') ?? text.slice(0, 400)
    }
    check(
      'the sooner bill is covered first and no peso counts twice',
      covered['Sooner bill'] === '₱300.00 / ₱0.00' && covered['Later bill'] === '₱50.00 / ₱250.00',
      covered,
    )
  },
}
const wanted = process.argv.slice(2)
let bad = 0,
  count = 0
for (const [name, run] of Object.entries(scenarios).filter(
  ([n]) => !wanted.length || wanted.includes(n),
)) {
  const contexts = [],
    profiles = [],
    lines = [],
    notes = [],
    errors = [],
    t = Date.now()
  const open = async (ua, extra, again) => {
    const profile = again ?? newProfile(ua)
    if (!again) profiles.push(profile)
    const context = await profile.open(extra)
    contexts.push(context)
    const page = context.pages()[0] ?? (await context.newPage()),
      dialogs = { seen: [], accept: true }
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('dialog', (x) => {
      dialogs.seen.push(x.message())
      return dialogs.accept ? x.accept() : x.dismiss()
    })
    return { context, page, dialogs, profile }
  }
  const check = (what, pass, detail) => lines.push({ what, pass: !!pass, detail })
  try {
    await run({ open, check, note: (n) => notes.push(n) })
  } catch (e) {
    const text = await contexts
      .at(-1)
      ?.pages()[0]
      ?.locator('body')
      .innerText()
      .catch(() => '')
    check(
      'scenario ran to the end',
      false,
      e.message.split('\n')[0] +
        ' | ' +
        (e.stack.match(/screens\.mjs:\d+/) ?? '') +
        ' | ' +
        (text ?? '').replace(/\s+/g, ' ').slice(0, 260),
    )
  }
  if (errors.length) notes.push('page errors: ' + [...new Set(errors)].slice(0, 4).join(' | '))
  for (const c of contexts) await c.close().catch(() => {})
  for (const p of profiles) p.remove()
  console.log(`\n${name} (${((Date.now() - t) / 1000).toFixed(0)}s)`)
  for (const l of lines) {
    count++
    if (!l.pass) bad++
    console.log(
      `  ${l.pass ? 'PASS' : 'FAIL'} ${l.what}${!l.pass && l.detail !== undefined ? ' -> ' + JSON.stringify(l.detail) : ''}`,
    )
  }
  for (const n of notesOut.splice(0)) notes.push(n)
  for (const n of notes) console.log('  note ' + n)
}
await stopWeb()
await lab.close()
await db.stop()
console.log(`\n${count - bad}/${count} checks passed`)
process.exit(bad ? 1 : 0)
