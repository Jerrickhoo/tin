import { addRecovery, addAccountTransfer, addObligation } from './financial'
import { dateOnlyInstant, manilaDayKey } from '../lib/dates'
import { formatPHP } from '../lib/money'
import { intentOf, outstandingCentavos, sumCentavos } from '../lib/financial'
// Statement import IO (ROADMAP 8.4/8.5) — the only part of the importer that
// touches storage. All the judgement lives in lib/import-draft.ts; this module
// just reads the ledger to classify drafts and writes the confirmed ones.
//
// Writes go through insertPostedRows like every other write since Phase 6:
// Dexie mirror + outbox in one transaction, pushed by sync.ts. An import works
// offline and drains later, same as a tapped-in expense. Nothing here imports
// Supabase.

import { fetchCategories, fetchEnvelopes, insertPostedRows } from './entries'
import { localDb } from './dexie'
import { groupEntries } from '../lib/groups'
import {
  buildDrafts,
  draftToLedgerRows,
  groupIdFor,
  isCommittable,
  sourceKeysFor,
  type DraftEntry,
  type StatementRow,
} from '../lib/import-draft'
import type { MoneyType } from '../lib/money-type'

/** Outbox payloads stay a sane size on a year-long backfill. */
const COMMIT_CHUNK_ROWS = 200

/**
 * Statement rows → classified drafts, ready for the review table.
 *
 * Reads the whole local ledger once. That's fine at Tin's scale (a personal
 * ledger is thousands of rows, not millions) and it's the only way to fuzzy-match
 * honestly — a windowed query would miss a hand-typed entry whose date drifted.
 */
export async function prepareDrafts(
  rows: readonly StatementRow[],
  options: { source?: string; defaultCategoryId?: string | null } = {},
): Promise<DraftEntry[]> {
  const db = await localDb()
  const source = options.source?.trim().toLowerCase()
  const legacy = sourceKeysFor(rows)
  const sourceKeys = legacy.map((key) => (source ? JSON.stringify([source, key]) : key))
  const legacyIds = await Promise.all(legacy.map(groupIdFor))
  const groupIds = await Promise.all(sourceKeys.map(groupIdFor))

  const entries = await db.entries.toArray()
  const existingGroups = groupEntries(
    [...entries].sort((a, b) =>
      a.occurred_at === b.occurred_at ? 0 : a.occurred_at < b.occurred_at ? 1 : -1,
    ),
  )
  // "already imported" = this row's deterministic group id is on the ledger,
  // voided or not: a voided import is a decision, and silently re-adding it
  // would overrule the user. buildDrafts leaves those excluded.
  const byGroup = new Map(existingGroups.map((g) => [g.groupId, g]))
  const importedGroupIds = new Set<string>()
  const mismatches = new Map<number, string>()
  const obligations = await db.obligations.toArray()
  const refunds = existingGroups
    .filter((g) => !g.voided && intentOf(g.legs[0]) === 'purchase')
    .map((g) => ({
      id: g.groupId,
      kind: 'refund' as const,
      label:
        manilaDayKey(new Date(g.occurredAt)) +
        ' · ' +
        formatPHP(Math.abs(g.totalCentavos)) +
        ' · ' +
        (g.legs[0].note ?? g.groupId),
    }))
  for (const [i, id] of groupIds.entries()) {
    const prior = byGroup.get(id) ?? byGroup.get(legacyIds[i])
    if (!prior) continue
    const row = rows[i]
    const signed = row.amountCentavos * (row.direction === 'credit' ? 1 : -1)
    const match =
      prior.kind === 'transfer'
        ? prior.legs.some((l) => l.amount_centavos === signed)
        : sumCentavos(prior.legs.map((l) => l.amount_centavos)) === signed
    if (
      match &&
      (row.dateOnly
        ? manilaDayKey(new Date(prior.occurredAt)) === manilaDayKey(new Date(row.postedAt))
        : Date.parse(prior.occurredAt) === Date.parse(row.postedAt)) &&
      (prior.legs[0].note ?? '') === row.description.trim() &&
      (!source || prior.groupId === id)
    ) {
      importedGroupIds.add(id)
    } else {
      mismatches.set(i, prior.groupId)
      if (prior.groupId === id) {
        sourceKeys[i] = JSON.stringify([
          sourceKeys[i],
          signed,
          row.dateOnly ? manilaDayKey(new Date(row.postedAt)) : row.postedAt,
          row.description.trim(),
        ])
        groupIds[i] = await groupIdFor(sourceKeys[i])
        if (byGroup.has(groupIds[i])) importedGroupIds.add(groupIds[i])
      }
    }
  }
  return buildDrafts({
    rows,
    sourceKeys,
    groupIds,
    importedGroupIds,
    existingGroups,
    defaultCategoryId: options.defaultCategoryId ?? null,
  }).map((draft, i) => {
    const collision = mismatches.get(i)
    if (collision && draft.status.kind !== 'already-imported') {
      const previous = byGroup.get(collision)!
      draft.status = {
        kind: 'possible-duplicate',
        groupIds: [collision],
        because:
          'reference also used by ' +
          formatPHP(previous.totalCentavos) +
          ' on ' +
          manilaDayKey(new Date(previous.occurredAt)) +
          ' · ' +
          (previous.legs[0].note ?? 'earlier import') +
          '. Review the earlier record in History',
      }
      draft.include = false
    }
    const links = obligations
      .filter(
        (o) =>
          !o.voided_at &&
          (o.type === 'payable_principal') === (draft.row.direction === 'debit') &&
          outstandingCentavos(o, entries) > 0,
      )
      .map((o) => ({
        id: o.id,
        label: (o.person ?? o.id) + ' · ' + formatPHP(outstandingCentavos(o, entries)),
        kind: 'settlement' as const,
      }))
    return { ...draft, links: draft.row.direction === 'credit' ? [...refunds, ...links] : links }
  })
}

