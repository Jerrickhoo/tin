// The repair plan's peso examples, run through the real writers.
//
// By default this uses only the local database. When the local lab sets
// VITE_TIN_LAB_USERS, every command is also sent to a disposable server and a
// second empty device must end up with the same ledger.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  localDb,
  openForUser,
  rejectFinancialOperation,
  setFinancialCapability,
  wipeLocalDb,
} from './dexie'
import {
  addExpense,
  addIncome,
  addOpeningBalances,
  openingTotals,
  unvoidGroup,
  voidGroup,
} from './entries'
import {
  addAccountTransfer,
  addObligation,
  addRecovery,
  changeFinancialStatus,
  commitFinancial,
} from './financial'
import { discardDraft, draftPath, prepareDraft, recordDraft } from './draft'
import { assignmentFor, saveBudgetEvent } from './budget'
import { goalEventBase, purchaseFromGoal, saveGoalEvents } from './goals'
import { commitDrafts, prepareDrafts } from './import'
import { drainOutbox } from './outbox'
import { applyRestore, planRestoreFromBundle } from './restore'
import {
  prepareReservation,
  prepareResolution,
  prepareSchedulePayment,
  saveScheduleEvents,
  scheduleBase,
} from './schedules'
import { supabase } from './supabase'
import { getSyncSnapshot, syncNow } from './sync'
import { assignedMonths, budgetHeads, envelopeAvailability } from '../lib/budget'
import { dateOnlyInstant, manilaDayKey, nextMonthKey, shiftDayKey } from '../lib/dates'
import { entriesToJson } from '../lib/export'
import { canonicalJson, outstandingCentavos, projectFinancial } from '../lib/financial'
import { projectGoals } from '../lib/goals'
import { rowsToStatementRows, type ColumnMapping } from '../lib/import-parse'
import { summarizeMoneyTypeTotals } from '../lib/money-type'
import { defaultReminderPreferences, reminderCandidates } from '../lib/reminders'
import { isBlocked, parseBundle } from '../lib/restore'
import { currentFunds } from '../lib/review'
import { scheduleFunds } from '../lib/schedule-operations'
import { projectSchedules, type ScheduleDefinition } from '../lib/schedules'

interface LabUser {
  id: string
  email: string
  password: string
}
const labUsers = JSON.parse(
  (import.meta.env.VITE_TIN_LAB_USERS as string | undefined) ?? '[]',
) as LabUser[]
const onServer = labUsers.length > 0
const uuid = () => crypto.randomUUID()
const now = () => new Date().toISOString()
const today = () => manilaDayKey(new Date())

let turn = 0
let owner = ''
let envelopes: {
  id: string
  name: string
  share_bp: number
  sort_order: number
  color: null
  archived_at: null
}[]
let N: string, W: string, S: string
let food: { id: string; envelope_id: string; name: string; emoji: null; archived_at: null }
let bills: typeof food

async function newAccount() {
  const user = labUsers[turn++]
  if (onServer && !user) throw new Error('The lab needs more synthetic accounts')
  owner = user?.id ?? `acceptance-${turn}`
  if (user) {
    const { error } = await supabase.auth.signInWithPassword(user)
    if (error) throw error
  }
  await openForUser(owner)
  envelopes = ['Needs', 'Wants', 'Savings'].map((name, i) => ({
    id: uuid(),
    name,
    share_bp: [7000, 1000, 2000][i],
    sort_order: i,
    color: null,
    archived_at: null,
  }))
  ;[N, W, S] = envelopes.map((e) => e.id)
  food = { id: uuid(), envelope_id: N, name: 'Food', emoji: null, archived_at: null }
  bills = { id: uuid(), envelope_id: W, name: 'Bills', emoji: null, archived_at: null }
  if (onServer) {
    for (const [table, rows] of [
      ['envelopes', envelopes],
      ['categories', [food, bills]],
    ] as const) {
      const { error } = await supabase.from(table).insert(rows as never)
      if (error) throw error
    }
    await syncNow()
  } else {
    const db = await localDb()
    await db.envelopes.bulkAdd(envelopes)
    await db.categories.bulkAdd([food, bills])
    await setFinancialCapability(true)
    for (const name of ['budget', 'goals', 'schedules', 'subscription_cycles'])
      await db.meta.put({ key: `${name}_version`, value: '1' })
  }
}

async function ledger() {
  const db = await localDb()
  return {
    rows: await db.entries.toArray(),
    audit: await db.audit.toArray(),
    obligations: await db.obligations.toArray(),
    envelopes,
    categories: [food, bills],
  }
}
const totals = async () => projectFinancial((await ledger()).rows)
const accounts = async () => summarizeMoneyTypeTotals((await ledger()).rows)
const envelope = async (id: string) => {
  const { rows, audit } = await ledger()
  return envelopeAvailability(rows, audit, id, new Date())
}

