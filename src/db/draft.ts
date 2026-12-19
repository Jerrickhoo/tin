// Rebuild a rejected draft against the balances as they stand now.
// The rebuilt entry goes through the same checks as any new one.

import { budgetHeads } from '../lib/budget'
import { canonicalJson } from '../lib/financial'
import type { FinancialOperation } from '../lib/financial-operation'
import { goalHeads } from '../lib/goals'
import { scheduleHeads } from '../lib/schedules'
import { uuidv5 } from '../lib/uuidv5'
import { localDb, type FinancialJournal } from './dexie'
import { commitFinancial } from './financial'

/** What a person has to do to bring this draft back. */
export type DraftPath = 'again' | 'correct' | 'balance' | 'restore'

export function draftPath({ action }: FinancialOperation): DraftPath {
  if (action === 'correct') return 'correct'
  if (action === 'reconcile') return 'balance'
  if (action === 'import') return 'restore'
  return 'again'
}

export interface PreparedDraft {
  draftId: string
  operation: FinancialOperation
  /** Old IDs and the new ones that replace them. */
  ids: [string, string][]
  /** A plan was changed after this draft was made. */
  replacesNewer: boolean
  /** Nothing is left to record. */
  alreadySaved: boolean
}

// Statement lines and due dates have fixed IDs. They must stay the same,
// or the same line could be recorded twice.
const isFixedId = (id: string) => id[14] === '5'

function swapIds<T>(value: T, ids: readonly [string, string][]): T {
  let text = JSON.stringify(value)
  for (const [from, to] of ids) text = text.replaceAll(from, to)
  return JSON.parse(text) as T
}

async function newIds(op: FinancialOperation): Promise<[string, string][]> {
  const made = new Set(
    [
      ...op.rows.flatMap((row) => [row.id, row.group_id]),
      op.obligation?.id,
      ...(op.goal_events ?? []).map((event) => event.id),
      ...(op.schedule_events ?? []).map((event) => event.id),
    ].filter((id): id is string => !!id && !isFixedId(id)),
  )
  made.add(op.id)
  // The same draft always gets the same new IDs, so it cannot be saved twice.
  return Promise.all([...made].map(async (id) => [id, await uuidv5(op.id, id)] as [string, string]))
}

interface PlanEvent {
  id: string
  key: string
  previous_event_id: string | null
}

/** Point plan changes at the latest saved version. */
function followLatest<T extends PlanEvent>(
  events: readonly T[],
  heads: ReadonlyMap<string, PlanEvent>,
) {
  const latest = new Map(heads)
  const known = new Set(events.map((event) => event.id))
  const kept: T[] = []
  let replacesNewer = false
  const content = (event: PlanEvent) =>
    canonicalJson({ ...event, id: undefined, previous_event_id: undefined })
  for (const event of events) {
    const head = latest.get(event.key)
    if (head && content(head) === content(event)) continue
    if (head && head.id !== event.previous_event_id && !known.has(head.id)) replacesNewer = true
    const next = { ...event, previous_event_id: head?.id ?? null }
    latest.set(event.key, next)
    kept.push(next)
  }
  return { kept, replacesNewer }
}

export async function prepareDraft(draft: FinancialJournal): Promise<PreparedDraft> {
  if (draftPath(draft.operation) !== 'again')
    throw new RangeError('Review this draft on its own screen')
  const db = await localDb()
  const earlier = (await db.financialJournal.bulkGet(draft.dependencies ?? [])).some(
    (item) => item?.status === 'conflict',
  )
  if (earlier)
    throw new RangeError('This draft builds on another one. Record or discard that one first.')

  const ids = await newIds(draft.operation)
  const at = new Date().toISOString()
  const [entries, audit] = await Promise.all([db.entries.toArray(), db.audit.toArray()])
  const op = swapIds(draft.operation, ids)
  op.recorded_at = at
  if (op.obligation) op.obligation.recorded_at = at

  // A line may have been recorded since, by another device or a new import.
  const saved = new Set(entries.map((row) => row.group_id))
  op.rows = op.rows
    .filter((row) => !saved.has(row.group_id))
    .map((row) => ({
      ...row,
      financial: row.financial ? { ...row.financial, recorded_at: at } : row.financial,
    }))

  let replacesNewer = false
  if (op.goal_events) {
    // Saving income works out its goal shares again from today's rules.
    const events = op.rows.length
      ? op.goal_events.filter((event) => event.type !== 'capture')
      : op.goal_events
    const goals = followLatest(events, goalHeads(audit))
    replacesNewer ||= goals.replacesNewer
    if (goals.kept.length) op.goal_events = goals.kept
    else delete op.goal_events
  }
  if (op.schedule_events) {
    const schedules = followLatest(op.schedule_events, scheduleHeads(audit))
    replacesNewer ||= schedules.replacesNewer
    if (schedules.kept.length) op.schedule_events = schedules.kept
    else delete op.schedule_events
  }
  if (op.budget_event) {
    const head = budgetHeads(audit).get(op.budget_event.key)
    const content = (event: object) => canonicalJson({ ...event, previous_event_id: undefined })
    if (head && content(head.event) === content(op.budget_event)) delete op.budget_event
    else {
      replacesNewer ||= !!head && head.id !== op.budget_event.previous_event_id
      op.budget_event = { ...op.budget_event, previous_event_id: head?.id ?? null }
    }
  }

  const target = entries.filter((row) => row.group_id === op.target_group_id)
  const targetDone =
    target.length > 0 &&
    ((op.action === 'void' && target.every((row) => row.voided_at)) ||
      (op.action === 'restore' && target.every((row) => !row.voided_at)))
  const nothingLeft =
    op.action === 'post' &&
    !op.rows.length &&
    !op.goal_events &&
    !op.schedule_events &&
    !op.budget_event &&
    !op.obligation
  return {
    draftId: draft.id,
    operation: op,
    ids,
    replacesNewer,
    alreadySaved: targetDone || nothingLeft,
  }
}

/** Save the rebuilt entry, then retire the draft it came from. */
export async function recordDraft({ draftId, operation, ids }: PreparedDraft): Promise<void> {
  const db = await localDb()
  // If the app closed halfway last time, the entry is saved already.
  if (!(await db.financialJournal.get(operation.id))) await commitFinancial(operation)
  await db.transaction('rw', db.financialJournal, async () => {
    const drafts = await db.financialJournal.where('status').equals('conflict').toArray()
    // Other drafts may point at this one, so give them the new IDs.
    await db.financialJournal.bulkPut(
      drafts.filter((item) => item.id !== draftId).map((item) => swapIds(item, ids)),
    )
    await db.financialJournal.delete(draftId)
  })
}

export async function discardDraft(id: string): Promise<void> {
  const db = await localDb()
  await db.financialJournal
    .where('id')
    .equals(id)
    .and((item) => item.status === 'conflict')
    .delete()
}
