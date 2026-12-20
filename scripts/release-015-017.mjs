// Installs migrations 015, 016 and 017 with a backup, a rehearsal and an all-or-nothing install.
//
//   node scripts/release-015-017.mjs prepare <staging|production>
//   node scripts/release-015-017.mjs apply   <staging|production> --backup=<code from prepare>
//   node scripts/release-015-017.mjs verify  <staging|production>
//
// prepare and verify only read. Backups are private and stay in ignored .local files.
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { checkReleaseSchema } from './check-release-schema.mjs'
import { cliJson, findCli, protectedProjectRefs, rows, withStaging } from './p2-staging.mjs'

const MIGRATIONS = fileURLToPath(new URL('../supabase/migrations', import.meta.url))
const OUTPUT = fileURLToPath(new URL('../output/review', import.meta.url))

export const RELEASE = ['015', '016', '017']
const BASELINE = [
  '001',
  '002',
  '003',
  '004',
  '007',
  '008',
  '009',
  '010',
  '011',
  '012',
  '013',
  '014',
]
// Installed by hand on production, so they may be missing from its history.
const BY_HAND = ['005', '006']

const TABLES = [
  'profiles',
  'envelopes',
  'categories',
  'ledger_groups',
  'entries',
  'recurring_templates',
  'streak_saves',
  'checkin_days',
  'obligations',
  'ledger_operations',
  'ledger_audit',
]
const GENERATIONS = 'ledger_generations'
const GUARDED = [
  'entries',
  'recurring_templates',
  'envelopes',
  'categories',
  'checkin_days',
  'streak_saves',
]

// What each migration leaves behind. Used to see what is really installed.
const MARKERS = {
  '015': {
    functions: ['validate_schedule_event_base', 'subscription_cycles_capabilities'],
    tables: [],
    triggers: [],
  },
  '016': {
    functions: [
      'require_ledger_generation',
      'guard_ledger_generation',
      'ledger_generation',
      'ledger_generation_capabilities',
      'reset_account_before_generation',
      'apply_financial_operation_before_generation',
    ],
    tables: [GENERATIONS],
    triggers: GUARDED.map((table) => `${table}.check_ledger_generation`),
  },
  '017': {
    functions: ['guard_recurring_cursor', 'correction_capabilities'],
    tables: [],
    triggers: ['recurring_templates.guard_recurring_cursor'],
  },
}
const CAPABILITIES = [
  'financial_capabilities',
  'budget_capabilities',
  'goals_capabilities',
  'schedules_capabilities',
  'subscription_cycles_capabilities',
  'ledger_generation_capabilities',
  'correction_capabilities',
]
const SIGNED_IN_ONLY = [
  ...CAPABILITIES,
  'ledger_generation',
  'reset_account',
  'apply_financial_operation',
]

/** A refusal that is safe to print. Any other error may hold private data. */
export class ReleaseError extends Error {}
function check(condition, message) {
  if (!condition) throw new ReleaseError(message)
}
const hash = (text, kind = 'sha256') => createHash(kind).update(text).digest('hex')
const quoted = (names) => names.map((name) => `'${name}'`).join(',')
const tablesAt = (installed) => (installed.includes('016') ? [...TABLES, GENERATIONS] : TABLES)

// ---------- reading the database ----------

const ORDER = {
  streak_saves: 'user_id,day_key',
  checkin_days: 'user_id,day_key',
  ledger_groups: 'id,user_id',
  obligations: 'id,user_id',
  [GENERATIONS]: 'user_id',
}
const tableRows = (table) =>
  `(select coalesce(jsonb_agg(to_jsonb(t) order by ${ORDER[table] ?? 'id'}),'[]'::jsonb) from public.${table} t)`
const dataOf = (tables) =>
  `jsonb_build_object(${tables.map((table) => `'${table}',${tableRows(table)}`).join(',')})`

const FUNCTIONS = `(select coalesce(jsonb_agg(jsonb_build_object(
    'name',p.proname,'args',pg_get_function_identity_arguments(p.oid),'returns',pg_get_function_result(p.oid),
    'source',replace(p.prosrc,chr(13),''),'definer',p.prosecdef,'config',p.proconfig,'acl',p.proacl::text)
    order by p.proname,pg_get_function_identity_arguments(p.oid)),'[]'::jsonb)
  from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f')`
