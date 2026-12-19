// Restore IO — the writing half of lib/restore.ts, which holds all the
// judgement. Mirrors db/import.ts: read the ledger to build a plan, then write
// the confirmed plan through the ordinary local-first path.
//
// Nothing here imports Supabase. A restore is a pile of ordinary ledger writes,
// so it lands in the Dexie mirror and the outbox exactly like a tapped-in
// expense, works offline, and drains when there is a connection.

import { localDb, applyLocalVoidGroup, financialCapability } from './dexie'
import { insertPostedRows } from './entries'
import { planRestore, isBlocked, type ParsedBundle, type RestorePlan } from '../lib/restore'
import { sameRows } from '../lib/financial-operation'
import { canonicalJson } from '../lib/financial'
import { commitFinancial } from './financial'

/** Same ceiling the statement importer uses — one outbox row stays a sane size. */
const RESTORE_CHUNK_ROWS = 200

/**
 * Build the plan against this account's real envelopes and categories.
 *
 * Archived rows are included on purpose. "Delete" is `archived_at` in this
 * schema, so a two-year-old entry very often points at a category that is no
 * longer offered in the picker — refusing to match those would block exactly
 * the old history a restore exists to bring back.
 */
export async function planRestoreFromBundle(
  bundle: ParsedBundle,
  choices: Record<string, string> = {},
): Promise<RestorePlan> {
  const db = await localDb()
  return db.transaction('r', db.tables, async () => {
    const entries = await db.entries.toArray()
    const plan = planRestore(
      bundle,
      {
        envelopes: await db.envelopes.toArray(),
        categories: await db.categories.toArray(),
        existingEntryIds: new Set(entries.map((e) => e.id)),
      },
      choices,
    )
    const conflicts: string[] = []
    const byId = new Map(entries.map((r) => [r.id, r]))
    const voids = new Map(plan.voids.map((v) => [v.groupId, v]))
    for (const row of plan.rows) {
      const old = byId.get(row.id),
        status = voids.get(row.group_id)
      if (
        old &&
        !sameRows(
          [old],
          [{ ...row, voided_at: status?.voidedAt ?? null, void_reason: status?.reason ?? null }],
        )
      ) {
        conflicts.push('Entry ' + row.id)
        plan.alreadyPresent--
      }
    }
    for (const [items, table] of [
      [plan.obligations ?? [], db.obligations],
      [plan.audit ?? [], db.audit],
    ] as const) {
      for (const item of items) {
        const old = await table.get(item.id)
        if (!old) plan.newCount++
        else if (canonicalJson(old) === canonicalJson(item)) plan.alreadyPresent++
        else conflicts.push(table.name + ' ' + item.id)
      }
    }
    return { ...plan, conflicts }
  })
}

export interface RestoreResult {
  rows: number
  voids: number
}

/**
 * Write the plan.
 *
 * Inserts first, voids after — and the ordering is load-bearing rather than
 * tidy. A void only ever touches rows that exist and are not already voided, so
 * replaying one before its group has landed would update nothing at all and the
 * entry would come back to life un-voided. The outbox is strict FIFO, so
 * enqueueing in this order is enough to guarantee the server sees it in this
 * order too.
 *
 * Chunk boundaries fall between GROUPS, never inside one, for the reason
 * db/import.ts spells out: half an income reaching the server leaves a group
 * whose legs do not sum to what was received until the next chunk pushes.
 */
export async function applyRestore(plan: RestorePlan): Promise<RestoreResult> {
  if (isBlocked(plan)) throw new RangeError('Resolve missing restore references first')
  if (
    plan.rows.some((row) => row.financial) ||
    plan.obligations?.length ||
    plan.audit?.length ||
    (await financialCapability())
  ) {
    const voids = new Map(plan.voids.map((item) => [item.groupId, item]))
    await commitFinancial({
      id: crypto.randomUUID(),
      action: 'import',
      recorded_at: new Date().toISOString(),
      rows: plan.rows.map((row) => ({
        ...row,
        voided_at: voids.get(row.group_id)?.voidedAt ?? null,
        void_reason: voids.get(row.group_id)?.reason ?? null,
      })),
      obligations: plan.obligations ?? [],
      audit: plan.audit ?? [],
    })
    return { rows: plan.rows.length, voids: plan.voids.length }
  }
  // Keyed by group rather than by "did the id change since the last row": the
  // plan sorts legs adjacent, but a Map cannot be fooled if that ever stops
  // being true, and the cost of being wrong here is a split money group.
  const groups = new Map<string, typeof plan.rows>()
  for (const row of plan.rows) {
    const existing = groups.get(row.group_id)
    if (existing) existing.push(row)
    else groups.set(row.group_id, [row])
  }
  const byGroup = [...groups.values()]

  for (let i = 0; i < byGroup.length;) {
    const chunk: typeof plan.rows = []
    while (
      i < byGroup.length &&
      (chunk.length === 0 || chunk.length + byGroup[i].length <= RESTORE_CHUNK_ROWS)
    ) {
      chunk.push(...byGroup[i])
      i += 1
    }
    await insertPostedRows(chunk)
  }

  for (const v of plan.voids) {
    await applyLocalVoidGroup(v.groupId, v.voidedAt, v.reason)
  }

  return { rows: plan.rows.length, voids: plan.voids.length }
}
