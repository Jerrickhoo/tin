// Moves a browser from the live version to this one, with changes still waiting to sync.
// The live version is built from `main`. Usage: node upgrade.mjs [--staging] [scenario ...]
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp, REPO, serveApp } from './app.mjs'
import { openBackend, SLOW } from './backend.mjs'
import { appSteps, checkHeaders, runScenarios, until } from './browser.mjs'
import { OUT } from './paths.mjs'

const API = 46602
const FROM = process.env.TIN_LAB_LIVE ?? 'origin/main'
const oldDist = OUT + '/dist-live',
  newDist = OUT + '/dist-next',
  laterDist = OUT + '/dist-later'

/** Builds the live version from git, without touching the working copy. */
async function buildLive() {
  const source = mkdtempSync(join(tmpdir(), 'tin-lab-live-'))
  try {
    const archive = join(source, 'live.tar')
    execFileSync('git', ['-C', REPO, 'archive', '--format=tar', '-o', archive, FROM])
    const folder = join(source, 'app')
    mkdirSync(folder)
    execFileSync('git', ['-C', REPO, 'rev-parse', '--short', FROM], { stdio: 'inherit' })
    execFileSync(process.env.SystemRoot + '/System32/tar.exe', ['-xf', archive, '-C', folder])
    symlinkSync(join(REPO, 'node_modules'), join(folder, 'node_modules'), 'junction')
    try {
      await buildApp(oldDist, API, folder)
    } finally {
      // Remove only the link, never the packages it points to.
      unlinkSync(join(folder, 'node_modules'))
    }
  } finally {
    rmSync(source, { recursive: true, force: true })
  }
}
const [backend] = await Promise.all([
  openBackend({ api: API, pgPort: 55443 }),
  process.env.REUSE
    ? null
    : buildLive()
        .then(() => buildApp(newDist, API))
        .then(() => buildApp(laterDist, API, REPO, 'offline-later')),
])
const { lab, account, deposit } = backend

// Each scenario gets its own address, so it can publish the new version by itself.
const stops = []
let nextPort = 46610
async function site(dist = oldDist) {
  const port = nextPort++
  stops.push(await serveApp(() => dist, port))
  const base = `http://127.0.0.1:${port}`
  return { base, publish: (next = newDist) => (dist = next), ...appSteps(base, backend) }
}
const script = (dist) =>
  /assets\/index-[\w-]+\.js/.exec(readFileSync(dist + '/index.html', 'utf8'))[0]
const runs = (page, dist) =>
  page.evaluate((name) => [...document.scripts].some((s) => s.src.includes(name)), script(dist))
const shows = (page, dist) =>
  until(
    'the new version is running',
    () => runs(page, dist),
    (yes) => yes,
    10000 / SLOW,
  )
/**
 * Opens the app until the new version runs. The live version sometimes misses the
 * signal that an update is ready, so a second open is allowed.
 */
async function openNew(page, base, name) {
  await page.goto(base + '/')
  await shows(page, newDist).catch(async () => {
    console.log(`note ${name}: the new version needed a second open`)
    await page.goto(base + '/')
    await shows(page, newDist)
  })
}
/** Lets the live version save itself for offline use, like an installed app. */
async function installed(page) {
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true))
  await page.reload()
}
// An upgraded account keeps its original database. Version 50 means it was upgraded.
const UPGRADED = 'tin-local'
const idsOf = (queue) => queue.map((o) => (o.payload.operation?.rows ?? o.payload.rows)[0].group_id)