export interface CommitResult {
  /** Statement rows written. */
  imported: number
  /** Ledger rows written (income splits into several). */
  legs: number
  /** Rows the user left out or that were already on the ledger. */
  skipped: number
}

/**
 * Write the committable drafts as backdated entries.
 *
 * Deterministic ids mean this is safe to re-run: a second commit of the same
 * drafts inserts nothing, because both the mirror's bulkAdd and the server's
 * upsert ignore ids they already hold. That's the roadmap's "source-row hash"
 * requirement, satisfied by the primary key instead of an extra column.
 */
export async function commitDrafts(
  drafts: readonly DraftEntry[],
  options: { moneyType?: MoneyType | null } = {},
): Promise<CommitResult> {
  const now = new Date()
  const selected = drafts.filter(isCommittable).map((d) =>
    d.row.dateOnly
      ? {
          ...d,
          row: {
            ...d.row,
            postedAt: dateOnlyInstant(manilaDayKey(new Date(d.row.postedAt)), now),
          },
        }
      : d,
  )
  if (selected.length === 0) {
    return { imported: 0, legs: 0, skipped: drafts.length }
  }

  const [envelopes, categories] = await Promise.all([fetchEnvelopes(), fetchCategories()])
  if (envelopes.length === 0) throw new Error('No envelopes yet — set up Tin before importing')
  const envelopeByCategory = new Map(categories.map((c) => [c.id, c.envelope_id]))

  if (selected.some((d) => Date.parse(d.row.postedAt) > Date.now()))
    throw new RangeError('Skip future rows until they post.')
  const db = await localDb()
  const special = selected.filter((d) => d.meaning && d.meaning !== 'ordinary')
  if (special.length && !options.moneyType)
    throw new RangeError(
      'Choose the statement account before importing transfers, returns or loans.',
    )
  const built = await Promise.all(
    selected
      .filter((d) => !d.meaning || d.meaning === 'ordinary')
      .map((d) =>
        draftToLedgerRows(d, {
          envelopes,
          categoryEnvelopeId: (id) => envelopeByCategory.get(id),
          moneyType: options.moneyType ?? null,
        }),
      ),
  )
  const rows = built.flat()
  let legs = 0
  for (const draft of special) {
    const groupId = await groupIdFor(draft.sourceKey)
    if (await db.entries.where('group_id').equals(groupId).count()) continue
    const moneyType = options.moneyType!
    const other = moneyType === 'online' ? 'reallife' : 'online'
    const credit = draft.row.direction === 'credit'
    const common = {
      amountCentavos: draft.row.amountCentavos,
      envelopeId: draft.envelopeId!,
      moneyType,
      occurredAt: draft.row.postedAt,
      note: draft.row.description,
      statementGroupId: groupId,
    }
    if (draft.meaning === 'transfer') {
      await addAccountTransfer({
        ...common,
        from: credit ? other : moneyType,
        to: credit ? moneyType : other,
      })
      legs += 2
    } else if (draft.meaning === 'principal') {
      await addObligation({
        ...common,
        type: credit ? 'payable_principal' : 'receivable_principal',
        cash: common,
      })
      legs++
    } else {
      if (draft.meaning === 'refund' && !credit) throw new RangeError('A refund must be a credit')
      if (draft.meaning === 'settlement') {
        const obligation = await db.obligations.get(draft.originId!)
        if (!obligation || (obligation.type === 'payable_principal') === credit)
          throw new RangeError('Check repayment direction')
      }
      await addRecovery({
        ...common,
        ...(draft.meaning === 'refund'
          ? { originGroupId: draft.originId }
          : { obligationId: draft.originId }),
      })
      legs++
    }
  }
  for (let i = 0; i < built.length;) {
    const chunk: typeof rows = []
    while (
      i < built.length &&
      (!chunk.length || chunk.length + built[i].length <= COMMIT_CHUNK_ROWS)
    )
      chunk.push(...built[i++])
    await insertPostedRows(chunk)
  }

  return {
    imported: selected.length,
    legs: rows.length + legs,
    skipped: drafts.length - selected.length,
  }
}