/** Send everything, then rebuild from nothing and compare. Local mode skips it. */
async function agree() {
  if (!onServer) return
  await syncNow()
  expect(getSyncSnapshot().lastError).toBeNull()
  const db = await localDb()
  expect(await db.outbox.count()).toBe(0)
  expect(await db.financialJournal.where('status').equals('conflict').toArray()).toEqual([])
  const shape = async () => {
    const { rows, audit, obligations } = await ledger()
    const sorted = <T extends { id: string }>(list: T[]) =>
      [...list].sort((a, b) => a.id.localeCompare(b.id))
    return {
      rows: sorted(rows).map((r) => canonicalJson(r)),
      obligations: sorted(obligations).map((o) => canonicalJson(o)),
      audit: sorted(audit).map((a) => a.id),
      funds: currentFunds(await ledger(), new Date()),
      goals: projectGoals(rows, audit, new Date()).map((g) => [g.reserved, g.spent, g.released]),
    }
  }
  const first = await shape()
  await wipeLocalDb()
  await openForUser(owner)
  await syncNow()
  expect(getSyncSnapshot().lastError).toBeNull()
  expect(await shape()).toEqual(first)
}

const income = (pesos: number, date?: string) =>
  addIncome({ envelopes, totalCentavos: pesos * 100, moneyType: 'online', occurredAt: date })
const spend = (pesos: number, category = food) =>
  addExpense({ category, amountCentavos: pesos * 100, moneyType: 'online' })
async function goalWithMoney(pesos: number, envelopeId = S) {
  const goalId = uuid()
  await saveGoalEvents([
    {
      ...goalEventBase(envelopeId, `goal:${goalId}`),
      type: 'goal',
      goal_id: goalId,
      name: 'Phone',
      target_centavos: pesos * 100,
      mode: 'one_time',
      deadline: null,
      state: 'active',
    },
  ])
  const id = uuid()
  await saveGoalEvents([
    {
      ...goalEventBase(envelopeId, `reserve:${id}`),
      id,
      type: 'reserve',
      goal_id: goalId,
      amount_centavos: pesos * 100,
      month: today().slice(0, 7),
    },
  ])
  return goalId
}
const goal = async () => {
  const { rows, audit } = await ledger()
  return projectGoals(rows, audit, new Date())[0]
}

const backup = async () => {
  const { rows, audit, obligations } = await ledger()
  return parseBundle(entriesToJson(rows, envelopes, [food, bills], { audit, obligations }))
}

beforeEach(newAccount)
afterEach(wipeLocalDb)

describe('corrections', () => {
  it.each([
    ['receivable_principal', -1],
    ['payable_principal', 1],
  ] as const)('corrects %s from 2,000 to 200', async (type, sign) => {
    const cash = { envelopeId: N, moneyType: 'online' as const, occurredAt: now() }
    const wrong = await addObligation({ type, amountCentavos: 200000, cash })
    expect((await accounts()).online).toBe(sign * 200000)
    const origin = (await ledger()).obligations.find((o) => o.id === wrong)!.origin_group_id!
    await changeFinancialStatus(origin, 'void', 'typed an extra zero')
    const right = await addObligation({
      type,
      amountCentavos: 20000,
      cash: { ...cash, occurredAt: now() },
    })
    const { rows, obligations } = await ledger()
    expect((await accounts()).online).toBe(sign * 20000)
    expect(
      outstandingCentavos(
        obligations.find((o) => o.id === right)!,
        rows,
      ),
    ).toBe(20000)
    expect(
      outstandingCentavos(
        obligations.find((o) => o.id === wrong)!,
        rows,
      ),
    ).toBe(0)
    expect(await totals()).toMatchObject({ incomeCentavos: 0, netSpendingCentavos: 0 })
    await agree()
  })

  it('refuses to bring back a 300 refund after the purchase became 200', async () => {
    const group = await spend(1500)
    const refund = await addRecovery({
      originGroupId: group,
      amountCentavos: 30000,
      envelopeId: N,
      moneyType: 'online',
    })
    await changeFinancialStatus(refund, 'void')
    await addExpense({
      category: food,
      amountCentavos: 20000,
      moneyType: 'online',
      predecessor: (await ledger()).rows.filter((r) => r.group_id === group),
    })
    const before = await accounts()
    await expect(changeFinancialStatus(refund, 'restore')).rejects.toThrow()
    expect(await accounts()).toEqual(before)
    expect((await totals()).netSpendingCentavos).toBe(20000)
    await agree()
  })

  it('corrects a 600 withdrawal to 500', async () => {
    await addIncome({
      envelopes: [envelopes[0]].map((e) => ({ ...e, share_bp: 10000 })),
      totalCentavos: 100000,
      moneyType: 'online',
    })
    const group = await addAccountTransfer({
      amountCentavos: 60000,
      envelopeId: N,
      from: 'online',
      to: 'reallife',
    })
    expect((await accounts()).online).toBe(40000)
    await addAccountTransfer({
      amountCentavos: 50000,
      envelopeId: N,
      from: 'online',
      to: 'reallife',
      predecessor: (await ledger()).rows.filter((r) => r.group_id === group),
    })
    expect(await accounts()).toMatchObject({ online: 50000, reallife: 50000 })
    await agree()
  })
})

