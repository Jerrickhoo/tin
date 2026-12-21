// Local stand-in for Supabase auth and PostgREST. Synthetic accounts only.
// It listens on 127.0.0.1 and talks to a disposable database.
import http from 'node:http'
import { createHmac, randomUUID } from 'node:crypto'

const SECRET = 'synthetic-local-secret'
const MAX_ROWS = 1000
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const sign = (claims) => {
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}`
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`
}
function verify(token) {
  const [head, claims, mac] = (token ?? '').split('.')
  if (!mac) return null
  const expected = createHmac('sha256', SECRET).update(`${head}.${claims}`).digest('base64url')
  return mac === expected ? JSON.parse(Buffer.from(claims, 'base64url').toString()) : null
}

const ident = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name))
    throw Object.assign(new Error('bad identifier ' + name), { code: 'PGRST100' })
  return `"${name}"`
}
// Split on commas that are not inside brackets.
function splitTop(text) {
  const parts = []
  let depth = 0
  let part = ''
  for (const ch of text) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      parts.push(part)
      part = ''
    } else part += ch
  }
  if (part) parts.push(part)
  return parts
}
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }
function condition(column, expression, params) {
  if (expression.startsWith('not.'))
    return `not (${condition(column, expression.slice(4), params)})`
  const dot = expression.indexOf('.')
  const op = expression.slice(0, dot)
  const value = expression.slice(dot + 1)
  if (op === 'is' && ['null', 'true', 'false'].includes(value))
    return `${ident(column)} is ${value}`
  if (op === 'in') {
    const items = splitTop(value.slice(1, -1)).map((v) => v.replace(/^"|"$/g, ''))
    if (!items.length) return 'false'
    return `${ident(column)} in (${items.map((v) => `$${params.push(v)}`).join(',')})`
  }
  if (!OPS[op])
    throw Object.assign(new Error('unsupported filter ' + expression), { code: 'PGRST100' })
  return `${ident(column)} ${OPS[op]} $${params.push(value)}`
}
function logic(kind, body, params) {
  const terms = splitTop(body.replace(/^\(|\)$/g, '')).map((term) => {
    const nested = /^(and|or)(\(.*\))$/.exec(term)
    if (nested) return logic(nested[1], nested[2], params)
    const dot = term.indexOf('.')
    return condition(term.slice(0, dot), term.slice(dot + 1), params)
  })
  return `(${terms.join(` ${kind} `)})`
}
const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])
function where(query, params) {
  const terms = []
  for (const [key, value] of query) {
    if (RESERVED.has(key)) continue
    terms.push(
      key === 'or' || key === 'and' ? logic(key, value, params) : condition(key, value, params),
    )
  }
  return terms.length ? ` where ${terms.join(' and ')}` : ''
}
const columnsOf = (select) =>
  !select || select === '*'
    ? '*'
    : select
        .split(',')
        .map((c) => ident(c.trim()))
        .join(',')

function statusFor(code, signedIn) {
  if (/^PT\d{3}$/.test(code ?? '')) return Number(code.slice(2))
  if (code === '42501') return signedIn ? 403 : 401
  if (code === '23503' || code === '23505') return 409
  if (code === '42883' || code === 'PGRST202' || code === '42P01' || code === 'PGRST205') return 404
  if (/^(40|53|55|57|58|XX)/.test(code ?? '')) return 500
  return 400
}

/** Traps that hold or drop one request, so a test can pick the exact moment. */
export function applyRulesFrom(rules) {
  // One rule acts on one matching request. `hold` waits for release().
  // `drop` closes the socket, so the browser never sees the answer.
  function arm({ method, path, ua, when = 'before', action = 'hold', skip = 0 }) {
    const rule = { method, path, ua, when, action, skip, hit: false }
    rule.reached = new Promise((resolve) => (rule.markReached = resolve))
    rule.released = new Promise((resolve) => (rule.release = resolve))
    rules.push(rule)
    return rule
  }
  async function applyRules(when, req, url, socket) {
    for (const rule of rules) {
      if (rule.hit || rule.when !== when) continue
      if (rule.method && rule.method !== req.method) continue
      if (rule.path && !rule.path.test(url.pathname + url.search)) continue
      if (rule.ua && !(req.headers['user-agent'] ?? '').includes(rule.ua)) continue
      if (rule.skip-- > 0) continue
      rule.hit = true
      rule.markReached()
      if (rule.action === 'drop') {
        socket.destroy()
        return false
      }
      await rule.released
      if (rule.action === 'holdDrop') {
        socket.destroy()
        return false
      }
    }
    return true
  }
  return { arm, applyRules }
}