const TRIGGERS = `(select coalesce(jsonb_agg(jsonb_build_object(
    'table',c.relname,'name',t.tgname,'function',p.proname,'when',t.tgtype,'enabled',t.tgenabled)
    order by c.relname,t.tgname),'[]'::jsonb)
  from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid
  where c.relnamespace='public'::regnamespace and not t.tgisinternal)`
const HISTORY = `(select coalesce(jsonb_agg(jsonb_build_object('version',version,'name',name,'statements',statements)
    order by version),'[]'::jsonb) from supabase_migrations.schema_migrations)`
const TABLE_NAMES = `(select jsonb_agg(relname order by relname) from pg_class
  where relnamespace='public'::regnamespace and relkind in ('r','p'))`
const CONSTRAINT_NAMES = `(select coalesce(jsonb_agg(c.relname||'.'||k.conname order by c.relname,k.conname),'[]'::jsonb)
  from pg_constraint k join pg_class c on c.oid=k.conrelid where k.connamespace='public'::regnamespace)`

// Everything about the existing tables that this release must leave alone.
const structureOf = (tables) => `jsonb_build_object(
  'columns',(select jsonb_agg(to_jsonb(c) order by table_name,ordinal_position)
    from information_schema.columns c where table_schema='public' and table_name in (${quoted(tables)})),
  'access',(select jsonb_agg(jsonb_build_object('name',relname,'rls',relrowsecurity,'acl',relacl::text) order by relname)
    from pg_class where relnamespace='public'::regnamespace and relname in (${quoted(tables)})),
  'policies',(select coalesce(jsonb_agg(to_jsonb(p) order by tablename,policyname),'[]'::jsonb)
    from pg_policies p where schemaname='public' and tablename in (${quoted(tables)})),
  'constraints',(select jsonb_agg(jsonb_build_object('table',c.relname,'name',k.conname,'rule',pg_get_constraintdef(k.oid))
    order by c.relname,k.conname) from pg_constraint k join pg_class c on c.oid=k.conrelid
    where c.relnamespace='public'::regnamespace and c.relname in (${quoted(tables)})))`
const SHAPE = `jsonb_build_object('functions',${FUNCTIONS},'triggers',${TRIGGERS},'history',${HISTORY},
  'tables',${TABLE_NAMES},'constraints',${CONSTRAINT_NAMES})`
const snapshotOf = (tables) =>
  `jsonb_build_object('data',${dataOf(tables)},'structure',${structureOf(tables)},'shape',${SHAPE})`

// Fixed settings, so the same data always reads the same way.
const SETTINGS = `set local time zone 'UTC';set local search_path=pg_catalog;set local lock_timeout='10s';set local statement_timeout='30s';`
const reading = (select) => `begin read only;${SETTINGS}${select};commit;`

async function readShape(query) {
  return JSON.parse((await query(reading(`select (${SHAPE})::text shape`)))[0].shape)
}

// ---------- deciding what is installed ----------

/** Returns the installed part of 015–017. Refuses anything that does not add up. */
export function installedMigrations(shape) {
  const functions = new Set(shape.functions.map((f) => f.name))
  const tables = new Set(shape.tables)
  const triggers = new Set(shape.triggers.map((t) => `${t.table}.${t.name}`))
  const history = new Set(shape.history.map((m) => m.version))

  for (const version of BASELINE)
    check(history.has(version), `Migration ${version} is missing from the history.`)
  const known = new Set([...BASELINE, ...BY_HAND, ...RELEASE])
  const unknown = [...history].filter((version) => !known.has(version))
  check(!unknown.length, `The history has migrations this script does not know: ${unknown}.`)
  check(
    ['entries', 'recurring_templates'].every((table) =>
      shape.constraints.includes(`${table}.${table}_money_type_check`),
    ) && functions.has('reset_account_before_financial'),
    'The changes from migrations 005 and 006 are not all present.',
  )

  const installed = []
  for (const version of RELEASE) {
    const marker = MARKERS[version]
    const found = [
      ...marker.functions.map((name) => functions.has(name)),
      ...marker.tables.map((name) => tables.has(name)),
      ...marker.triggers.map((name) => triggers.has(name)),
    ]
    const present = found.every(Boolean)
    check(present || !found.some(Boolean), `Migration ${version} is only partly installed.`)
    check(
      present === history.has(version),
      present
        ? `Migration ${version} is installed but missing from the history.`
        : `The history lists migration ${version}, but its changes are missing.`,
    )
    if (present) {
      check(
        installed.length === RELEASE.indexOf(version),
        `Migration ${version} was installed out of order.`,
      )
      installed.push(version)
    }
  }
  const expected = [...tablesAt(installed)].sort()
  check(
    JSON.stringify([...tables].sort()) === JSON.stringify(expected),
    'The database has tables this script does not know, so a backup would be incomplete.',
  )
  return installed
}

