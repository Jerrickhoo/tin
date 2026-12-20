// The server behind the lab tests.
// Normally a throwaway local database. With --staging it is the real staging project,
// reached through a local forwarder that only lets this run's own accounts through.
import http from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { cliJson, rows, withStaging } from '../p2-staging.mjs'
import { startDatabase } from './db.mjs'
import { REPO } from './paths.mjs'
import { applyRulesFrom, createLab } from './rest.mjs'

export const onStaging = process.argv.includes('--staging')
/** Scenario names from the command line, without the switches. */
export const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
/** Staging is across the internet, so waits are longer there. Expected results never change. */
export const SLOW = onStaging ? 4 : 1
const APP_KEY = 'offline-synthetic'

const subject = (token) => {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub ?? null
  } catch {
    return null
  }
}

/** Passes the app's requests to staging, with the same log and traps as the local lab. */
function createForwarder({ url, anonKey, users }) {
  const log = []
  const rules = []
  const tokens = new Map()
  const settings = { down: false, waits: 0 }
  const { arm, applyRules } = applyRulesFrom(rules)

  const server = http.createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': req.headers.origin ?? '*',
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*',
      'access-control-allow-methods': 'GET,HEAD,POST,PATCH,DELETE,OPTIONS',
      'access-control-expose-headers': 'content-range',
      'access-control-max-age': '600',
    }
    if (settings.down) return res.socket.destroy()
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end()
    const at = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '')
    const sub = subject(bearer)
    const isLogin = at.pathname === '/auth/v1/token'
    const entry = {
      at: Date.now(),
      device: req.headers['user-agent'],
      method: req.method,
      path: at.pathname + at.search,
      owner: req.headers['x-tin-owner'] ?? null,
      generation: req.headers['x-tin-generation'] ?? null,
      sub,
      body: at.pathname.startsWith('/auth/') ? null : raw || null,
      status: null,
      code: null,
    }
    log.push(entry)
    try {
      // Only accounts made by this run may be used.
      if (
        !/^\/(rest|auth)\/v1\//.test(at.pathname) ||
        (sub && !users.some((u) => u.id === sub)) ||
        (isLogin &&
          at.searchParams.get('grant_type') === 'password' &&
          !users.some((u) => u.email === JSON.parse(raw).email))
      )
        return res.writeHead(403, cors).end('{"message":"not a lab account"}')
      if (!(await applyRules('before', req, at, res.socket))) return
      const headers = { apikey: anonKey }
      for (const [name, value] of Object.entries(req.headers))
        if (
          /^(x-.+|accept|prefer|content-type|range|range-unit|accept-profile|content-profile)$/.test(
            name,
          )
        )
          headers[name] = value
      headers.authorization = `Bearer ${!bearer || bearer === APP_KEY ? anonKey : bearer}`
      const send = () =>
        fetch(url + at.pathname + at.search, {
          method: req.method,
          headers,
          body: raw && !['GET', 'HEAD'].includes(req.method) ? raw : undefined,
        })
      let reply = await send()
      // Supabase limits how often one computer may sign in.
      while (isLogin && reply.status === 429 && settings.waits < 60) {
        settings.waits++
        await new Promise((r) => setTimeout(r, 10000))
        reply = await send()
      }
      const text = await reply.text()
      entry.status = reply.status
      try {
        const body = JSON.parse(text)
        entry.code = body?.code ?? null
        if (isLogin && body?.access_token) tokens.set(body.access_token, true)
      } catch {
        /* empty reply */
      }
      if (!(await applyRules('after', req, at, res.socket))) return
      if (res.destroyed) return
      const range = reply.headers.get('content-range')
      res.writeHead(reply.status, {
        ...cors,
        ...(range ? { 'content-range': range } : {}),
        'content-type': reply.headers.get('content-type') ?? 'application/json',
      })
      res.end(req.method === 'HEAD' || reply.status === 204 ? undefined : text)
    } catch {
      // A broken connection reaches the app as a broken connection.
      entry.code ??= 'NETWORK'
      res.socket?.destroy()
    }
  })
  return {
    arm,
    log,
    settings,
    revokeSessions: async () => {
      for (const token of tokens.keys())
        await fetch(`${url}/auth/v1/logout?scope=global`, {
          method: 'POST',
          headers: { apikey: anonKey, authorization: `Bearer ${token}` },
        })
      tokens.clear()
    },
    listen: (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve)),
    close: () =>
      new Promise((resolve) => {
        for (const rule of rules) rule.release()
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}

async function openStaging(api) {
  // This guard refuses the real project and anything not marked disposable.
  const { url, anonKey, serviceKey } = await withStaging(async ({ cli, ref, query }) => {
    const [state] = await query(
      "select to_regprocedure('public.correction_capabilities()') is not null ready",
    )
    if (!state.ready) throw new Error('Staging needs migrations 015 to 017 first.')
    const keys = rows(
      await cliJson(cli, ['projects', 'api-keys', '--project-ref', ref, '--reveal']),
    )
    const key = (name, type) => keys.find((k) => k.name === name || k.type === type)?.api_key
    return {
      url: `https://${ref}.supabase.co`,
      anonKey: key('anon', 'publishable'),
      serviceKey: key('service_role', 'secret'),
    }
  })
  const { createClient } = createRequire(REPO + '/package.json')('@supabase/supabase-js')
  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'X-Client-Info': 'tin-ledger/2' } },
  })
  const good = ({ data, error, count }, what) => {
    if (error) throw new Error(`Staging ${what}: ${error.code ?? error.message}`)
    return count ?? data
  }
  const users = []
  const lab = createForwarder({ url, anonKey, users })
  await lab.listen(api)
  const run = randomBytes(4).toString('hex')
  const mine = (table, user, columns = '*', options) =>
    admin.from(table).select(columns, options).eq('user_id', user.id)
  return {
    lab,
    users,
    account: async (name) => {
      const user = {
        email: `lab-${run}-${name}@tin-staging.test`,
        password: randomBytes(24).toString('base64url'),
      }
      const made = good(
        await admin.auth.admin.createUser({ ...user, email_confirm: true }),
        'account',
      )
      user.id = made.user.id
      users.push(user)
      return user
    },
    liveRows: async (user) =>
      good(
        await mine('entries', user, 'id,group_id,amount_centavos,occurred_at')
          .is('voided_at', null)
          .order('created_at'),
        'entries',
      ).map((r) => ({ ...r, amount: Number(r.amount_centavos) })),
    count: async (table, user) =>
      good(await mine(table, user, '*', { count: 'exact', head: true }), table),
    generation: async (user) =>
      Number(good(await mine('ledger_generations', user), 'generation')[0]?.generation ?? 0),
    named: async (table, user) => good(await mine(table, user, 'id,name'), table),
    template: async (user) =>
      good(await mine('recurring_templates', user, 'next_run_on'), 'template')[0],
    insert: async (table, user, items) =>
      good(
        await admin.from(table).insert(items.map((item) => ({ ...item, user_id: user.id }))),
        table,
      ),
    /** Removes this run's accounts. A failed run keeps them as evidence. */
    close: async (passed) => {
      await lab.close()
      if (lab.settings.waits) console.log(`waited ${lab.settings.waits} times for sign-in limits`)
      if (!passed) return console.log(`kept ${users.length} staging accounts (lab-${run}-…)`)
      let removed = 0
      for (const user of users) if (!(await admin.auth.admin.deleteUser(user.id)).error) removed++
      console.log(`removed ${removed} of ${users.length} throwaway staging accounts`)
    },
  }
}

