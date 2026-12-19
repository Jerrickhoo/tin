// Runs the acceptance file against real PostgreSQL through the real client.
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { startDatabase } from './db.mjs'
import { createLab } from './rest.mjs'
import { REPO } from './paths.mjs'
const API = 46592
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['src/db/acceptance.test.ts', 'src/db/recurring-server.test.ts']
const db = await startDatabase({ repo: REPO, port: 55441 })
const users = Array.from({ length: 80 }, (_, i) => ({
  id: randomUUID(),
  email: `p${i}@lab.test`,
  password: 'synthetic-pass',
}))
for (const u of users) await db.addUser(u.id)
const lab = createLab({ tx: db.tx, users })
await lab.listen(API)
const code = await new Promise((resolve) =>
  spawn(
    process.execPath,
    [
      REPO + '/node_modules/vitest/vitest.mjs',
      'run',
      ...files,
      '--maxWorkers=1',
      '--testTimeout=20000',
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
await lab.close()
await db.stop()
process.exit(code ?? 1)