describe('returned goal purchases', () => {
  const start = async () => {
    await income(5000)
    const goalId = await goalWithMoney(1000)
    const originGroupId = await purchaseFromGoal({
      goalId,
      envelopeId: S,
      amountCentavos: 100000,
      moneyType: 'online',
      note: 'item',
    })
    expect(await goal()).toMatchObject({ reserved: 0, spent: 100000 })
    return originGroupId
  }
  const refund = (originGroupId: string, pesos: number, reserveReturn: boolean, envelopeId = S) =>
    addRecovery({
      originGroupId,
      amountCentavos: pesos * 100,
      envelopeId,
      moneyType: 'online',
      reserveReturn,
    })

  it('keeps the money for a replacement', async () => {
    await refund(await start(), 1000, true)
    expect(await goal()).toMatchObject({ reserved: 100000, spent: 0 })
    expect((await envelope(S)).available).toBe(0)
    expect((await totals()).netSpendingCentavos).toBe(0)
    await agree()
  })
  it('frees the money and leaves the goal open', async () => {
    await refund(await start(), 1000, false)
    expect(await goal()).toMatchObject({ reserved: 0, spent: 0, remainingTarget: 100000 })
    expect((await envelope(S)).available).toBe(100000)
    await agree()
  })
  it('handles a partial return, and undoing it', async () => {
    const group = await refund(await start(), 400, true)
    expect(await goal()).toMatchObject({ reserved: 40000, spent: 60000 })
    await changeFinancialStatus(group, 'void')
    expect(await goal()).toMatchObject({ reserved: 0, spent: 100000 })
    await agree()
  })
  it('cannot reserve a return that went to another envelope', async () => {
    const origin = await start()
    await expect(refund(origin, 1000, true, N)).rejects.toThrow()
    await refund(origin, 1000, false, N)
    expect(await goal()).toMatchObject({ reserved: 0, spent: 0 })
    await agree()
  })
  it('keeps a return free once its goal is closed', async () => {
    const origin = await start()
    const { goal: open } = await goal()
    await saveGoalEvents([{ ...open, id: uuid(), previous_event_id: open.id, state: 'closed' }])
    await expect(refund(origin, 1000, true)).rejects.toThrow()
    await refund(origin, 1000, false)
    expect(await goal()).toMatchObject({ reserved: 0, spent: 0 })
    expect((await envelope(S)).available).toBe(100000)
    expect((await totals()).netSpendingCentavos).toBe(0)
    await agree()
  })
  it('does not treat a reimbursement as a returned item', async () => {
    const origin = await start()
    const claim = await addObligation({
      type: 'expense_reimbursement',
      originGroupId: origin,
      amountCentavos: 40000,
    })
    await addRecovery({
      obligationId: claim,
      amountCentavos: 40000,
      envelopeId: S,
      moneyType: 'online',
    })
    expect(await goal()).toMatchObject({ reserved: 0, spent: 100000 })
    expect((await envelope(S)).available).toBe(40000)
    expect((await totals()).netSpendingCentavos).toBe(60000)
    await agree()
  })
})

describe('shared funding', () => {
  it('never lets two bills claim the same peso', async () => {
    await income(6000) // 600 to Wants
    const bill = (name: string, day: number): ScheduleDefinition => {
      const id = uuid()
      return {
        ...scheduleBase(`schedule:${id}`),
        type: 'schedule',
        schedule_id: id,
        name,
        kind: 'subscription',
        envelope_id: W,
        category_id: bills.id,
        money_type: 'online',
        start_on: `${today().slice(0, 8)}${day}`,
        day,
        effective_month: today().slice(0, 7),
        state: 'active',
        amounts: [30000],
        fees: [0],
        purchase_reviewed: false,
        legacy_template_id: null,
        cutover_on: null,
      }
    }
    await saveScheduleEvents([bill('Later', 28)])
    await saveScheduleEvents([bill('Sooner', 27)])
    const due = async () => {
      const { rows, audit } = await ledger()
      return projectSchedules(rows, audit, new Date()).filter((i) =>
        i.occurrence.due_on.startsWith(today().slice(0, 7)),
      )
    }
    for (const item of await due()) await saveScheduleEvents(await prepareReservation(item, 30000))
    await spend(250, bills)
    const { rows, audit } = await ledger()
    const funds = scheduleFunds(rows, audit, new Date())
    const backed = Object.fromEntries(
      (await due()).map((i) => [i.occurrence.due_on.slice(8), funds.backed(i)]),
    )
    expect(backed).toEqual({ '27': 30000, '28': 5000 })
    expect((await envelope(W)).shortfall).toBe(25000)
    await agree()
  })
})