const functionKey = (f) => `${f.name}(${f.args})`
const functionBody = (f) => hash(JSON.stringify([f.source, f.returns, f.definer, f.config]))
const triggerKey = (t) => `${t.table}.${t.name}`
const triggerBody = (t) => [t.function, t.when, t.enabled].join()

/** Names of functions and triggers that differ from the code in this project. */
export function codeDifferences(actual, expected) {
  const changed = (kind, key, body) => {
    const found = new Map(actual[kind].map((item) => [key(item), body(item)]))
    return expected[kind]
      .filter((item) => found.get(key(item)) !== body(item))
      .map((item) => key(item))
  }
  return [
    ...changed('functions', functionKey, functionBody),
    ...changed('triggers', triggerKey, triggerBody),
  ]
}

// ---------- migration files ----------

/** Removes a file's own begin and commit, because the release adds one around everything. */
export function withoutTransaction(source) {
  const opens = /^begin;[ \t]*$/m.test(source)
  const closes = /^commit;\s*$/m.test(source)
  check(opens === closes, 'A migration opens or closes a transaction on its own.')
  const body = opens ? source.replace(/^begin;[ \t]*$/m, '').replace(/^commit;\s*$/m, '') : source
  check(
    !/^\s*(begin|commit|rollback|start transaction)\s*;/im.test(body),
    'A migration controls its own transaction in an unexpected way.',
  )
  return body
}

async function readMigrations(folder) {
  const files = (await readdir(folder)).filter((name) => /^\d{3}_.+\.sql$/.test(name)).sort()
  return Promise.all(
    files.map(async (file) => {
      // Windows line endings are not a real difference.
      const source = (await readFile(join(folder, file), 'utf8')).replaceAll('\r', '')
      return {
        file,
        version: file.slice(0, 3),
        name: file.slice(4, -4),
        source,
        sha256: hash(source),
      }
    }),
  )
}

// ---------- the install ----------

// Raised inside the install. Each one undoes everything.
const REFUSALS = {
  TIN_BACKUP_OUTDATED: 'The data changed after the backup. Run prepare again.',
  TIN_DATA_CHANGED: 'A migration changed existing data.',
  TIN_STRUCTURE_CHANGED: 'A migration changed an existing table.',
  TIN_LEDGER_INVALID: 'An account failed its money checks after the migrations.',
  TIN_ACCESS_WRONG: 'Permissions were wrong after the migrations.',
  TIN_GENERATIONS_NOT_EMPTY: 'The new reset table was not empty.',
}
const stopIf = (condition, code) =>
  `do $tin$ begin if ${condition} then raise exception '${code}'; end if; end $tin$;`

