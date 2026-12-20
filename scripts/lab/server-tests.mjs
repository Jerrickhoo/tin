// Runs the acceptance file against real PostgreSQL through the real client.
// Usage: node server-tests.mjs [--staging] [test file ...]
import { spawn } from 'node:child_process'
import { onStaging, openBackend, wanted } from './backend.mjs'
import { REPO } from './paths.mjs'
const API = 46592
const files = wanted.length
  ? wanted
  : ['src/db/acceptance.test.ts', 'src/db/recurring-server.test.ts']
const backend = await openBackend({ api: API, pgPort: 55441 })
const { lab, users } = backend
// The last twelve belong to the recurring tests.
for (let i = 0; i < (onStaging ? 52 : 80); i += 4)
  await Promise.all([0, 1, 2, 3].map((n) => backend.account(`p${i + n}`)))
const code = await new Promise((resolve) =>
  spawn(
    process.execPath,
    [
      REPO + '/node_modules/vitest/vitest.mjs',
      'run',
      ...files,
      '--maxWorkers=1',
      `--testTimeout=${onStaging ? 420000 : 20000}`,
      `--hookTimeout=${onStaging ? 420000 : 20000}`,
    ],
    {
      cwd: REPO,
      stdio: 'inherit',
      env: {
        ...process.env,
        VITE_SUPABASE_URL: `http://127.0.0.1:${API}`,
        VITE_SUPABASE_ANON_KEY: 'offline-synthetic',
        VITE_TIN_LAB_USERS: JSON.stringify(users),
      },
    },
  ).on('exit', resolve),
)
const bad = lab.log.filter((l) => l.status >= 400)
console.log(`lab: ${lab.log.length} requests, ${bad.length} refused`)
for (const l of bad.slice(0, 12)) console.log('  ', l.method, l.path.slice(0, 70), l.status, l.code)
await backend.close(code === 0)
process.exit(code ?? 1)