describe('stopping a subscription', () => {
  it('keeps overdue, partly paid and held bills until each one is settled', async () => {
    await income(20000) // 2,000 to Wants
    const month = today().slice(0, 7)
    const back = (m: string) => shiftDayKey(m + '-01', -1).slice(0, 7)
    const id = uuid()
    const plan: ScheduleDefinition = {
      ...scheduleBase(`schedule:${id}`),
      type: 'schedule',
      schedule_id: id,
      name: 'Music',
      kind: 'subscription',
      envelope_id: W,
      category_id: bills.id,
      money_type: 'online',
      start_on: back(back(month)) + '-01',
      day: 1,
      effective_month: back(back(month)),
      state: 'active',
      amounts: [30000],
      fees: [0],
      purchase_reviewed: false,
      legacy_template_id: null,
      cutover_on: null,
    }
    await saveScheduleEvents([plan])
    const due = async () => {
      const { rows, audit } = await ledger()
      return projectSchedules(rows, audit, new Date())
    }
    const pay = async (index: number, pesos: number) => {
      const op = await prepareSchedulePayment(
        [{ item: (await due())[index], amount: pesos * 100 }],
        'online',
        now(),
      )
      await commitFinancial(op)
    }
    await pay(0, 300)
    await saveScheduleEvents(await prepareReservation((await due())[1], 30000))
    await pay(2, 100)
    const spent = (await totals()).netSpendingCentavos
    await saveScheduleEvents([
      {
        ...plan,
        ...scheduleBase(plan.key, plan.id),
        state: 'paused',
        effective_month: nextMonthKey(month),
      },
    ])
    expect((await due()).map((i) => [i.status, i.remaining, i.reserved])).toEqual([
      ['paid', 0, 0],
      ['overdue', 30000, 30000],
      ['partial', 20000, 0],
    ])
    expect((await envelope(W)).reserved).toBe(30000)
    const { rows, audit } = await ledger()
    expect(
      reminderCandidates(rows, [], audit, new Date(), defaultReminderPreferences()),
    ).toHaveLength(2)
    await agree()
    // The held bill can still be paid. The other is let go without moving money.
    await pay(1, 300)
    await saveScheduleEvents(await prepareResolution((await due())[2], 'skipped'))
    expect((await due()).map((i) => i.status)).toEqual(['paid', 'paid', 'skipped'])
    expect((await envelope(W)).reserved ?? 0).toBe(0)
    expect((await totals()).netSpendingCentavos).toBe(spent + 30000)
    await agree()
  })
})

describe('opening balances', () => {
  it('records, voids and brings back a split wallet as one entry', async () => {
    const group = (await addOpeningBalances([
      { envelopeId: N, amountCentavos: 200000, moneyType: 'reallife' },
      { envelopeId: N, amountCentavos: 100000, moneyType: 'online' },
      { envelopeId: S, amountCentavos: 200000, moneyType: 'online' },
      { envelopeId: W, amountCentavos: 0, moneyType: 'online' },
    ]))!
    const split = { online: 300000, reallife: 200000, untagged: 0 }
    expect(await accounts()).toEqual(split)
    expect((await totals()).incomeCentavos).toBe(0)
    await agree()
    const bundle = await backup()
    await voidGroup(group, 'Counted wrong')
    expect(await accounts()).toEqual({ online: 0, reallife: 0, untagged: 0 })
    await agree()
    await unvoidGroup(group)
    expect(await openingTotals()).toEqual(split)
    await agree()
    if (onServer) return // IDs are global on the server, so a copy cannot share it.
    await wipeLocalDb()
    await newAccount()
    await applyRestore(await planRestoreFromBundle(bundle))
    expect(await accounts()).toEqual(split)
    expect(await openingTotals()).toEqual(split)
    expect((await envelope(N)).balance).toBe(300000)
  })
})