/** `tx(work)` runs work(query) in one transaction on its own connection. */
export function createLab({ tx, users, tokenSeconds = 3600 }) {
  const log = []
  const rules = []
  const refreshTokens = new Map()
  const settings = { tokenSeconds, down: false }

  const userJson = (user) => ({
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    app_metadata: {},
    user_metadata: {},
    created_at: '2026-01-01T00:00:00Z',
    factors: user.totp
      ? [
          {
            id: user.totp,
            factor_type: 'totp',
            status: 'verified',
            friendly_name: 'synthetic',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ]
      : [],
  })
  function issue(user, sessionId = randomUUID(), aal = 'aal1') {
    const now = Math.floor(Date.now() / 1000)
    const refresh = randomUUID()
    refreshTokens.set(refresh, { user, sessionId, aal })
    return {
      access_token: sign({
        sub: user.id,
        role: 'authenticated',
        aud: 'authenticated',
        email: user.email,
        session_id: sessionId,
        aal,
        amr: [{ method: 'password', timestamp: now }],
        iat: now,
        exp: now + settings.tokenSeconds,
        jti: randomUUID(),
      }),
      token_type: 'bearer',
      expires_in: settings.tokenSeconds,
      expires_at: now + settings.tokenSeconds,
      refresh_token: refresh,
      user: userJson(user),
    }
  }

  async function auth(req, url, body, claims) {
    const route = url.pathname.slice('/auth/v1'.length)
    const me = claims && users.find((u) => u.id === claims.sub)
    if (route === '/token' && url.searchParams.get('grant_type') === 'password') {
      const user = users.find((u) => u.email === body.email && u.password === body.password)
      return user
        ? [200, issue(user)]
        : [400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }]
    }
    if (route === '/token' && url.searchParams.get('grant_type') === 'refresh_token') {
      const found = refreshTokens.get(body.refresh_token)
      if (!found)
        return [
          400,
          { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' },
        ]
      refreshTokens.delete(body.refresh_token)
      return [200, issue(found.user, found.sessionId, found.aal)]
    }
    if (route === '/logout') {
      for (const [key, value] of refreshTokens)
        if (value.user.id === claims?.sub) refreshTokens.delete(key)
      return [204, null]
    }
    if (!me) return [401, { code: 401, error_code: 'no_authorization', msg: 'Login required' }]
    if (route === '/user') return [200, userJson(me)]
    const factor = /^\/factors\/([^/]+)\/(challenge|verify)$/.exec(route)
    if (factor?.[2] === 'challenge')
      return [
        200,
        { id: randomUUID(), type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 },
      ]
    if (factor?.[2] === 'verify')
      return body.code === '123456'
        ? [200, issue(me, claims.session_id, 'aal2')]
        : [422, { code: 422, error_code: 'mfa_verification_failed', msg: 'Invalid TOTP code' }]
    return [404, { msg: 'not found' }]
  }

  async function rest(req, url, body, claims) {
    const path = url.pathname.slice('/rest/v1/'.length)
    const prefer = req.headers.prefer ?? ''
    const params = []
    return tx(async (query) => {
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, String(v)]),
      )
      await query(
        "select set_config('request.jwt.claim.sub',$1,true),set_config('request.headers',$2,true)",
        [claims?.sub ?? '', JSON.stringify(headers)],
      )
      await query(`set local role ${claims ? 'authenticated' : 'anon'}`, [])

      if (path.startsWith('rpc/')) {
        const name = path.slice(4)
        const args = Object.keys(body ?? {})
        const list = args.map((key) => {
          const value = body[key]
          const json = value !== null && typeof value === 'object'
          return `${ident(key)} => $${params.push(json ? JSON.stringify(value) : value)}${json ? '::jsonb' : ''}`
        })
        let rows
        try {
          rows = await query(
            `select to_jsonb(public.${ident(name)}(${list.join(',')}))::text as body`,
            params,
          )
        } catch (error) {
          // Void functions have no JSON form, so run those without converting.
          if (!/to_jsonb|void/.test(error.message) || error.code === '42501') throw error
          throw error
        }
        return [200, rows[0]?.body == null ? null : JSON.parse(rows[0].body)]
      }

      const table = `public.${ident(path)}`
      const single = (req.headers.accept ?? '').includes('vnd.pgrst.object')
      const shape = (rows, status, extra) => {
        if (!single) return [status, rows, extra]
        if (rows.length !== 1)
          return [
            406,
            {
              code: 'PGRST116',
              message: 'Cannot coerce the result to a single JSON object',
              details: `The result contains ${rows.length} rows`,
              hint: null,
            },
          ]
        return [status, rows[0], extra]
      }
      const returning = async (sql) => {
        if (!prefer.includes('return=representation')) {
          await query(sql, params)
          return [req.method === 'POST' ? 201 : 204, null]
        }
        const wanted = columnsOf(url.searchParams.get('select'))
        const rows = await query(
          `with changed as (${sql} returning *) select coalesce(json_agg(t),'[]')::text as body from (select ${wanted} from changed) t`,
          params,
        )
        return shape(JSON.parse(rows[0].body), req.method === 'POST' ? 201 : 200)
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const filter = where(url.searchParams, params)
        const order = (url.searchParams.get('order') ?? '')
          .split(',')
          .filter(Boolean)
          .map((item) => {
            const [column, direction] = item.split('.')
            return `${ident(column)} ${direction === 'desc' ? 'desc' : 'asc'}`
          })
        const limit = Math.min(Number(url.searchParams.get('limit') ?? MAX_ROWS), MAX_ROWS)
        const extra = {}
        if (prefer.includes('count=exact')) {
          const total = (
            await query(`select count(*)::text as n from ${table}${filter}`, params)
          )[0].n
          extra['content-range'] = `*/${total}`
        }
        const rows = await query(
          `select coalesce(json_agg(t),'[]')::text as body from (select ${columnsOf(url.searchParams.get('select'))} from ${table}${filter}${order.length ? ` order by ${order.join(',')}` : ''} limit ${limit}) t`,
          params,
        )
        return shape(JSON.parse(rows[0].body), 200, extra)
      }

      if (req.method === 'POST') {
        const items = Array.isArray(body) ? body : [body]
        if (!items.length) return [201, prefer.includes('return=representation') ? [] : null]
        const named = url.searchParams.get('columns')
        const names = named
          ? named.split(',').map((c) => c.replace(/"/g, ''))
          : [...new Set(items.flatMap((item) => Object.keys(item)))]
        const columns = names.map(ident).join(',')
        params.push(JSON.stringify(items))
        let sql = `insert into ${table} (${columns}) select ${columns} from json_populate_recordset(null::${table},$1::json)`
        const target = (url.searchParams.get('on_conflict') ?? 'id').split(',').map(ident).join(',')
        if (prefer.includes('resolution=ignore-duplicates'))
          sql += ` on conflict (${target}) do nothing`
        if (prefer.includes('resolution=merge-duplicates'))
          sql += ` on conflict (${target}) do update set ${names.map((n) => `${ident(n)}=excluded.${ident(n)}`).join(',')}`
        return returning(sql)
      }

      if (req.method === 'PATCH') {
        params.push(JSON.stringify(body))
        const sets = Object.keys(body).map(
          (n) =>
            `${ident(n)}=(select ${ident(n)} from json_populate_record(null::${table},$1::json))`,
        )
        return returning(`update ${table} set ${sets.join(',')}${where(url.searchParams, params)}`)
      }
      if (req.method === 'DELETE')
        return returning(`delete from ${table}${where(url.searchParams, params)}`)
      return [405, { message: 'method not allowed' }]
    })
  }

  const { arm, applyRules } = applyRulesFrom(rules)
  const server = http.createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': req.headers.origin ?? '*',
      'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*',
      'access-control-allow-methods': 'GET,HEAD,POST,PATCH,DELETE,OPTIONS',
      'access-control-expose-headers': 'content-range',
      'access-control-max-age': '600',
    }
    // Looks like a server that cannot be reached.
    if (settings.down) return res.socket.destroy()
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const claims = verify((req.headers.authorization ?? '').replace(/^Bearer /, ''))
    const entry = {
      at: Date.now(),
      device: req.headers['user-agent'],
      method: req.method,
      path: url.pathname + url.search,
      owner: req.headers['x-tin-owner'] ?? null,
      generation: req.headers['x-tin-generation'] ?? null,
      sub: claims?.sub ?? null,
      jti: claims?.jti ?? null,
      body: url.pathname.startsWith('/auth/') ? null : raw || null,
      status: null,
      code: null,
    }
    log.push(entry)
    let status, payload, extra
    try {
      if (!(await applyRules('before', req, url, res.socket))) return
      const body = raw ? JSON.parse(raw) : null
      if (url.pathname.startsWith('/auth/v1/'))
        [status, payload] = await auth(req, url, body, claims)
      else if (!url.pathname.startsWith('/rest/v1/'))
        [status, payload] = [404, { message: 'not found' }]
      else if (claims && claims.exp * 1000 < Date.now())
        [status, payload] = [
          401,
          { code: 'PGRST301', message: 'JWT expired', details: null, hint: null },
        ]
      else [status, payload, extra] = await rest(req, url, body, claims)
    } catch (error) {
      const code = error.code ?? 'XX000'
      status = statusFor(code, !!claims)
      payload = {
        code,
        message: error.message,
        details: error.detail ?? null,
        hint: error.hint ?? null,
      }
    }
    entry.status = status
    entry.code = payload?.code ?? null
    if (!(await applyRules('after', req, url, res.socket))) return
    if (res.destroyed) return
    res.writeHead(status, { ...cors, ...(extra ?? {}), 'content-type': 'application/json' })
    res.end(req.method === 'HEAD' || status === 204 ? undefined : JSON.stringify(payload))
  })

  return {
    arm,
    log,
    settings,
    revokeSessions: () => refreshTokens.clear(),
    listen: (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve)),
    close: () =>
      new Promise((resolve) => {
        for (const rule of rules) rule.release()
        server.close(resolve)
        server.closeAllConnections()
      }),
  }
}