const oids = `select p.oid,p.proname from pg_proc p where p.pronamespace='public'::regnamespace`
/** True when guests are locked out, owners have what they need and helpers are private. */
const ACCESS_OK = `(
  (select count(*)=${SIGNED_IN_ONLY.length} and bool_and(has_function_privilege('authenticated',oid,'execute')
      and not has_function_privilege('anon',oid,'execute')) from (${oids}) f where proname in (${quoted(SIGNED_IN_ONLY)}))
  and (select bool_and(not has_function_privilege('authenticated',oid,'execute')
      and not has_function_privilege('anon',oid,'execute')) from (${oids}) f
      where proname like '%\\_before\\_%' or proname in ('validate_schedule_event_base','require_ledger_generation',
        'guard_ledger_generation','guard_recurring_cursor','validate_budget_history','validate_goal_history',
        'validate_schedule_history','schedule_events'))
  and not exists(select 1 from unnest(array['anon','authenticated']) who,
      unnest(array['select','insert','update','delete','truncate']) act
      where has_table_privilege(who,'public.${GENERATIONS}',act))
  and (select bool_and(relrowsecurity) from pg_class where relnamespace='public'::regnamespace and relkind='r'))`

const checkAccounts = (tables) => `do $tin$ declare uid uuid; begin
  for uid in select id from public.profiles ${tables
    .filter((table) => table !== 'profiles')
    .map((table) => `union select user_id from public.${table}`)
    .join(' ')} loop
    perform public.validate_financial_ledger(uid);
    perform public.validate_budget_history(uid);
    perform public.validate_goal_history(uid);
    perform public.validate_schedule_history(uid);
  end loop;
exception when others then raise exception 'TIN_LEDGER_INVALID';
end $tin$;`

/** One transaction. It either installs every missing migration or changes nothing. */
export function installSql({ installed, snapshotMd5, migrations }) {
  const tables = tablesAt(installed)
  for (const m of migrations)
    check(!m.source.includes('$tin_source$'), 'A migration uses a reserved marker.')
  return `begin;${SETTINGS}
lock table ${tables.map((t) => `public.${t}`).join(',')},supabase_migrations.schema_migrations in access exclusive mode;
create temp table tin_release_before on commit drop as select ${snapshotOf(tables)} value;
${stopIf(`(select md5(value::text) from pg_temp.tin_release_before)<>'${snapshotMd5}'`, 'TIN_BACKUP_OUTDATED')}
${migrations.map((m) => withoutTransaction(m.source)).join('\n')}
${SETTINGS}
${stopIf(`${dataOf(tables)} is distinct from (select value->'data' from pg_temp.tin_release_before)`, 'TIN_DATA_CHANGED')}
${stopIf(`${structureOf(tables)} is distinct from (select value->'structure' from pg_temp.tin_release_before)`, 'TIN_STRUCTURE_CHANGED')}
${installed.includes('016') ? '' : stopIf(`exists(select 1 from public.${GENERATIONS})`, 'TIN_GENERATIONS_NOT_EMPTY')}
${checkAccounts(tables)}
${stopIf(`(${ACCESS_OK}) is not true`, 'TIN_ACCESS_WRONG')}
insert into supabase_migrations.schema_migrations(version,name,statements) values
${migrations.map((m) => `('${m.version}','${m.name}',array[$tin_source$${m.source}$tin_source$])`).join(',\n')};
notify pgrst,'reload schema';
select ${CAPABILITIES.map((name) => `public.${name}()`).join('+')} capabilities,
  (select count(*)::int from supabase_migrations.schema_migrations where version in (${quoted(RELEASE)})) registered;
commit;`
}

// ---------- the local rehearsal ----------

const LOCAL_SERVER = `create role anon;create role authenticated;
create schema auth;create schema extensions;create schema supabase_migrations;create schema release_check;
create table auth.users(id uuid primary key);
create table supabase_migrations.schema_migrations(version text primary key,statements text[],name text);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
grant usage on schema auth,public to authenticated,anon;grant execute on function auth.uid() to authenticated,anon;
alter default privileges in schema public grant all on tables to authenticated,anon;
alter default privileges in schema public grant execute on functions to authenticated,anon;
create function extensions.moddatetime() returns trigger language plpgsql as $$ begin new.updated_at=clock_timestamp();return new;end $$;
set time zone 'UTC';`

