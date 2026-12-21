import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const source = readFileSync(new URL('../public/app-update.js', import.meta.url), 'utf8')
const OLD = '/assets/index-old1.js'
const NEW = '/assets/index-new2.js'

/** Runs the script in a made-up page that shows `running` while `saved` is on the device. */
function openPage({
  running = OLD,
  saved = OLD,
  controller = {},
  storage = new Map(),
  worker,
} = {}) {
  const listeners = {}
  const page = { saved, reloads: 0, storage }
  const serviceWorker =
    worker === null
      ? undefined
      : { controller, addEventListener: (name, run) => (listeners[name] = run) }
  const names = {
    navigator: { serviceWorker },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    location: { reload: () => page.reloads++ },
    document: { querySelector: (query) => (query.includes(`"${running}"`) ? {} : null) },
    fetch: async () => {
      if (page.saved === null) throw new TypeError('offline')
      return { text: async () => `<script type="module" src="${page.saved}"></script>` }
    },
    addEventListener: (name, run) => (listeners[name] = run),
  }
  new Function(...Object.keys(names), source)(...Object.values(names))
  page.fire = (name, event) => listeners[name]?.(event)
  return page
}

test('update check reloads a page that started on an older version', async () => {
  const page = openPage({ saved: NEW })
  await page.fire('load')
  assert.equal(page.reloads, 1)
})
test('update check leaves a current page alone', async () => {
  const page = openPage()
  await page.fire('load')
  await page.fire('controllerchange')
  assert.equal(page.reloads, 0)
  page.saved = NEW
  await page.fire('controllerchange')
  assert.equal(page.reloads, 1)
})
test('update check does nothing offline, on a first visit or without support', async () => {
  for (const options of [{ saved: null }, { saved: NEW, controller: null }, { worker: null }]) {
    const page = openPage(options)
    await page.fire('load')
    page.fire('error', { target: { tagName: options.saved ? 'IMG' : 'P' } })
    assert.equal(page.reloads, 0)
  }
})
test('update check recovers once when a file is gone, and never loops', async () => {
  const storage = new Map()
  const missing = { target: { tagName: 'SCRIPT', src: OLD } }
  for (const expected of [1, 0, 0]) {
    const page = openPage({ storage })
    page.fire('error', missing)
    assert.equal(page.reloads, expected)
  }
  for (const expected of [1, 0, 0]) {
    const page = openPage({ saved: NEW, storage })
    await page.fire('load')
    assert.equal(page.reloads, expected)
  }
})
