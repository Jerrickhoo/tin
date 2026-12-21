// Tests the 015–017 release script on real PostgreSQL with made-up accounts.
// It never connects to a hosted project and never reads this app's settings.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  RELEASE,
  ReleaseError,
  apply,
  installSql,
  prepare,
  safeMessage,
  verify,
} from '../release-015-017.mjs'
import { startDatabase } from './db.mjs'
import { REPO, tool, toolPath } from './paths.mjs'

const { Client } = tool('pg')
const PORT = 55442
const PRIVATE = 'PRIVATE-NOTE-DO-NOT-PRINT'
const MIGRATIONS = join(REPO, 'supabase/migrations')
const REF = 'syntheticproject0000'
const work = mkdtempSync(join(tmpdir(), 'tin-release-lab-'))
const printed = []
const done = []

const connect = async (database, user = 'lab') => {
  const client = new Client({ host: '127.0.0.1', port: PORT, user, database })
  client.on('error', () => {})
  await client.connect()
  return client
}
const sql = async (database, text, params) => {
  const client = await connect(database)
  try {
    return (await client.query(text, params)).rows
  } finally {
    await client.end()
  }
}
/** Sends a whole script on a new connection, like the Supabase tool does. */
const send = async (database, text) => {
  const client = await connect(database, 'tin_admin')
  try {
    return [await client.query(text)].flat().findLast((r) => r.fields?.length)?.rows ?? []
  } finally {
    await client.end()
  }
}
const version = (name) => name.slice(0, 3)
const files = readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql'))
async function install(database, from, to) {
  for (const name of files.filter((f) => version(f) >= from && version(f) <= to)) {
    const source = readFileSync(join(MIGRATIONS, name), 'utf8')
    await send(database, source)
    // Production never recorded 005 and 006.
    if (!['005', '006'].includes(version(name)))
      await sql(
        database,
        'insert into supabase_migrations.schema_migrations(version,name,statements) values($1,$2,$3)',
        [version(name), name.slice(4, -4), [source]],
      )
  }
}

// ---------- a made-up ledger with every kind of record ----------