/** Restores the backup into a throwaway database on this computer and installs there first. */
async function rehearse({ snapshotText, installed, migrations, say }) {
  const { PGlite } = await import('@electric-sql/pglite')
  const { uuid_ossp } = await import('@electric-sql/pglite/contrib/uuid_ossp')
  const db = new PGlite({ extensions: { uuid_ossp } })
  const query = async (sql) => (await db.exec(sql)).findLast((r) => r.fields.length)?.rows ?? []
  const tables = tablesAt(installed)
  const snapshot = JSON.parse(snapshotText)
  const missing = migrations.filter(
    (m) => RELEASE.includes(m.version) && !installed.includes(m.version),
  )
  const sameData = async (message) => {
    await db.exec(`set time zone 'UTC'`)
    for (const table of tables)
      check(
        (
          await db.query(
            `select ${tableRows(table)} is not distinct from value->'data'->'${table}' same from release_check.backup`,
          )
        ).rows[0].same,
        `${message}: ${table}.`,
      )
  }
  try {
    say('restoring the backup on this computer')
    await db.exec(LOCAL_SERVER)
    for (const m of migrations.filter((m) => !missing.includes(m)))
      await db.exec(
        m.source.replace('create extension if not exists moddatetime with schema extensions;', ''),
      )
    await db.exec('create table release_check.backup(value jsonb)')
    await db.query('insert into release_check.backup values($1::jsonb)', [snapshotText])
    await db.exec(
      `insert into auth.users select distinct id from (${tables
        .map(
          (t) =>
            `select (r->>'${t === 'profiles' ? 'id' : 'user_id'}')::uuid id from release_check.backup,jsonb_array_elements(value->'data'->'${t}') r`,
        )
        .join(' union ')}) owners where id is not null`,
    )
    // Triggers are off only here, so old dates are restored exactly.
    await db.exec(`begin;set constraints all deferred;
      ${tables.map((t) => `alter table public.${t} disable trigger user;`).join('')}
      ${tables
        .map(
          (t) =>
            `insert into public.${t} select r.* from release_check.backup,jsonb_populate_recordset(null::public.${t},value->'data'->'${t}') r;`,
        )
        .join('')}
      set constraints all immediate;
      ${tables.map((t) => `alter table public.${t} enable trigger user;`).join('')}
      insert into supabase_migrations.schema_migrations(version,name,statements)
        select r->>'version',r->>'name',array(select jsonb_array_elements_text(nullif(r->'statements','null'::jsonb)))
        from release_check.backup,jsonb_array_elements(value->'shape'->'history') r;
      commit;`)
    await sameData('The restored backup differs')

    const differences = codeDifferences(snapshot.shape, await readShape(query))
    check(
      !differences.length,
      `The database code differs from this project. Look at these first: ${differences.join(', ')}.`,
    )

    if (missing.length) {
      say('rehearsing the install on this computer')
      const local = (
        await query(reading(`select md5((${snapshotOf(tables)})::text) snapshot_md5`))
      )[0]
      const result = (
        await query(installSql({ installed, snapshotMd5: local.snapshot_md5, migrations: missing }))
      )[0]
      check(result.capabilities === 7 && result.registered === 3, 'The rehearsal was incomplete.')
      await sameData('The rehearsal changed existing data')
    } else await db.exec(checkAccounts(tables))
    const after = await readShape(query)
    return { functions: after.functions, triggers: after.triggers }
  } finally {
    await db.close()
  }
}

// ---------- the three commands ----------

const files = (target, output) => ({
  context: join(output, `release-015-017-${target.name}.local`),
  report: (mode) => join(output, `release-015-017-${target.name}-${mode}.json`),
})
async function saveReport(target, output, mode, report) {
  const full = {
    checked_at: new Date().toISOString(),
    target: target.name,
    passed: true,
    ...report,
  }
  await writeFile(files(target, output).report(mode), JSON.stringify(full, null, 2) + '\n')
  return full
}

