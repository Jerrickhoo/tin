// Steps a person takes in the app, and the runner shared by the browser tests.
import { newProfile } from './app.mjs'
import { SLOW, wanted } from './backend.mjs'

export async function until(what, read, want, ms = 15000) {
  const end = Date.now() + ms * SLOW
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

export function appSteps(BASE, backend) {
  const { lab } = backend
  async function login(page, user, base = BASE) {
    await page.goto(base + '/')
    await page.getByLabel('Email').fill(user.email)
    await page.locator('#login-password').fill(user.password)
    await page.getByRole('button', { name: 'Log in' }).click()
  }
  const ready = (page) => page.getByRole('heading', { name: 'Envelopes', exact: true }).waitFor()
  const server = async (u) => {
    const [rows, envelopes, categories, generation] = await Promise.all([
      backend.liveRows(u),
      backend.count('envelopes', u),
      backend.count('categories', u),
      backend.generation(u),
    ])
    return { rows, envelopes, categories, generation }
  }
  const seeded = (u, g) =>
    until(
      `seeded at generation ${g}`,
      () => server(u),
      (x) => x.generation === g && x.envelopes === 3 && x.categories === 8,
    )
  async function enter(page, u, g = 0, base = BASE) {
    await login(page, u, base)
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
  async function clickReset(page, base = BASE) {
    await page.goto(base + '/settings/account')
    await page.getByRole('button', { name: /Reset this account/ }).click()
    await page.getByLabel('Type RESET to confirm').fill('RESET')
    await page.getByRole('button', { name: 'Erase everything' }).click()
  }
  async function reset(page, u, base = BASE) {
    await clickReset(page, base)
    await seeded(u, 1)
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
  const moneyWrites = (ua) =>
    lab.log.filter(
      (l) =>
        l.device === ua &&
        (/apply_financial_operation/.test(l.path) ||
          (/\/rest\/v1\/entries/.test(l.path) && l.method !== 'GET')),
    )
  return {
    login,
    ready,
    server,
    seeded,
    enter,
    total,
    showsTotal,
    spend,
    clickReset,
    reset,
    local,
    store: (u) => 'tin-local:' + u.id,
    meta: (l, key) => l?.meta.find((m) => m.key === key)?.value,
    moneyWrites,
  }
}

/** Runs the scenarios, three at a time. Returns true when every check passed. */
export async function runScenarios(scenarios, file) {
  const queue = Object.entries(scenarios).filter(([n]) => !wanted.length || wanted.includes(n))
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
        context.setDefaultTimeout(15000 * SLOW)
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
            (e.stack.match(new RegExp(file + ':\\d+')) ?? '') +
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
      results.push(...lines)
      console.log(`\n${name} (${((Date.now() - t) / 1000).toFixed(0)}s)`)
      for (const l of lines)
        console.log(
          `  ${l.pass ? 'PASS' : 'FAIL'} ${l.what}${!l.pass && l.detail !== undefined ? ' -> ' + JSON.stringify(l.detail) : ''}`,
        )
    }
  }
  await Promise.all([worker(), worker(), worker()])
  const failed = results.filter((l) => !l.pass).length
  console.log(`\n${results.length - failed} of ${results.length} checks passed`)
  return results.length > 0 && failed === 0
}

/** Every request must carry the signed-in person's own id. */
export function checkHeaders(log) {
  const stamped = log.filter((l) => l.path.startsWith('/rest/') && l.sub)
  const crossed = stamped.filter((l) => l.owner && l.owner !== l.sub),
    bare = stamped.filter((l) => !l.owner)
  console.log(
    `headers: ${stamped.length} requests, ${crossed.length} owner mismatches, ${bare.length} unstamped`,
  )
  for (const l of [...crossed.slice(0, 4), ...bare.slice(0, 4)])
    console.log('  ', l.device, l.method, l.path.slice(0, 80), l.status, l.code)
  return crossed.length === 0 && bare.length === 0
}
