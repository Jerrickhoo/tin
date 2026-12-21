// Makes sure the page on screen is the newest version saved on this device.
// An update can switch on while a page is still loading. That page would then
// stay on the old version, or stay blank because its files were replaced.
;(() => {
  const worker = navigator.serviceWorker
  if (!worker) return

  const reload = (reason) => {
    try {
      // Only once for the same reason, so this can never loop.
      if (sessionStorage.getItem('tin-update') === reason) return
      sessionStorage.setItem('tin-update', reason)
    } catch {
      return
    }
    location.reload()
  }

  const check = async () => {
    // Nothing is saved on the first visit, so there is nothing to compare.
    if (!worker.controller) return
    try {
      const saved = await (await fetch('/index.html')).text()
      const newest = /\/assets\/index-[\w-]+\.js/.exec(saved)?.[0]
      if (newest && !document.querySelector(`script[src="${newest}"]`)) reload(newest)
    } catch {
      // Offline with nothing saved. The next open checks again.
    }
  }

  addEventListener(
    'error',
    (event) => {
      const file = event.target
      if (file?.tagName === 'SCRIPT' && worker.controller) reload(`missing ${file.src}`)
    },
    true,
  )
  addEventListener('load', check)
  worker.addEventListener('controllerchange', check)
})()