export async function prepare(
  target,
  { folder = MIGRATIONS, output = OUTPUT, say = () => {} } = {},
) {
  await mkdir(output, { recursive: true })
  say('checking what is installed')
  const installed = installedMigrations(await readShape(target.query))
  const tables = tablesAt(installed)

  say('taking a read-only backup')
  const backup = (
    await target.query(
      reading(
        `select s::text snapshot_text,md5(s::text) snapshot_md5,md5((s->'data')::text) data_md5 from (select ${snapshotOf(tables)} s) x`,
      ),
    )
  )[0]
  check(hash(backup.snapshot_text, 'md5') === backup.snapshot_md5, 'The backup arrived damaged.')
  const snapshot = JSON.parse(backup.snapshot_text)
  check(
    installedMigrations(snapshot.shape).length === installed.length,
    'The database changed during the backup. Run prepare again.',
  )
  const backupPath = join(
    output,
    `tin-${target.name}-before-015-017-${Date.now()}-${backup.snapshot_md5.slice(0, 8)}.local`,
  )
  await writeFile(
    backupPath,
    JSON.stringify({ ...backup, project_ref: target.ref, created_at: new Date().toISOString() }),
    { flag: 'wx' },
  )
  // Use the saved file from here on, so the file itself is what gets tested.
  const saved = JSON.parse(await readFile(backupPath, 'utf8'))
  check(hash(saved.snapshot_text, 'md5') === backup.snapshot_md5, 'The backup was not saved whole.')

  const migrations = await readMigrations(folder)
  check(
    migrations.map((m) => m.version).join() === [...BASELINE, ...BY_HAND, ...RELEASE].sort().join(),
    'This project does not have exactly migrations 001 to 017.',
  )
  const expected = await rehearse({
    snapshotText: saved.snapshot_text,
    installed,
    migrations,
    say,
  })
  const missing = migrations.filter(
    (m) => RELEASE.includes(m.version) && !installed.includes(m.version),
  )
  const code = backup.snapshot_md5.slice(0, 8)
  await writeFile(
    files(target, output).context,
    JSON.stringify({
      ref: target.ref,
      backupPath,
      code,
      installed,
      snapshot_md5: backup.snapshot_md5,
      data_md5: backup.data_md5,
      migrations: migrations.map(({ file, sha256 }) => ({ file, sha256 })),
      expected,
    }),
  )
  return saveReport(target, output, 'prepare', {
    read_only: true,
    already_installed: installed,
    to_install: missing.map((m) => m.version),
    backup_restored_exactly: true,
    existing_data_unchanged_in_rehearsal: true,
    accounts_passed_money_checks: true,
    table_counts: Object.fromEntries(tables.map((t) => [t, snapshot.data[t].length])),
    backup_code: code,
  })
}

async function loadPrepared(target, { folder, output }) {
  let context
  try {
    context = JSON.parse(await readFile(files(target, output).context, 'utf8'))
  } catch {
    throw new ReleaseError(`Run prepare ${target.name} first.`)
  }
  check(context.ref === target.ref, 'That backup belongs to a different project.')
  const backup = JSON.parse(await readFile(context.backupPath, 'utf8'))
  check(
    backup.project_ref === target.ref &&
      hash(backup.snapshot_text, 'md5') === context.snapshot_md5 &&
      context.snapshot_md5.slice(0, 8) === context.code,
    'The backup file is damaged or was changed. Run prepare again.',
  )
  const migrations = await readMigrations(folder)
  check(
    JSON.stringify(migrations.map(({ file, sha256 }) => ({ file, sha256 }))) ===
      JSON.stringify(context.migrations),
    'The migration files changed after the rehearsal. Run prepare again.',
  )
  return { context, migrations, snapshot: JSON.parse(backup.snapshot_text) }
}

/** Says what really happened after an error, without showing database output. */
async function afterFailedInstall(target, installed, error) {
  const raw = `${error.message} ${error.diagnostic ?? ''}`
  const known = Object.keys(REFUSALS).find((code) => raw.includes(code))
  const reason = known
    ? REFUSALS[known]
    : /lock timeout|55P03/.test(raw)
      ? 'The database was busy.'
      : 'The install stopped with an error.'
  let now
  try {
    now = installedMigrations(await readShape(target.query))
  } catch {
    return new ReleaseError(
      `${reason} The result is unknown. Do not run apply again. Wait a minute, then run verify.`,
    )
  }
  if (now.length === installed.length)
    return new ReleaseError(`${reason} Everything was undone; nothing was installed.`)
  return new ReleaseError(
    'The install finished, but its reply was lost. Do not run apply again. Run verify.',
  )
}