const people = { rich: randomUUID(), old: randomUUID(), empty: randomUUID() }
const rich = { env: randomUUID(), cat: randomUUID() }
async function fillLedger(database) {
  const client = await connect(database, 'tin_admin')
  const q = (text, params) => client.query(text, params)
  for (const id of Object.values(people)) await q('insert into auth.users values($1)', [id])
  for (const id of Object.values(people))
    await q('insert into public.profiles(id,display_name) values($1,$2)', [id, PRIVATE])
  await q(
    "insert into public.envelopes(id,user_id,name) values($1,$2,'Needs'),(gen_random_uuid(),$2,'Wants'),($3,$3,'Old tin')",
    [rich.env, people.rich, people.old],
  )
  await q("insert into public.categories(id,user_id,envelope_id,name) values($1,$2,$3,'Bills')", [
    rich.cat,
    people.rich,
    rich.env,
  ])
  // Plain rows from before the financial journal existed.
  await q(
    `insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,note,occurred_at)
     select gen_random_uuid(),$1,gen_random_uuid(),'income',$1,1000+n,$2,now()-n*interval '1 day' from generate_series(1,40) n`,
    [people.old, PRIVATE],
  )
  await q(
    `insert into public.recurring_templates(user_id,kind,category_id,amount_centavos,day_of_month,next_run_on,note)
     values($1,'expense',$2,5000,31,'2027-01-31',$3)`,
    [people.rich, rich.cat, PRIVATE],
  )
  for (const table of ['checkin_days', 'streak_saves'])
    await q(
      `insert into public.${table}(user_id,day_key) values($1,'2026-12-01'),($1,'2026-12-02'),($2,'2026-12-02')`,
      [people.rich, people.old],
    )

  await q("select set_config('request.jwt.claim.sub',$1,false)", [people.rich])
  await q(
    `select set_config('request.headers','{"x-client-info":"tin-ledger/2","x-tin-goals":"1","x-tin-schedules":"1"}',false)`,
  )
  await q('set role authenticated')
  const at = new Date().toISOString()
  const month = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
  }).format(new Date())
  const command = (amount = 0, extra = {}, financial = {}) => {
    const id = randomUUID(),
      group = randomUUID()
    return {
      id,
      action: 'post',
      recorded_at: at,
      rows: amount
        ? [
            {
              id: randomUUID(),
              group_id: group,
              kind: amount < 0 ? 'expense' : 'income',
              envelope_id: rich.env,
              category_id: null,
              amount_centavos: amount,
              note: PRIVATE,
              occurred_at: at,
              money_type: 'online',
              voided_at: null,
              void_reason: null,
              financial: {
                version: 1,
                intent: amount < 0 ? 'purchase' : 'ordinary_income',
                operation_id: id,
                recorded_at: at,
                chain_id: group,
                ...financial,
              },
            },
          ]
        : [],
      ...extra,
    }
  }
  const call = (op) => q('select public.apply_financial_operation($1::jsonb)', [JSON.stringify(op)])
  const event = (type, key, extra) => ({
    id: randomUUID(),
    type,
    key,
    previous_event_id: null,
    ...extra,
  })

  // Income with a budget month.
  const income = command(900000)
  const incomeGroup = income.rows[0].group_id
  income.budget_event = {
    type: 'assignment',
    key: `assignment:${incomeGroup}`,
    receipt_chain_id: incomeGroup,
    previous_event_id: null,
    month: '2026-11',
  }
  await call(income)
  // A purchase with a claim, a repayment and a refund.
  const purchase = command(-60000)
  const origin_group_id = purchase.rows[0].group_id
  await call(purchase)
  const obligation_id = randomUUID()
  await call(
    command(0, {
      action: 'claim',
      obligation: {
        id: obligation_id,
        type: 'expense_reimbursement',
        origin_group_id,
        amount_centavos: 40000,
        person: PRIVATE,
        due_on: null,
        note: null,
        recorded_at: at,
        voided_at: null,
      },
    }),
  )
  await call(
    command(15000, {}, { intent: 'expense_reimbursement', origin_group_id, obligation_id }),
  )
  await call(command(20000, {}, { intent: 'merchant_refund', origin_group_id }))
  // A corrected purchase.
  const wrong = command(-20000)
  await call(wrong)
  const wrongGroup = wrong.rows[0].group_id
  await call(
    command(
      -25000,
      { action: 'correct', predecessor: wrong.rows },
      { corrects_group_id: wrongGroup, chain_id: wrongGroup },
    ),
  )
  // A goal with money set aside.
  const goal_id = randomUUID()
  const goal = event('goal', `goal:${goal_id}`, {
    envelope_id: rich.env,
    goal_id,
    name: 'Watch',
    target_centavos: 100000,
    mode: 'one_time',
    deadline: null,
    state: 'active',
  })
  await call(command(0, { goal_events: [goal] }))
  const hold = event('reserve', '', {
    envelope_id: rich.env,
    goal_id,
    amount_centavos: 30000,
    month,
  })
  hold.key = `reserve:${hold.id}`
  await call(command(0, { goal_events: [hold] }))
  // An installment with one bill that is partly paid.
  const schedule_id = randomUUID()
  const terms = event('schedule', `schedule:${schedule_id}`, {
    schedule_id,
    name: 'Installments',
    kind: 'installment',
    envelope_id: rich.env,
    category_id: rich.cat,
    money_type: 'online',
    start_on: `${month}-01`,
    day: 1,
    effective_month: month,
    state: 'active',
    amounts: [100000, 100000],
    fees: [0, 1],
    purchase_reviewed: true,
    legacy_template_id: null,
    cutover_on: null,
  })
  await call(command(0, { schedule_events: [terms] }))
  const bill = event('occurrence', `due:${schedule_id}:1`, {
    schedule_id,
    definition_id: terms.id,
    period: '1',
    due_on: `${month}-01`,
    amount_centavos: 100000,
    fee_centavos: 0,
  })
  const aside = event('reservation', `reservation:${bill.key}`, {
    occurrence_key: bill.key,
    amount_centavos: 100000,
  })
  await call(command(0, { schedule_events: [bill, aside] }))
  const payment = command(-40000)
  const chain = payment.rows[0].group_id
  payment.schedule_events = [
    event('payment', `payment:${chain}`, {
      purchase_chain_id: chain,
      allocations: [{ occurrence_key: bill.key, amount_centavos: 40000 }],
    }),
  ]
  await call(payment)
  await client.end()
}