describe('receipts dated today', () => {
  it('splits a date-only 30,000 salary once', async () => {
    const goalId = uuid()
    await saveGoalEvents([
      {
        ...goalEventBase(S, `goal:${goalId}`),
        type: 'goal',
        goal_id: goalId,
        name: 'Buffer',
        target_centavos: 100000,
        mode: 'one_time',
        deadline: null,
        state: 'active',
      },
      {
        ...goalEventBase(S, `split:${S}`),
        type: 'split',
        shares: [{ goal_id: goalId, bp: 10000 }],
        unreserved_bp: 0,
      },
    ])
    await income(30000, dateOnlyInstant(today()))
    expect(await goal()).toMatchObject({ reserved: 100000 })
    expect((await totals()).incomeCentavos).toBe(3000000)
    await agree()
  })
  it('holds a 10,000 receipt for next month', async () => {
    const [y, m] = today().split('-').map(Number)
    const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
    await addIncome({ envelopes, totalCentavos: 1000000, moneyType: 'online', budgetMonth: next })
    expect(currentFunds(await ledger(), new Date())).toMatchObject({
      cash: 1000000,
      held: 1000000,
      free: 0,
    })
    const later = new Date(`${next}-02T00:00:00+08:00`)
    expect(currentFunds(await ledger(), later)).toMatchObject({ held: 0, free: 1000000 })
    await agree()
  })
})

describe('statements', () => {
  const map: ColumnMapping = {
    roles: ['date', 'amount', 'direction', 'description', 'reference'],
    dayFirst: true,
    assumeDirection: 'debit',
  }
  const read = (...rows: string[][]) => {
    const { rows: parsed, issues } = rowsToStatementRows(rows, map)
    expect(issues).toEqual([])
    return parsed
  }
  const day = () => today()

  it('imports a withdrawal and refund without earnings, then nothing twice', async () => {
    await income(10000)
    const bought = await spend(1000)
    const before = { money: await totals(), accounts: await accounts() }
    const wallet = read(
      [day(), '5000', 'debit', 'ATM withdrawal', 'w1'],
      [day(), '300', 'credit', 'Store refund', 'w2'],
    )
    const drafts = await prepareDrafts(wallet, { source: 'wallet' })
    Object.assign(drafts[0], { include: true, meaning: 'transfer', envelopeId: N })
    Object.assign(drafts[1], { include: true, meaning: 'refund', originId: bought, envelopeId: N })
    await commitDrafts(drafts, { moneyType: 'online' })
    const after = { money: await totals(), accounts: await accounts() }
    const cash = (a: typeof before.accounts) => a.online + a.reallife
    expect(cash(after.accounts) - cash(before.accounts)).toBe(30000)
    expect(after.accounts.reallife - before.accounts.reallife).toBe(500000)
    expect(after.money.incomeCentavos).toBe(before.money.incomeCentavos)
    expect(after.money.grossSpendingCentavos).toBe(before.money.grossSpendingCentavos)
    expect(after.money.netSpendingCentavos - before.money.netSpendingCentavos).toBe(-30000)
    const again = await prepareDrafts(wallet, { source: 'wallet' })
    expect(again.map((d) => d.status.kind)).toEqual(['already-imported', 'already-imported'])
    // The cash side of the same withdrawal, from the other account's records.
    const other = await prepareDrafts(read([day(), '5000', 'credit', 'From wallet', 'c1']), {
      source: 'cash book',
    })
    expect(other[0]).toMatchObject({ include: false, status: { kind: 'possible-duplicate' } })
    await agree()
  })

  it('keeps repeated fares and survives overlapping files', async () => {
    const fare = [day(), '13', 'debit', 'Jeepney', '']
    const options = { source: 'wallet', defaultCategoryId: food.id }
    await commitDrafts(await prepareDrafts(read(fare, fare), options), { moneyType: 'online' })
    expect((await totals()).grossSpendingCentavos).toBe(2600)
    const overlap = await prepareDrafts(read(fare, fare, fare), options)
    expect(overlap.map((d) => d.status.kind).slice(0, 2)).toEqual([
      'already-imported',
      'already-imported',
    ])
    await commitDrafts(overlap, { moneyType: 'online' })
    expect((await totals()).grossSpendingCentavos).toBe(2600)
    await agree()
  })

  it('keeps another provider’s entry that reuses a reference', async () => {
    const options = { source: 'bank a', defaultCategoryId: food.id }
    await commitDrafts(await prepareDrafts(read([day(), '300', 'debit', 'Shop', 'a1']), options), {
      moneyType: 'online',
    })
    const other = await prepareDrafts(read([day(), '900', 'credit', 'Pay', 'a1']), {
      source: 'bank b',
    })
    expect(other[0].include).toBe(true)
    await commitDrafts(other, { moneyType: 'online' })
    expect((await totals()).incomeCentavos).toBe(90000)
    const clash = await prepareDrafts(read([day(), '900', 'credit', 'Pay', 'a1']), options)
    expect(clash[0]).toMatchObject({ include: false, status: { kind: 'possible-duplicate' } })
    await agree()
  })

  it('finishes a mixed batch that was interrupted', async () => {
    await income(10000)
    const rows = read([day(), '500', 'debit', 'ATM', 'm1'], [day(), '120', 'debit', 'Lunch', 'm2'])
    const choose = async () => {
      const drafts = await prepareDrafts(rows, { source: 'wallet', defaultCategoryId: food.id })
      if (drafts[0].status.kind !== 'already-imported')
        Object.assign(drafts[0], { include: true, meaning: 'transfer', envelopeId: N })
      return drafts
    }
    const first = await choose()
    await commitDrafts([first[0]], { moneyType: 'online' })
    // The same screen is confirmed again, and then the file is read again.
    await commitDrafts(first, { moneyType: 'online' })
    await commitDrafts(await choose(), { moneyType: 'online' })
    expect(await accounts()).toMatchObject({ reallife: 50000, online: 938000 })
    expect((await totals()).grossSpendingCentavos).toBe(12000)
    await agree()
  })
})