export async function apply(
  target,
  { code, folder = MIGRATIONS, output = OUTPUT, say = () => {} } = {},
) {
  const { context, migrations } = await loadPrepared(target, { folder, output })
  check(code === context.code, 'Add --backup= with the code that prepare printed.')
  const installed = installedMigrations(await readShape(target.query))
  check(installed.length < RELEASE.length, 'Migrations 015 to 017 are already installed.')
  check(installed.join() === context.installed.join(), REFUSALS.TIN_BACKUP_OUTDATED)
  const missing = migrations.filter(
    (m) => RELEASE.includes(m.version) && !installed.includes(m.version),
  )
  say(`installing ${missing.map((m) => m.version).join(', ')}`)
  let result
  try {
    result = (
      await target.query(
        installSql({ installed, snapshotMd5: context.snapshot_md5, migrations: missing }),
      )
    )[0]
  } catch (error) {
    throw await afterFailedInstall(target, installed, error)
  }
  check(
    result?.capabilities === 7 && result?.registered === 3,
    'The install gave an unexpected reply. Do not run apply again. Run verify.',
  )
  return saveReport(target, output, 'apply', {
    installed: missing.map((m) => m.version),
    all_or_nothing: true,
    existing_data_unchanged: true,
    accounts_passed_money_checks: true,
    backup_code: context.code,
  })
}

export async function verify(
  target,
  { folder = MIGRATIONS, output = OUTPUT, say = () => {} } = {},
) {
  const { context, snapshot } = await loadPrepared(target, { folder, output })
  say('checking the installed code')
  const shape = await readShape(target.query)
  const installed = installedMigrations(shape)
  check(
    installed.length === RELEASE.length,
    `Not everything is installed. Present: ${installed.join(', ') || 'none of 015 to 017'}.`,
  )
  const differences = codeDifferences(shape, context.expected)
  check(
    !differences.length,
    `Installed code differs from the rehearsal: ${differences.join(', ')}.`,
  )

  say('comparing the data with the backup')
  const tables = tablesAt(context.installed)
  const state = (
    await target.query(
      reading(`select md5((${dataOf(tables)})::text) data_md5,(${ACCESS_OK}) is true access_ok`),
    )
  )[0]
  check(state.access_ok === true, 'Permissions are wrong.')
  check(
    state.data_md5 === context.data_md5,
    'The data no longer matches the backup. This is expected only if Tin was used after the install. Keep the backup.',
  )

  say('checking that each account sees only its own rows')
  const ownerOf = (table) => (table === 'profiles' ? 'id' : 'user_id')
  const owners = new Set(
    tables.flatMap((table) => snapshot.data[table].map((row) => row[ownerOf(table)])),
  )
  const generations = new Map(
    (snapshot.data[GENERATIONS] ?? []).map((row) => [row.user_id, row.generation]),
  )
  for (const owner of owners) {
    check(/^[a-f0-9-]{36}$/.test(owner), 'An account has an unexpected id.')
    const visible = (
      await target.query(
        `begin read only;${SETTINGS}set local role authenticated;set local request.jwt.claim.sub='${owner}';
        select ${CAPABILITIES.map((name) => `public.${name}()`).join('+')} capabilities,
          (public.ledger_generation()->>'generation')::int generation,
          jsonb_build_object(${TABLES.map(
            (t) =>
              `'${t}',(select jsonb_build_array(count(*) filter (where ${ownerOf(t)}='${owner}'),count(*)) from public.${t})`,
          ).join(',')}) seen;rollback;`,
      )
    )[0]
    check(
      visible.capabilities === 7 && visible.generation === (generations.get(owner) ?? 0),
      'An account cannot use the new features.',
    )
    for (const table of TABLES) {
      const own = snapshot.data[table].filter((row) => row[ownerOf(table)] === owner).length
      const [mine, all] = visible.seen[table]
      check(mine === own && all === own, `An account sees the wrong rows in ${table}.`)
    }
  }
  if (target.checkPublicSchema) {
    say('checking what the website can reach')
    await target.checkPublicSchema()
  }
  return saveReport(target, output, 'verify', {
    read_only: true,
    installed,
    installed_code_matches_rehearsal: true,
    data_matches_backup: true,
    permissions_passed: true,
    accounts_checked: owners.size,
    website_check: target.checkPublicSchema ? 'passed' : 'not run on staging',
  })
}

