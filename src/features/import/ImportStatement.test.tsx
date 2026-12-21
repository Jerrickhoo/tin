// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { ImportStatement } from './ImportStatement'
import type { StatementRow } from '../../lib/import-draft'

const { prepare, commit } = vi.hoisted(() => ({ prepare: vi.fn(), commit: vi.fn() }))
vi.mock('../../db/import', () => ({ prepareDrafts: prepare, commitDrafts: commit }))
vi.mock('../../db/entries', () => ({
  fetchCategories: async () => [
    { id: 'food', name: 'Food', envelope_id: 'needs', emoji: null, archived_at: null },
  ],
  fetchEnvelopes: async () => [
    { id: 'needs', name: 'Needs', color: null, sort_order: 0, share_bp: 10000, archived_at: null },
  ],
}))
afterEach(cleanup)

it('asks in or out for an unclear row and keeps earlier answers', async () => {
  prepare.mockImplementation(async (rows: StatementRow[]) =>
    rows.map((row) => ({
      sourceKey: row.description,
      row,
      status: { kind: 'new' },
      categoryId: null,
      include: true,
    })),
  )
  render(
    <MemoryRouter>
      <ImportStatement />
    </MemoryRouter>,
  )
  fireEvent.change(screen.getByRole('textbox'), {
    target: {
      value:
        'Date\tDescription\tAmount\tType\n2026-12-01\tLunch\t-45.00\tdebit\n2026-12-01\tPadala\t-300.00\tCash In',
    },
  })
  fireEvent.click(screen.getByRole('button', { name: /Next/ }))
  fireEvent.change(await screen.findByLabelText(/Statement source/), {
    target: { value: 'wallet' },
  })
  fireEvent.click(screen.getByRole('button', { name: /review each row/ }))
  expect(await screen.findByText('Was this money in or out?')).toBeTruthy()
  expect(screen.queryByRole('checkbox', { name: 'Import Padala' })).toBeNull()
  await waitFor(() => expect(screen.getAllByRole('option', { name: 'Food' }).length).toBeTruthy())
  fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), {
    target: { value: 'food' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Row 2: money in' }))
  expect(await screen.findByRole('checkbox', { name: 'Import Padala' })).toBeTruthy()
  expect(screen.queryByText('Was this money in or out?')).toBeNull()
  expect((screen.getByRole('combobox', { name: 'Category' }) as HTMLSelectElement).value).toBe(
    'food',
  )
  expect(prepare.mock.calls.at(-1)![0][1]).toMatchObject({
    direction: 'credit',
    amountCentavos: 30000,
  })
})