describe('restore', () => {
  it('moves debts, goals and money to a new account, and keeps later activity', async () => {
    await income(10000)
    await addObligation({ type: 'payable_principal', amountCentavos: 80000 })
    await goalWithMoney(1000)
    const bundle = await backup()
    const funds = currentFunds(await ledger(), new Date())
    if (onServer) return // IDs are global on the server, so a copy cannot share it.
    await wipeLocalDb()
    await newAccount()
    await spend(45)
    const plan = await planRestoreFromBundle(bundle)
    expect(isBlocked(plan)).toBe(false)
    await applyRestore(plan)
    const restored = currentFunds(await ledger(), new Date())
    expect(restored).toMatchObject({
      cash: funds.cash - 4500,
      reserved: funds.reserved,
      free: funds.free - 4500,
    })
    expect((await ledger()).obligations.map((o) => o.amount_centavos)).toEqual([80000])
    const repeat = await planRestoreFromBundle(bundle)
    expect(repeat.newCount).toBe(0)
    await applyRestore(repeat)
    expect(currentFunds(await ledger(), new Date()).cash).toBe(restored.cash)
  })
  it('adds only a goal to an otherwise identical ledger', async () => {
    await income(1000)
    const without = await ledger()
    await goalWithMoney(100)
    const bundle = await backup()
    const db = await localDb()
    await db.audit.clear()
    await db.audit.bulkAdd(without.audit)
    const plan = await planRestoreFromBundle(bundle)
    expect(plan).toMatchObject({ newCount: 2 })
    if (onServer) return
    await applyRestore(plan)
    expect(await goal()).toMatchObject({ reserved: 10000 })
  })
  it('blocks a file that would undo a newer void or change an amount', async () => {
    const group = await spend(100)
    const bundle = await backup()
    await voidGroup(group, 'entered twice')
    expect(isBlocked(await planRestoreFromBundle(bundle))).toBe(true)
    const changed = {
      ...bundle,
      entries: bundle.entries.map((e) => ({ ...e, amount_centavos: -1 })),
    }
    expect(isBlocked(await planRestoreFromBundle(changed))).toBe(true)
    await agree()
  })
  it('stops when the ledger changed between the preview and the save', async () => {
    const group = await spend(100)
    const plan = await planRestoreFromBundle(await backup())
    await voidGroup(group, 'entered twice')
    await expect(applyRestore(plan)).rejects.toThrow()
    expect((await totals()).netSpendingCentavos).toBe(0)
    await agree()
  })
})

