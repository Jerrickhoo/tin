// First-run setup that stopped halfway. A lost connection between the two
// inserts used to leave envelopes with no categories for good.
import { beforeEach, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
const tables = vi.hoisted(() => ({}) as Record<string, Row[]>)
vi.mock('./supabase', () => ({
  supabase: {
    from: (name: string) => ({
      select: async (_columns: string, options?: { head?: boolean }) =>
        options?.head
          ? { count: tables[name].length, error: null }
          : { data: tables[name], error: null },
      upsert: async (rows: Row | Row[]) => {
        for (const row of [rows].flat()) tables[name].push({ id: `${name}-${row.name}`, ...row })
        return { error: null }
      },
    }),
  },
}))
const { ensureSeeded } = await import('./seed')

beforeEach(() => Object.assign(tables, { profiles: [], envelopes: [], categories: [] }))

it('creates the starter set once', async () => {
  await ensureSeeded('user')
  await ensureSeeded('user')
  expect(tables.envelopes).toHaveLength(3)
  expect(tables.categories).toHaveLength(8)
})

it('adds missing categories without bringing back a renamed envelope', async () => {
  tables.envelopes.push({ id: 'n', name: 'Needs' }, { id: 's', name: 'Ipon' })
  await ensureSeeded('user')
  expect(tables.envelopes.map((row) => row.name)).toEqual(['Needs', 'Ipon'])
  expect(tables.categories.map((row) => row.envelope_id)).toEqual(['n', 'n', 'n', 'n'])
})