// ---------- checks ----------

const TABLE_LIST = `select c.relname from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r' order by 1`
/** Everything in the database: rows, code, access and history. */
async function fingerprint(database) {
  const parts = []
  for (const { relname } of await sql(database, TABLE_LIST))
    parts.push([
      relname,
      await sql(database, `select t::text row from public.${relname} t order by 1`),
    ])
  parts.push(
    await sql(
      database,
      `select p.oid::regprocedure::text name,md5(pg_get_functiondef(p.oid)) code,p.proacl::text
       from pg_proc p where p.pronamespace='public'::regnamespace order by 1`,
    ),
    await sql(
      database,
      `select t.tgrelid::regclass::text,t.tgname from pg_trigger t join pg_class c on c.oid=t.tgrelid
       where c.relnamespace='public'::regnamespace order by 1,2`,
    ),
    await sql(
      database,
      'select version,name,statements from supabase_migrations.schema_migrations order by 1',
    ),
  )
  return JSON.stringify(parts)
}
const rowsOnly = async (database) =>
  JSON.stringify(
    JSON.parse(await fingerprint(database)).filter(
      ([name]) => typeof name === 'string' && name !== 'ledger_generations',
    ),
  )

async function refuses(work, pattern) {
  let error
  try {
    await work()
  } catch (caught) {
    error = caught
  }
  assert.ok(error, 'It should have refused')
  assert.ok(error instanceof ReleaseError, `Unexpected error: ${error.stack}`)
  printed.push(safeMessage(error))
  assert.match(error.message, pattern)
}

const db = await startDatabase({ repo: REPO, port: PORT, upTo: '000' })
let failed = false
let copies = 0
/** A private copy of a prepared database, with its own output folder. */
async function copy(template) {
  const database = `case_${++copies}`
  await sql('template1', `create database ${database} template ${template} owner tin_admin`)
  const output = join(work, database)
  mkdirSync(output)
  const target = { name: 'staging', ref: REF, query: (text) => send(database, text) }
  const options = { output, say: (text) => printed.push(text) }
  return { database, output, target, options }
}
async function changedFolder(name, change) {
  const folder = mkdtempSync(join(work, 'migrations-'))
  cpSync(MIGRATIONS, folder, { recursive: true })
  const file = join(
    folder,
    files.find((f) => version(f) === name),
  )
  writeFileSync(file, change(readFileSync(file, 'utf8').replaceAll('\r', '')))
  return folder
}
const releaseFiles = () =>
  files
    .filter((f) => RELEASE.includes(version(f)))
    .map((f) => ({
      version: version(f),
      name: f.slice(4, -4),
      source: readFileSync(join(MIGRATIONS, f), 'utf8').replaceAll('\r', ''),
    }))

