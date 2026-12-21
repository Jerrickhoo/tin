// Builds the app with synthetic settings, serves it locally and opens real browser profiles.
import http from 'node:http'
import { spawn } from 'node:child_process'
import { REPO, tool } from './paths.mjs'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
export { REPO }
const { chromium } = tool('playwright-core')
/** A different `key` makes a build that browsers see as another version. */
export function buildApp(outDir, apiPort, source = REPO, key = 'offline-synthetic') {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        source + '/node_modules/vite/bin/vite.js',
        'build',
        '--outDir',
        outDir,
        '--emptyOutDir',
        '--logLevel',
        'error',
      ],
      {
        cwd: source,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          VITE_SUPABASE_URL: `http://127.0.0.1:${apiPort}`,
          VITE_SUPABASE_ANON_KEY: key,
        },
      },
    )
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('exit', (code) => {
      if (code) return reject(new Error('build failed\n' + out))
      // Never open a bundle that could reach a hosted project.
      const js = readdirSync(join(outDir, 'assets'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => readFileSync(join(outDir, 'assets', f), 'utf8'))
        .join('\n')
      if (/[a-z0-9]{20}\.supabase\.co/.test(js))
        return reject(new Error('bundle names a hosted project; refusing to run'))
      if (!js.includes(`127.0.0.1:${apiPort}`))
        return reject(new Error('bundle does not use the local lab'))
      resolve()
    })
  })
}
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}
/** `folder` can be a function, so a test can publish a newer version. */
export async function serveApp(folder, port) {
  const server = http.createServer((req, res) => {
    const dir = typeof folder === 'function' ? folder() : folder
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    let file = join(dir, path)
    if (!file.startsWith(join(dir)) || !existsSync(file) || statSync(file).isDirectory())
      file = join(dir, 'index.html')
    res
      .writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
      })
      .end(readFileSync(file))
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return () =>
    new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
}
/** A profile is a folder on disk, so it survives closing and killing the browser. */
export function newProfile(name) {
  const dir = mkdtempSync(join(tmpdir(), 'tin-lab-profile-'))
  return {
    name,
    open: async (extra = {}) => {
      const context = await chromium.launchPersistentContext(dir, {
        channel: 'msedge',
        headless: true,
        userAgent: name,
        viewport: { width: 430, height: 930 },
        timezoneId: 'Asia/Manila',
        acceptDownloads: true,
        ...extra,
      })
      // The lab must never touch the internet.
      await context.route(
        (url) =>
          !['127.0.0.1', 'localhost'].includes(url.hostname) && url.protocol.startsWith('http'),
        (r) => r.abort(),
      )
      context.setDefaultTimeout(15000)
      return context
    },
    remove: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        /* Edge may still hold a file */
      }
    },
  }
}