// ---------- targets ----------

/** Production is the one project named in this app's own settings. */
async function withProduction(callback) {
  const refs = [...(await protectedProjectRefs())]
  check(refs.length === 1 && /^[a-z0-9]{20}$/.test(refs[0]), 'Cannot identify the real project.')
  const [ref] = refs
  const cli = await findCli()
  const project = rows(await cliJson(cli, ['projects', 'list'])).find(
    (p) => (p.id ?? p.ref) === ref,
  )
  check(project?.name === 'tin', 'The real project has an unexpected name.')
  const workdir = await mkdtemp(join(tmpdir(), 'tin-release-'))
  try {
    await mkdir(join(workdir, 'supabase/.temp'), { recursive: true })
    await writeFile(join(workdir, 'supabase/config.toml'), 'project_id = "tin-release"\n')
    await cliJson(cli, ['link', '--project-ref', ref, '--workdir', workdir, '--yes'], {
      projectRef: ref,
    })
    const query = async (sql) => {
      const file = join(workdir, 'query.sql')
      await writeFile(file, sql)
      return rows(
        await cliJson(cli, ['db', 'query', '--linked', '--workdir', workdir, '--file', file], {
          projectRef: ref,
        }),
      )
    }
    return await callback({
      name: 'production',
      ref,
      query,
      checkPublicSchema: async () => {
        const env = parseEnv(await readFile(new URL('../.env', import.meta.url), 'utf8'))
        await checkReleaseSchema(env).catch(() => {
          throw new ReleaseError(
            'The website cannot reach the new features yet. Wait a minute, then run verify again.',
          )
        })
      },
    })
  } finally {
    await rm(workdir, { recursive: true, force: true })
  }
}
const TARGETS = {
  production: withProduction,
  staging: (callback) => withStaging(({ ref, query }) => callback({ name: 'staging', ref, query })),
}

/** The target must always be typed out. There is no default. */
export function readCommand(args) {
  const usage =
    'Use: node scripts/release-015-017.mjs <prepare|apply|verify> <staging|production> [--backup=code]'
  const [mode, target, ...rest] = args
  check(['prepare', 'apply', 'verify'].includes(mode), usage)
  check(Object.hasOwn(TARGETS, target ?? ''), usage)
  const code = /^--backup=([a-f0-9]{8})$/.exec(rest[0] ?? '')?.[1]
  check(rest.length === (code ? 1 : 0) && (mode === 'apply' || !code), usage)
  check(mode !== 'apply' || code, 'Add --backup= with the code that prepare printed.')
  return { mode, target, code }
}

/** Only refusals written in this file are shown. Anything else may hold private data. */
export function safeMessage(error) {
  if (error instanceof ReleaseError) return error.message
  const raw = `${error?.message} ${error?.diagnostic ?? ''}`
  const known = Object.keys(REFUSALS).find((code) => raw.includes(code))
  return known
    ? REFUSALS[known]
    : 'An unexpected error stopped this step. Details are hidden because they may be private.'
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let step = 'reading the command'
  let connected = false
  const say = (text) => {
    step = text
    console.log(`… ${text}`)
  }
  try {
    const { mode, target, code } = readCommand(process.argv.slice(2))
    say(`connecting to ${target}`)
    const report = await TARGETS[target]((t) => {
      connected = true
      return { prepare, apply, verify }[mode](t, { code, say })
    })
    console.log(JSON.stringify(report, null, 2))
    if (mode === 'prepare' && report.to_install.length)
      console.log(
        `Nothing was installed. To install: node scripts/release-015-017.mjs apply ${target} --backup=${report.backup_code}`,
      )
    if (mode === 'apply')
      console.log(`Installed. Now run: node scripts/release-015-017.mjs verify ${target}`)
  } catch (error) {
    // Connection errors use fixed wording, such as asking for a login.
    console.error(`Stopped while ${step}. ${connected ? safeMessage(error) : error.message}`)
    process.exitCode = 1
  }
}
