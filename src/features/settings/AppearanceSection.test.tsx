// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { THEME_KEY } from '../../lib/local-keys'
import { getTheme } from '../../lib/theme'
import { AppearanceSection } from './AppearanceSection'

beforeEach(() => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
  })
})
afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.theme
  vi.unstubAllGlobals()
})

it.each([
  ['Sea Glass', 'sea-glass'],
  ['Iris', 'iris'],
  ['Port', 'port'],
  ['Citron', 'citron'],
])('applies %s immediately and remembers the selection', (name, id) => {
  const view = render(<AppearanceSection />)
  expect(screen.getByRole('radio', { name: 'Amber', checked: true })).toBeTruthy()
  fireEvent.click(screen.getByRole('radio', { name }))
  expect(document.documentElement.dataset.theme).toBe(id)
  expect(localStorage.getItem(THEME_KEY)).toBe(id)
  expect(screen.getByRole('radio', { name, checked: true })).toBeTruthy()

  view.unmount()
  delete document.documentElement.dataset.theme
  expect(getTheme()).toBe(id)
  render(<AppearanceSection />)
  expect(screen.getByRole('radio', { name, checked: true })).toBeTruthy()
})