const scenarios = {
  async later({ open, check }) {
    const u = await account('later')
    let late = 0
    for (let n = 0; n < 8; n++) {
      const { base, publish, ...app } = await site(newDist)
      const { page, context } = await open(`later-${n}`)
      await app.enter(page, u)
      await installed(page)
      await app.ready(page)
      await page.reload()
      await app.ready(page)
      // Published about two seconds after opening, an update can switch on
      // while the next page is still loading, and that page then missed it.
      await new Promise((r) => setTimeout(r, 2000 + (n % 4) * 125))
      publish(laterDist)
      await page.goto(base + '/')
      await shows(page, laterDist).catch(() => late++)
      await context.close()
    }
    check('8 later updates each show on the first open', late === 0, `${late} were missed`)
  },
  async missingFile({ open, check }) {
    const { base, publish } = await site(newDist)
    const { page } = await open('missing-a')
    await page.goto(base + '/')
    await installed(page)
    await page.getByLabel('Email').waitFor()
    // An update can remove the old files while the old page is still loading them.
    await page.evaluate(async () => {
      for (const key of await caches.keys()) {
        const cache = await caches.open(key)
        for (const file of await cache.keys())
          if (/assets\/index-[\w-]+\.js/.test(file.url)) await cache.delete(file)
      }
    })
    publish(laterDist)
    await page.goto(base + '/')
    const opened = await shows(page, laterDist)
      .then(() => page.getByLabel('Email').waitFor())
      .then(
        () => true,
        () => false,
      )
    check('a page that lost its files recovers by itself', opened)
  },
  async queued({ open, check }) {
    const { base, publish, ...app } = await site()
    const u = await account('queued')
    const { page, context } = await open('queued-a')
    await app.enter(page, u)
    check('the live version is running first', await runs(page, oldDist))
    await deposit(u, 500000)
    await page.reload()
    await app.showsTotal(page, '₱5,000.00')
    await app.spend(page, 100)
    await until(
      'live save',
      () => app.server(u),
      (s) => s.rows.length === 2,
    )
    check('the live version still saves after the migrations', true)
    await installed(page)
    await app.ready(page)
    await app.showsTotal(page, '₱4,900.00')
    await context.setOffline(true)
    await app.spend(page, 50)
    await app.spend(page, 25)
    await app.showsTotal(page, '₱4,825.00')
    const before = await app.local(page, 'tin-local')
    check('two expenses wait in the live version', before.outbox.length === 2, before.outbox.length)
    const waiting = idsOf(before.outbox)

    // The new version loads, but the server cannot be reached yet.
    const path = new RegExp('/rest/v1/(rpc/|entries)')
    const traps = Array.from({ length: 400 }, () =>
      lab.arm({ ua: 'queued-a', path, action: 'drop' }),
    )
    publish()
    await context.setOffline(false)
    await openNew(page, base, 'queued')
    await app.ready(page)
    await app.showsTotal(page, '₱4,825.00')
    const moved = await until(
      'queue moved',
      () => app.local(page, UPGRADED),
      (l) => l?.version === 50 && l.outbox.length === 2,
    )
    check(
      'both reach the new version unchanged, in order',
      JSON.stringify(moved.outbox.map((o) => [o.seq, o.payload])) ===
        JSON.stringify(before.outbox.map((o) => [o.seq, o.payload])),
    )
    check('nothing was sent too early', (await app.server(u)).rows.length === 2)
    for (const trap of traps) trap.hit = true
    await page.reload()
    const s = await until(
      'queue sent',
      () => app.server(u),
      (x) => x.rows.length >= 4,
    )
    await app.showsTotal(page, '₱4,825.00')
    const landed = waiting.map((id) => s.rows.filter((r) => r.group_id === id).length)
    check('each lands exactly once', landed.join() === '1,1' && s.rows.length === 4, landed)
    check('the server total is right', s.rows.reduce((n, r) => n + r.amount, 0) === 482500)
    const end = await until(
      'queue empty',
      () => app.local(page, UPGRADED),
      (l) => l.outbox.length === 0,
    )
    check(
      'nothing was set aside',
      end.recovery.length === 0 && !end.financialJournal.some((j) => j.status === 'conflict'),
    )
  },
  async sending({ open, check }) {
    const { base, publish, ...app } = await site()
    const u = await account('sending')
    const { page } = await open('sending-a')
    await app.enter(page, u)
    await deposit(u, 500000)
    await page.reload()
    await app.showsTotal(page, '₱5,000.00')
    await installed(page)
    await app.ready(page)
    // The live version is halfway through a save when the new one takes over.
    const hold = lab.arm({
      ua: 'sending-a',
      method: 'POST',
      path: /apply_financial_operation|\/rest\/v1\/entries/,
    })
    await app.spend(page, 100)
    await hold.reached
    publish()
    await openNew(page, base, 'sending')
    await app.ready(page)
    hold.release()
    await until(
      'saved',
      () => app.server(u),
      (s) => s.rows.length >= 2,
    )
    const l = await until(
      'queue empty',
      () => app.local(page, UPGRADED),
      (x) => x?.version === 50 && x.outbox.length === 0,
    )
    await app.showsTotal(page, '₱4,900.00')
    const s = await app.server(u)
    check('a save caught mid-update lands once', s.rows.length === 2, s.rows.length)
    check('nothing was set aside', l.recovery.length === 0)
  },
  async resetElsewhere({ open, check }) {
    const { base, publish, ...app } = await site()
    const other = await site()
    other.publish()
    const u = await account('elsewhere')
    const b = await open('elsewhere-old')
    await app.enter(b.page, u)
    await deposit(u, 500000)
    await b.page.reload()
    await app.showsTotal(b.page, '₱5,000.00')
    await installed(b.page)
    await app.ready(b.page)
    await b.context.setOffline(true)
    await app.spend(b.page, 100)
    const waiting = (await app.local(b.page, 'tin-local')).outbox
    check('one expense waits in the live version', waiting.length === 1)

    const a = await open('elsewhere-new')
    await other.login(a.page, u)
    await other.ready(a.page)
    await other.reset(a.page, u)

    // The live version comes back first and tries to save into the old ledger.
    await b.context.setOffline(false)
    const refused = await until(
      'the old save is refused',
      () => app.moneyWrites('elsewhere-old').find((w) => w.code === 'PT409'),
      Boolean,
    )
    check('the server refuses it', refused.status === 409)
    publish()
    await openNew(b.page, base, 'resetElsewhere')
    await app.showsTotal(b.page, '₱0.00')
    const l = await until(
      'the new ledger',
      () => app.local(b.page, UPGRADED),
      (x) => app.meta(x, 'generation') === '1' && x.envelopes.length === 3,
    )
    const kept = JSON.stringify(l.recovery)
    const [id] = idsOf(waiting)
    check('the expense is kept as a draft', l.outbox.length === 0 && kept.includes(id), {
      recovery: l.recovery.length,
    })
    check('the new ledger stays empty', (await app.server(u)).rows.length === 0)
  },
  async recurring({ open, check }) {
    const { base, publish, ...app } = await site()
    const u = await account('recurring')
    const { page } = await open('recurring-a')
    await app.enter(page, u)
    await deposit(u, 500000)
    const food = (await backend.named('categories', u)).find((c) => c.name === 'Food')
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())
    const month = (add) => {
      const [y, m] = today.split('-').map(Number)
      return new Date(Date.UTC(y, m - 1 + add, 1)).toISOString().slice(0, 10)
    }
    await backend.insert('recurring_templates', u, [
      {
        kind: 'expense',
        category_id: food.id,
        amount_centavos: 10000,
        day_of_month: 1,
        next_run_on: month(-1),
        note: 'Rent',
        money_type: 'online',
      },
    ])
    await page.reload()
    const posted = async () => ({
      rows: (await app.server(u)).rows.filter((r) => r.amount === -10000).length,
      next: (await backend.template(u)).next_run_on,
    })
    const done = (x) => x.rows >= 2 && x.next === month(1)
    // The live version may need a second visit to move its date.
    const first = await until('live posting', posted, done, 8000).catch(async () => {
      await page.reload()
      return until('live posting after a second visit', posted, done)
    })
    check('the live version posts two due months once each', first.rows === 2, first)
    publish()
    await openNew(page, base, 'recurring')
    await app.showsTotal(page, '₱4,800.00')
    const after = await posted()
    check('the new version does not post them again', after.rows === 2 && done(after), after)
  },
}

const passed = await runScenarios(scenarios, 'upgrade.mjs')
// The live version does not label its requests, so only a wrong owner matters here.
const crossed = lab.log.filter((l) => l.owner && l.sub && l.owner !== l.sub).length
checkHeaders(lab.log.filter((l) => l.owner))
console.log(`waits use ${SLOW}x time`)
for (const stop of stops) await stop()
await backend.close(passed && !crossed)
process.exit(passed && !crossed ? 0 : 1)