async function openLocal(api, pgPort, upTo) {
  const db = await startDatabase({ repo: REPO, port: pgPort, upTo })
  const users = []
  const lab = createLab({ tx: db.tx, users })
  await lab.listen(api)
  return {
    db,
    lab,
    users,
    account: async (name) => {
      const user = { id: randomUUID(), email: `${name}@lab.test`, password: 'synthetic-pass' }
      users.push(user)
      await db.addUser(user.id)
      return user
    },
    liveRows: (user) =>
      db.admin(
        'select id,group_id,amount_centavos::int amount,occurred_at from public.entries where user_id=$1 and voided_at is null order by created_at',
        [user.id],
      ),
    count: async (table, user) =>
      (await db.admin(`select count(*)::int n from public.${table} where user_id=$1`, [user.id]))[0]
        .n,
    generation: async (user) =>
      (
        await db.admin('select generation::int g from public.ledger_generations where user_id=$1', [
          user.id,
        ])
      )[0]?.g ?? 0,
    named: (table, user) =>
      db.admin(`select id,name from public.${table} where user_id=$1`, [user.id]),
    template: async (user) =>
      (
        await db.admin(
          'select next_run_on::text from public.recurring_templates where user_id=$1',
          [user.id],
        )
      )[0],
    insert: (table, user, items) => {
      const names = ['user_id', ...Object.keys(items[0])].join(',')
      return db.admin(
        `insert into public.${table}(${names}) select ${names} from json_populate_recordset(null::public.${table},$1::json)`,
        [JSON.stringify(items.map((item) => ({ ...item, user_id: user.id })))],
      )
    },
    close: async () => {
      await lab.close()
      await db.stop()
    },
  }
}

export async function openBackend({ api, pgPort, upTo }) {
  const backend = onStaging ? await openStaging(api) : await openLocal(api, pgPort, upTo)
  return {
    ...backend,
    /** Adds money straight to the Needs envelope, as another device would have. */
    deposit: async (user, centavos, count = 1) => {
      const needs = (await backend.named('envelopes', user)).find((e) => e.name === 'Needs')
      const at = new Date(Date.now() - 3600000).toISOString()
      await backend.insert(
        'entries',
        user,
        Array.from({ length: count }, () => {
          const id = randomUUID()
          return {
            id,
            group_id: id,
            kind: 'income',
            envelope_id: needs.id,
            amount_centavos: centavos,
            money_type: 'online',
            occurred_at: at,
          }
        }),
      )
    },
  }
}
