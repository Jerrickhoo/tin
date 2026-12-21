// Disposable PostgreSQL cluster for the local lab.
// It lives in its own folder, listens on 127.0.0.1 and is deleted on stop.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { POSTGRES, tool } from './paths.mjs'

const BIN = join(POSTGRES, '/')
const { Pool } = tool('pg')

const BOOTSTRAP = `
  create role anon; create role authenticated;
  create schema auth; create schema extensions;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
  grant usage on schema auth,public to authenticated,anon;
  grant execute on function auth.uid() to authenticated,anon;
  alter default privileges in schema public grant all on tables to authenticated,anon;
  create extension "uuid-ossp" with schema extensions;
`

/** `upTo` stops before later migrations, so an upgrade can be rehearsed. */
export async function startDatabase({ port = 55439, repo, upTo = '999' }) {
  const root = mkdtempSync(join(tmpdir(), 'tin-lab-pg-'))
  const data = join(root, 'data')
  execFileSync(
    BIN + 'initdb.exe',
    ['-D', data, '-U', 'lab', '-A', 'trust', '-E', 'UTF8', '--no-locale', '--no-sync'],
    { stdio: 'ignore' },
  )
  execFileSync(
    BIN + 'pg_ctl.exe',
    [
      '-D',
      data,
      '-l',
      join(root, 'server.log'),
      '-w',
      '-o',
      `-p ${port} -c listen_addresses=127.0.0.1 -c fsync=off -c timezone=UTC`,
      'start',
    ],
    { stdio: 'ignore' },
  )
  const pool = new Pool({ host: '127.0.0.1', port, user: 'lab', database: 'postgres', max: 20 })
  pool.on('error', () => {})
  const folder = join(repo, 'supabase/migrations')
  const files = readdirSync(folder)
    .filter((name) => name.endsWith('.sql'))
    .sort()
  const apply = async (from, to) => {
    for (const name of files) {
      if (name.slice(0, 3) < from || name.slice(0, 3) > to) continue
      try {
        await pool.query(readFileSync(join(folder, name), 'utf8'))
      } catch (error) {
        throw new Error(`Migration ${name} failed: ${error.message}`, { cause: error })
      }
    }
  }
  const stop = async () => {
    await pool.end().catch(() => {})
    spawnSync(BIN + 'pg_ctl.exe', ['-D', data, '-m', 'immediate', '-w', 'stop'], {
      stdio: 'ignore',
    })
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  try {
    await pool.query(BOOTSTRAP)
    await apply('001', upTo)
  } catch (error) {
    await stop()
    throw error
  }
  return {
    apply,
    stop,
    /** Admin query for assertions. It bypasses row security. */
    admin: async (sql, params = []) => (await pool.query(sql, params)).rows,
    addUser: (id) => pool.query('insert into auth.users values($1)', [id]),
    tx: async (work) => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        const result = await work(async (sql, params) => (await client.query(sql, params)).rows)
        await client.query('commit')
        return result
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    },
  }
}
