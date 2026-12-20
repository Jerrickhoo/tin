import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ReleaseError,
  codeDifferences,
  installedMigrations,
  readCommand,
  safeMessage,
  withoutTransaction,
} from './release-015-017.mjs'

const baseTables = [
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
const guarded = [
  'entries',
  'recurring_templates',
  'envelopes',
  'categories',
  'checkin_days',
  'streak_saves',
]
const added = {
  '015': { functions: ['validate_schedule_event_base', 'subscription_cycles_capabilities'] },
  '016': {
    functions: [
      'require_ledger_generation',
      'guard_ledger_generation',
      'ledger_generation',
      'ledger_generation_capabilities',
      'reset_account_before_generation',
      'apply_financial_operation_before_generation',
    ],
    tables: ['ledger_generations'],
    triggers: guarded.map((table) => ({ table, name: 'check_ledger_generation' })),
  },
  '017': {
    functions: ['guard_recurring_cursor', 'correction_capabilities'],
    triggers: [{ table: 'recurring_templates', name: 'guard_recurring_cursor' }],
  },
}
const baseline = '001 002 003 004 007 008 009 010 011 012 013 014'.split(' ')
/** A database with these migrations really installed, and these in its history. */
function shape(installed, history = installed) {
  const all = (key) => installed.flatMap((version) => added[version][key] ?? [])
  return {
    functions: ['reset_account_before_financial', ...all('functions')].map((name) => ({ name })),
    tables: [...baseTables, ...all('tables')],
    triggers: all('triggers'),
    constraints: [
      'entries.entries_money_type_check',
      'recurring_templates.recurring_templates_money_type_check',
    ],
    history: [...baseline, ...history].map((version) => ({ version })),
  }
}

test('release finds the installed migrations, with or without the hand-installed ones', () => {
  for (const installed of [[], ['015'], ['015', '016'], ['015', '016', '017']]) {
    assert.deepEqual(installedMigrations(shape(installed)), installed)
    assert.deepEqual(installedMigrations(shape(installed, ['005', '006', ...installed])), installed)
  }
})
test('release refuses gaps, guesses and half-installed migrations', () => {
  const refuses = (value, pattern) => assert.throws(() => installedMigrations(value), pattern)
  refuses(shape(['016']), /016 was installed out of order/)
  refuses(shape(['015', '017']), /017 was installed out of order/)
  refuses(shape(['015'], []), /installed but missing from the history/)
  refuses(shape([], ['015']), /its changes are missing/)
  refuses(shape([], ['018']), /does not know: 018/)
  const half = shape(['015', '016'])
  half.triggers.pop()
  refuses(half, /016 is only partly installed/)
  const early = shape([])
  early.history = early.history.filter((m) => m.version !== '014')
  refuses(early, /014 is missing/)
  const noMoneyType = shape([])
  noMoneyType.constraints.pop()
  refuses(noMoneyType, /005 and 006/)
  const extraTable = shape([])
  extraTable.tables.push('surprise')
  refuses(extraTable, /tables this script does not know/)
})
test('release names changed or missing server code and ignores extra functions', () => {
  const item = (name, source) => ({ name, args: '', returns: 'integer', source, definer: false })
  const trigger = { table: 'entries', name: 'guard', function: 'f', when: 31, enabled: 'O' }
  const expected = { functions: [item('a', '1'), item('b', '2')], triggers: [trigger] }
  assert.deepEqual(codeDifferences(expected, expected), [])
  assert.deepEqual(
    codeDifferences(
      {
        functions: [item('a', '9'), item('extra', '3')],
        triggers: [{ ...trigger, enabled: 'D' }],
      },
      expected,
    ),
    ['a()', 'b()', 'entries.guard'],
  )
})
test('release keeps every migration inside its own single transaction', () => {
  assert.equal(
    withoutTransaction('-- note\nbegin;\nselect 1;\ncommit;\n').trim(),
    '-- note\n\nselect 1;',
  )
  const body = 'create function f() returns void as $$\nbegin\n  null;\nend $$;\n'
  assert.equal(withoutTransaction(body), body)
  for (const source of [
    'begin;\nselect 1;',
    'select 1;\ncommit;\n',
    'begin;\ncommit;\nrollback;\n',
  ])
    assert.throws(() => withoutTransaction(source), ReleaseError)
})
test('release needs a typed target, and a backup code before it installs', () => {
  assert.deepEqual(readCommand(['prepare', 'staging']), {
    mode: 'prepare',
    target: 'staging',
    code: undefined,
  })
  assert.equal(readCommand(['apply', 'production', '--backup=0123abcd']).code, '0123abcd')
  for (const args of [
    [],
    ['prepare'],
    ['apply'],
    ['install', 'staging'],
    ['prepare', 'daily'],
    ['prepare', 'toString'],
    ['apply', 'production'],
    ['apply', 'production', '--backup='],
    ['apply', 'production', '--backup=0123abcd', '--force'],
    ['verify', 'production', '--yes'],
  ])
    assert.throws(() => readCommand(args), ReleaseError)
})
test('release never shows raw database output', () => {
  assert.equal(safeMessage(new ReleaseError('Safe words.')), 'Safe words.')
  const raw = Object.assign(new Error('row (salary, 50000)'), { diagnostic: 'salary 50000' })
  assert.doesNotMatch(safeMessage(raw), /salary|50000/)
  assert.doesNotMatch(safeMessage(new Error('TIN_DATA_CHANGED salary')), /salary|TIN_/)
})