const cases = {
  'installs 015, 016 and 017, keeps every row, and refuses a second run': async () => {
    const { database, output, target, options } = await copy('at014')
    const before = await fingerprint(database)
    const rows = await rowsOnly(database)
    const ready = await prepare(target, options)
    assert.deepEqual(ready.to_install, RELEASE)
    assert.ok(ready.table_counts.entries > 45 && ready.table_counts.ledger_audit > 8)
    for (const [table, count] of Object.entries(ready.table_counts))
      assert.ok(count > 0, `The made-up ledger has no ${table}`)
    assert.equal(await fingerprint(database), before, 'Prepare must only read')

    await refuses(() => apply(target, { ...options, code: undefined }), /--backup/)
    await refuses(() => apply(target, { ...options, code: '00000000' }), /--backup/)
    await refuses(() => verify(target, options), /Not everything is installed/)
    assert.equal(await fingerprint(database), before)

    const result = await apply(target, { ...options, code: ready.backup_code })
    assert.deepEqual(result.installed, RELEASE)
    assert.equal(await rowsOnly(database), rows, 'Every existing row must be identical')
    const checked = await verify(target, options)
    assert.equal(checked.accounts_checked, 3)

    const after = await fingerprint(database)
    await refuses(() => apply(target, { ...options, code: ready.backup_code }), /already installed/)
    const again = await prepare(target, options)
    assert.deepEqual(again.to_install, [])
    await verify(target, options)
    assert.equal(await fingerprint(database), after)
    const backups = readdirSync(output).filter((f) => f.startsWith('tin-'))
    assert.equal(backups.length, 2, 'An older backup must never be replaced')
    assert.ok(backups.every((f) => f.endsWith('.local')))
    for (const f of readdirSync(output).filter((f) => f.endsWith('.json')))
      printed.push(readFileSync(join(output, f), 'utf8'))
  },
  'the app that is live today still saves after the install': async () => {
    const { database, target, options } = await copy('at014')
    const ready = await prepare(target, options)
    await apply(target, { ...options, code: ready.backup_code })
    const id = randomUUID()
    await send(
      database,
      `begin;set local role authenticated;set local request.jwt.claim.sub='${people.old}';
       set local request.headers='{"x-client-info":"tin-ledger/2"}';
       insert into public.entries(id,group_id,kind,envelope_id,amount_centavos,occurred_at)
       values('${id}','${id}','income','${people.old}',100,now());commit;`,
    )
    assert.equal((await sql(database, 'select 1 from public.entries where id=$1', [id])).length, 1)
    await refuses(() => verify(target, options), /only if Tin was used after/)
  },
  'installs only 016 and 017 when 015 is already there': async () => {
    const { database, target, options } = await copy('at015')
    const rows = await rowsOnly(database)
    const ready = await prepare(target, options)
    assert.deepEqual(ready.already_installed, ['015'])
    const result = await apply(target, { ...options, code: ready.backup_code })
    assert.deepEqual(result.installed, ['016', '017'])
    await verify(target, options)
    assert.equal(await rowsOnly(database), rows)
  },
  'installs only 017 and keeps an earlier account reset': async () => {
    const { database, target, options } = await copy('at016')
    await sql(database, 'insert into public.ledger_generations values($1,2)', [people.rich])
    const ready = await prepare(target, options)
    assert.equal(ready.table_counts.ledger_generations, 1)
    const result = await apply(target, { ...options, code: ready.backup_code })
    assert.deepEqual(result.installed, ['017'])
    await verify(target, options)
    assert.deepEqual(await sql(database, 'select generation::int from public.ledger_generations'), [
      { generation: 2 },
    ])
  },
  'refuses when money was added after the backup': async () => {
    const { database, target, options } = await copy('at014')
    const ready = await prepare(target, options)
    await sql(
      database,
      `insert into public.entries(id,user_id,group_id,kind,envelope_id,amount_centavos,occurred_at)
       values(gen_random_uuid(),$1,gen_random_uuid(),'income',$1,1,now())`,
      [people.old],
    )
    const before = await fingerprint(database)
    await refuses(
      () => apply(target, { ...options, code: ready.backup_code }),
      /changed after the backup.*nothing was installed/,
    )
    assert.equal(await fingerprint(database), before)
  },
  'refuses when history and reality disagree': async () => {
    const { database, target, options } = await copy('at015')
    await sql(database, "delete from supabase_migrations.schema_migrations where version='015'")
    await refuses(() => prepare(target, options), /015 is installed but missing from the history/)
    await sql(
      database,
      "insert into supabase_migrations.schema_migrations(version) values('015'),('016')",
    )
    await refuses(() => prepare(target, options), /lists migration 016, but its changes/)
    await sql(database, "delete from supabase_migrations.schema_migrations where version='016'")
    await sql(database, 'drop function public.subscription_cycles_capabilities()')
    await refuses(() => prepare(target, options), /015 is only partly installed/)
  },
  'refuses unknown tables and server code edited by hand, but allows extra functions': async () => {
    const { database, target, options } = await copy('at014')
    await sql(
      database,
      `create function public.supabase_extra() returns integer language sql as 'select 1'`,
    )
    await prepare(target, options)
    await sql(
      database,
      `create or replace function public.goals_capabilities() returns integer language sql stable set search_path='' as 'select 1+0'`,
    )
    await refuses(() => prepare(target, options), /differs from this project.*goals_capabilities/)
    await sql(database, 'create table public.surprise(id uuid)')
    await refuses(() => prepare(target, options), /tables this script does not know/)
  },
  'refuses a changed migration, a damaged backup and the wrong project': async () => {
    const { database, output, target, options } = await copy('at014')
    const before = await fingerprint(database)
    const ready = await prepare(target, options)
    const code = ready.backup_code
    const folder = await changedFolder('017', (s) => s + '\n-- later edit\n')
    await refuses(() => apply(target, { ...options, code, folder }), /migration files changed/)
    const other = { ...target, ref: 'anotherproject000000' }
    await refuses(() => apply(other, { ...options, code }), /different project/)
    await refuses(
      () => apply({ ...target, name: 'production' }, { ...options, code }),
      /Run prepare production first/,
    )
    const backup = join(
      output,
      readdirSync(output).find((f) => f.startsWith('tin-')),
    )
    writeFileSync(backup, readFileSync(backup, 'utf8').replace('Needs', 'Wants'))
    await refuses(() => apply(target, { ...options, code }), /damaged or was changed/)
    assert.equal(await fingerprint(database), before)
  },
  'Windows line endings do not count as a change': async () => {
    const { target, options } = await copy('at014')
    const ready = await prepare(target, options)
    const folder = mkdtempSync(join(work, 'migrations-'))
    for (const f of files)
      writeFileSync(
        join(folder, f),
        readFileSync(join(MIGRATIONS, f), 'utf8').replaceAll('\r', '').replaceAll('\n', '\r\n'),
      )
    await apply(target, { ...options, code: ready.backup_code, folder })
    await verify(target, { ...options, folder })
  },
  'the rehearsal catches a migration that changes money': async () => {
    const { database, target, options } = await copy('at014')
    const before = await fingerprint(database)
    const folder = await changedFolder(
      '017',
      (s) => s + "\nupdate public.profiles set display_name='changed';\n",
    )
    await refuses(async () => {
      try {
        await prepare(target, { ...options, folder })
      } catch (error) {
        throw new ReleaseError(safeMessage(error))
      }
    }, /changed existing data/)
    assert.equal(await fingerprint(database), before)
  },
  'the install undoes itself after any bad change, even without a rehearsal': async () => {
    const { database, target } = await copy('at014')
    const before = await fingerprint(database)
    const snapshotMd5 = await currentMd5(target)
    const bad = {
      TIN_DATA_CHANGED: 'delete from public.streak_saves;',
      TIN_STRUCTURE_CHANGED: 'alter table public.entries add constraint extra check (true);',
      TIN_GENERATIONS_NOT_EMPTY:
        'insert into public.ledger_generations select id,0 from public.profiles;',
      TIN_LEDGER_INVALID: `create or replace function public.validate_goal_history(p_uid uuid) returns void language plpgsql set search_path='' as $$ begin raise exception '${PRIVATE}'; end $$;`,
      TIN_ACCESS_WRONG: 'grant execute on function public.require_ledger_generation() to anon;',
      'division by zero': 'select 1/0;',
    }
    for (const [reason, extra] of Object.entries(bad)) {
      const migrations = releaseFiles()
      migrations[2].source += `\n${extra}\n`
      await assert.rejects(
        target.query(installSql({ installed: [], snapshotMd5, migrations })),
        (error) => {
          printed.push(safeMessage(error))
          return error.message.includes(reason)
        },
      )
      assert.equal(await fingerprint(database), before, `${reason} must leave no trace`)
    }
    // The same unmodified install does pass, so the refusals above are real.
    await target.query(installSql({ installed: [], snapshotMd5, migrations: releaseFiles() }))
  },
  'explains a busy database, a lost reply and an unknown result': async () => {
    const { database, target, options } = await copy('at014')
    const before = await fingerprint(database)
    const ready = await prepare(target, options)
    const run = (query) => () =>
      apply({ ...target, query }, { ...options, code: ready.backup_code })
    const isInstall = (text) => text.includes('tin_release_before')

    const busy = await connect(database)
    await busy.query('begin;select count(*) from public.entries')
    await refuses(run(target.query), /busy.*nothing was installed/)
    await busy.query('rollback')
    await busy.end()
    assert.equal(await fingerprint(database), before)

    let sent = false
    await refuses(
      run(async (text) => {
        if (isInstall(text)) sent = true
        if (sent) throw new Error(`${PRIVATE} network`)
        return target.query(text)
      }),
      /result is unknown.*Do not run apply again/,
    )
    await refuses(
      run(async (text) => {
        const rows = await target.query(text)
        if (isInstall(text)) throw new Error(`${PRIVATE} timed out`)
        return rows
      }),
      /finished, but its reply was lost/,
    )
    await verify(target, options)
  },
  'verify notices missing code and loosened access': async () => {
    const { database, target, options } = await copy('at014')
    const ready = await prepare(target, options)
    await apply(target, { ...options, code: ready.backup_code })
    await sql(database, 'grant select on public.ledger_generations to anon')
    await refuses(() => verify(target, options), /Permissions are wrong/)
    await sql(database, 'revoke select on public.ledger_generations from anon')
    await verify(target, options)
    await sql(
      database,
      'create policy leak on public.entries for select to authenticated using (true)',
    )
    await refuses(() => verify(target, options), /wrong rows in entries/)
    await sql(database, 'drop policy leak on public.entries')
    await sql(database, 'alter table public.entries disable trigger check_ledger_generation')
    await refuses(() => verify(target, options), /differs from the rehearsal/)
  },
}
// Stand-ins for the Supabase tool and the hosted web API, used by the next case.
const FAKE_TOOL = {
  'projects.js': `console.log(JSON.stringify([{ id: '${REF}', name: 'tin' }]))`,
  'link.js': '',
  'db.js': `const { Client } = require(process.env.TIN_LAB_PG)
    const sql = require('fs').readFileSync(process.argv[process.argv.indexOf('--file') + 1], 'utf8')
    const client = new Client({ host: '127.0.0.1', port: ${PORT}, user: 'tin_admin', database: process.env.TIN_LAB_DATABASE })
    client.connect().then(() => client.query(sql)).then(
      (r) => { console.log(JSON.stringify({ rows: [r].flat().findLast((x) => x.fields?.length)?.rows ?? [] })); return client.end() },
      (e) => { console.error(e.message, '${PRIVATE}'); process.exit(1) },
    )`,
  'web.mjs': `globalThis.fetch = async (url) => {
      if (!url.startsWith('https://${REF}.supabase.co/rest/v1/rpc/')) throw new Error('Unexpected request')
      return { ok: false, status: 401, json: async () => ({ code: '42501', message: 'permission denied for function ' + url.split('/').at(-1) }) }
    }`,
  '.env': `VITE_SUPABASE_URL=https://${REF}.supabase.co\nVITE_SUPABASE_ANON_KEY=sb_publishable_fake\n`,
  'package.json': '{}',
}
cases['the real command works from prepare to verify'] = async () => {
  const { database, output } = await copy('at014')
  const rows = await rowsOnly(database)
  const project = join(output, 'project')
  mkdirSync(project)
  for (const folder of ['scripts', 'supabase/migrations'])
    cpSync(join(REPO, folder), join(project, folder), { recursive: true })
  for (const [name, text] of Object.entries(FAKE_TOOL)) writeFileSync(join(project, name), text)
  const packages = join(project, 'node_modules')
  symlinkSync(join(REPO, 'node_modules'), packages, 'junction')
  const command = (...args) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        [join(project, 'scripts/release-015-017.mjs'), ...args],
        {
          cwd: project,
          env: {
            ...process.env,
            P2_SUPABASE_CLI: process.execPath,
            TIN_LAB_PG: toolPath('pg'),
            TIN_LAB_DATABASE: database,
            NODE_OPTIONS: `--import=${pathToFileURL(join(project, 'web.mjs')).href}`,
          },
        },
        (error, stdout, stderr) => {
          printed.push(stdout, stderr)
          resolve({ ok: !error, text: stdout + stderr })
        },
      ),
    )
  try {
    const early = await command('apply', 'production', '--backup=00000000')
    assert.ok(!early.ok && early.text.includes('Run prepare production first'), early.text)
    const ready = await command('prepare', 'production')
    assert.ok(ready.ok, ready.text)
    const code = /--backup=([a-f0-9]{8})/.exec(ready.text)[1]
    const wrong = await command('verify', 'production')
    assert.ok(!wrong.ok && wrong.text.includes('Not everything is installed'), wrong.text)
    const result = await command('apply', 'production', `--backup=${code}`)
    assert.ok(result.ok, result.text)
    const checked = await command('verify', 'production')
    assert.ok(checked.ok && checked.text.includes('"website_check": "passed"'), checked.text)
    assert.equal(await rowsOnly(database), rows)
    // A raw database error must not reach the screen.
    await sql(database, 'drop schema supabase_migrations cascade')
    const broken = await command('verify', 'production')
    assert.ok(!broken.ok && broken.text.includes('Details are hidden'), broken.text)
  } finally {
    unlinkSync(packages)
  }
}
/** Reads the value that prepare would save, by asking for a fresh backup. */
async function currentMd5(target) {
  const output = mkdtempSync(join(work, 'md5-'))
  await prepare(target, { output })
  return JSON.parse(readFileSync(join(output, 'release-015-017-staging.local'), 'utf8'))
    .snapshot_md5
}