describe('rejected work', () => {
  /** Reject the first queued command, the way the server would. */
  async function drainRejecting(id: string) {
    const sent: string[] = []
    const result = await drainOutbox(async (op) => {
      if (op.op !== 'financial') throw new Error('unexpected command')
      if (op.operation.id === id) {
        await rejectFinancialOperation(id, 'test')
        throw new Error('rejected')
      }
      sent.push(op.operation.id)
    })
    return { sent, result }
  }
  it('withdraws goal, reserve, purchase and return together, and sends the rest once', async () => {
    if (onServer) return
    await income(5000)
    const db = await localDb()
    await db.outbox.clear()
    await db.financialJournal.toCollection().modify({ status: 'accepted' })
    const before = currentFunds(await ledger(), new Date())
    const goalId = await goalWithMoney(1000)
    const bought = await purchaseFromGoal({
      goalId,
      envelopeId: S,
      amountCentavos: 100000,
      moneyType: 'online',
      note: 'item',
    })
    await addRecovery({
      originGroupId: bought,
      amountCentavos: 100000,
      envelopeId: S,
      moneyType: 'online',
    })
    const lunch = await spend(120)
    const queue = await db.outbox.orderBy('seq').toArray()
    const head = queue[0].payload
    if (head.op !== 'financial') throw new Error('expected a financial command')
    const { sent } = await drainRejecting(head.operation.id)
    expect(sent).toHaveLength(1)
    expect((await ledger()).rows.filter((r) => r.group_id === lunch)).toHaveLength(1)
    expect(currentFunds(await ledger(), new Date()).cash).toBe(before.cash - 12000)
    expect(await goal()).toBeUndefined()
    expect(await db.outbox.count()).toBe(0)
    expect(await db.financialJournal.where('status').equals('conflict').count()).toBe(4)
  })
  it('withdraws a repayment and goal step that depend on a rejected restore', async () => {
    if (onServer) return
    await income(5000)
    const debt = await addObligation({ type: 'payable_principal', amountCentavos: 80000 })
    const goalId = await goalWithMoney(1000)
    const bundle = await backup()
    await wipeLocalDb()
    await newAccount()
    await applyRestore(await planRestoreFromBundle(bundle))
    await addRecovery({
      obligationId: debt,
      amountCentavos: 10000,
      envelopeId: N,
      moneyType: 'online',
    })
    const id = uuid()
    await saveGoalEvents([
      {
        ...goalEventBase(S, `release:${id}`),
        id,
        type: 'release',
        goal_id: goalId,
        amount_centavos: 5000,
      },
    ])
    const lunch = await spend(120)
    const db = await localDb()
    const head = (await db.outbox.orderBy('seq').first())!.payload
    if (head.op !== 'financial') throw new Error('expected a financial command')
    const { sent } = await drainRejecting(head.operation.id)
    expect(sent).toHaveLength(1)
    const { rows, obligations } = await ledger()
    expect(obligations).toEqual([])
    expect(rows.map((r) => r.group_id)).toEqual([lunch])
    expect(await goal()).toBeUndefined()
  })
})