try {
  // Like Supabase: the admin is not a superuser, and new objects start open.
  await sql(
    'postgres',
    'create role tin_admin login createrole bypassrls;grant authenticated,anon to tin_admin;',
  )
  await sql('template1', 'create database at014 owner tin_admin')
  await sql(
    'at014',
    `create schema auth;create schema extensions;create schema supabase_migrations authorization tin_admin;
     create table auth.users(id uuid primary key);
     create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
     create extension "uuid-ossp" with schema extensions;create extension moddatetime with schema extensions;
     grant usage on schema auth,public,extensions to authenticated,anon;
     grant usage on schema auth,extensions to tin_admin;grant all on schema public to tin_admin;
     grant select,insert,references on auth.users to tin_admin;
     alter default privileges for role tin_admin in schema public grant all on tables to authenticated,anon;
     alter default privileges for role tin_admin in schema public grant execute on functions to authenticated,anon;`,
  )
  await send(
    'at014',
    `create table supabase_migrations.schema_migrations(version text primary key,statements text[],name text,created_by text,idempotency_key text unique)`,
  )
  await install('at014', '001', '014')
  await fillLedger('at014')
  for (const [name, from] of [
    ['at015', 'at014'],
    ['at016', 'at015'],
  ]) {
    await sql('template1', `create database ${name} template ${from} owner tin_admin`)
    await install(name, name.slice(2), name.slice(2))
  }
  const only = process.argv[2]
  const queue = Object.entries(cases).filter(([name]) => !only || name.includes(only))
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [name, run] = next
      try {
        await run()
        done.push(name)
        console.log('ok  ', name)
      } catch (error) {
        failed = true
        console.error('FAILED', name, '\n', error)
      }
    }
  }
  await Promise.all([worker(), worker(), worker()])
  assert.ok(!printed.join('\n').includes(PRIVATE), 'Private text must never be printed')
  console.log('ok   no private text in any message or report')
} catch (error) {
  failed = true
  console.error('FAILED', error)
} finally {
  await db.stop()
  rmSync(work, { recursive: true, force: true })
}
console.log(`${done.length} of ${Object.keys(cases).length} cases passed`)
process.exit(failed ? 1 : 0)