describe('rebuilding a rejected draft', () => {
  /** Reject everything still waiting, the way a refusing server would. */
  async function rejectWaiting() {
    const db = await localDb()
    for (;;) {
      const next = await db.outbox.orderBy('seq').first()
      if (!next) break
      if (next.payload.op !== 'financial') throw new Error('expected a financial command')
      await rejectFinancialOperation(next.payload.operation.id, 'test')
    }
  }
  const drafts = async () =>
    (await (await localDb()).financialJournal.where('status').equals('conflict').toArray()).sort(
      (a, b) => a.operation.recorded_at.localeCompare(b.operation.recorded_at),
    )
  const settle = async () => {
    if (onServer) return syncNow()
    const db = await localDb()
    await db.outbox.clear()
    await db.financialJournal.where('status').equals('pending').modify({ status: 'accepted' })
  }
  async function rebuildAll() {
    const found = await drafts()
    for (const { id } of found) {
      const db = await localDb()
      await recordDraft(await prepareDraft((await db.financialJournal.get(id))!))
    }
    return found.length
  }
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5))

  it('rebuilds goal, money set aside, purchase and return in order', async () => {
    await income(5000)
    await settle()
    const goalId = await goalWithMoney(1000)
    await pause()
    const bought = await purchaseFromGoal({
      goalId,
      envelopeId: S,
      amountCentavos: 60000,
      moneyType: 'online',
      note: 'item',
    })
    await pause()
    await addRecovery({
      originGroupId: bought,
      amountCentavos: 10000,
      envelopeId: S,
      moneyType: 'online',
    })
    const want = { funds: currentFunds(await ledger(), new Date()), goal: (await goal()).reserved }
    await rejectWaiting()
    expect(await goal()).toBeUndefined()
    // The return cannot come back before its purchase.
    await expect(prepareDraft((await drafts()).at(-1)!)).rejects.toThrow('builds on another one')
    expect(await rebuildAll()).toBe(4)
    expect(currentFunds(await ledger(), new Date())).toEqual(want.funds)
    expect((await goal()).reserved).toBe(want.goal)
    expect(await drafts()).toEqual([])
    await agree()
  })

  it('rebuilds income, debt, repayment, void and restore', async () => {
    const lunch = await spend(120)
    const snack = await spend(30)
    await changeFinancialStatus(snack, 'void', 'mistake')
    await settle()
    await income(1000)
    await pause()
    const debt = await addObligation({
      type: 'payable_principal',
      amountCentavos: 80000,
      cash: { envelopeId: N, moneyType: 'online', occurredAt: now() },
    })
    await pause()
    await addRecovery({
      obligationId: debt,
      amountCentavos: 10000,
      envelopeId: N,
      moneyType: 'online',
    })
    await changeFinancialStatus(lunch, 'void', 'mistake')
    await changeFinancialStatus(snack, 'restore')
    const want = await accounts()
    expect(want.online).toBe(167000)
    await rejectWaiting()
    expect((await accounts()).online).toBe(-12000)
    expect(await rebuildAll()).toBe(5)
    expect(await accounts()).toEqual(want)
    const { rows, obligations } = await ledger()
    expect(obligations.map((o) => outstandingCentavos(o, rows))).toEqual([70000])
    await agree()
  })

  it('rebuilds budget and bill plans on top of newer ones, and says so', async () => {
    const month = today().slice(0, 7)
    const plan = {
      type: 'schedule' as const,
      key: `schedule:${N}`,
      envelope_id: N,
      month,
      weekdays: [1, 2],
      remaining_days: null,
      excluded: [],
      extra: [],
    }
    await saveBudgetEvent({ ...plan, previous_event_id: null })
    const sid = uuid()
    await pause()
    await saveScheduleEvents([
      {
        ...scheduleBase(`schedule:${sid}`),
        type: 'schedule',
        schedule_id: sid,
        name: 'Net',
        kind: 'subscription',
        envelope_id: W,
        category_id: bills.id,
        money_type: 'online',
        start_on: today(),
        day: Number(today().slice(8)),
        effective_month: month,
        state: 'active',
        amounts: [30000],
        fees: [0],
        purchase_reviewed: false,
        legacy_template_id: null,
        cutover_on: null,
      },
    ])
    await rejectWaiting()
    await saveBudgetEvent({ ...plan, weekdays: [5], previous_event_id: null })
    await settle()
    const [budget, bill] = await drafts()
    const prepared = await prepareDraft(budget)
    expect(prepared.replacesNewer).toBe(true)
    await recordDraft(prepared)
    const next = await prepareDraft(bill)
    expect(next.replacesNewer).toBe(false)
    await recordDraft(next)
    const { audit, rows } = await ledger()
    expect(
      [...budgetHeads(audit).values()].map((r) => (r.event as { weekdays?: number[] }).weekdays),
    ).toEqual([[1, 2]])
    expect(projectSchedules(rows, audit, new Date())[0].remaining).toBe(30000)
    await agree()
  })

  it('moves income to another month again after a rejection', async () => {
    const receipt = await income(1000)
    await settle()
    const month = nextMonthKey(today().slice(0, 7))
    await saveBudgetEvent(await assignmentFor(receipt, month))
    await rejectWaiting()
    expect(await rebuildAll()).toBe(1)
    expect(assignedMonths((await ledger()).audit).get(receipt)).toBe(month)
    await agree()
  })

  it('records a draft once when the app closes halfway or it is tapped twice', async () => {
    await spend(120)
    await rejectWaiting()
    const [draft] = await drafts()
    const first = await prepareDraft(draft)
    await recordDraft(first)
    // The app closed before the old draft was removed.
    await (await localDb()).financialJournal.put(draft)
    await recordDraft(await prepareDraft(draft))
    expect((await ledger()).rows).toHaveLength(1)
    expect((await accounts()).online).toBe(-12000)
    expect(await drafts()).toEqual([])
    await agree()
  })

  it('finds a statement line that another import already recorded', async () => {
    const { rows: lines } = rowsToStatementRows([[today(), '50', 'debit', 'Fare', 'A1']], {
      roles: ['date', 'amount', 'direction', 'description', 'reference'],
      dayFirst: true,
      assumeDirection: 'debit',
    })
    const commit = async () => {
      const options = { source: 'wallet', defaultCategoryId: food.id }
      await commitDrafts(await prepareDrafts(lines, options), { moneyType: 'online' })
    }
    await commit()
    await rejectWaiting()
    await commit()
    await settle()
    const [draft] = await drafts()
    const prepared = await prepareDraft(draft)
    expect(prepared.alreadySaved).toBe(true)
    await discardDraft(draft.id)
    expect((await ledger()).rows).toHaveLength(1)
    await agree()
  })

  it('sends corrections, balance checks and restores to their own screens', () => {
    const op = { id: uuid(), recorded_at: now(), rows: [] }
    expect(
      (['correct', 'reconcile', 'import', 'post', 'void', 'claim'] as const).map((action) =>
        draftPath({ ...op, action }),
      ),
    ).toEqual(['correct', 'balance', 'restore', 'again', 'again', 'again'])
  })
})
