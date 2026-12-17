// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { clearUserScopedLocalKeys, spendingPeriodKey } from '../../lib/local-keys'
import { ledgerRow } from '../../lib/test-support/financial-fixtures'
import { SpendingChart } from './SpendingChart'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderChart(userId?: string) {
  const { unmount } = render(
    <MemoryRouter>
      <SpendingChart
        userId={userId}
        rows={[ledgerRow('food')]}
        asOf={new Date('2026-10-25T04:00:00Z')}
      />
    </MemoryRouter>,
  )
  const graph = screen.getByRole('img')
  vi.spyOn(graph, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 360, 142))
  const slider = screen.getByRole('slider') as HTMLInputElement
  return { graph, slider, unmount }
}

it('restores the last period after navigation and logout, separately for each account', () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  const button = (name: string) => screen.getByRole('button', { name })
  const first = renderChart('alice')
  fireEvent.click(button('30D'))
  first.unmount()
  const returned = renderChart('alice')
  expect(button('30D').getAttribute('aria-pressed')).toBe('true')
  expect(returned.slider.max).toBe('29')
  fireEvent.click(button('Month'))
  fireEvent.change(returned.slider, { target: { value: '4' } })
  returned.unmount()
  clearUserScopedLocalKeys()

  const second = renderChart('bob')
  expect(button('7D').getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(button('30D'))
  second.unmount()
  clearUserScopedLocalKeys()

  const signedInAgain = renderChart('alice')
  expect(button('Month').getAttribute('aria-pressed')).toBe('true')
  expect(signedInAgain.slider.value).toBe('24')
  expect(screen.queryByRole('button', { name: 'Show full period' })).toBeNull()
  fireEvent.click(button('7D'))
  expect(values.get(spendingPeriodKey('alice'))).toBe('7D')
})

it('falls back to 7D for invalid storage and remains usable if saving fails', () => {
  vi.stubGlobal('localStorage', {
    getItem: () => 'invalid',
    setItem: () => {
      throw new Error('Storage blocked')
    },
  })
  const { slider } = renderChart('alice')
  expect(slider.max).toBe('6')
  fireEvent.click(screen.getByRole('button', { name: '30D' }))
  expect(slider.max).toBe('29')
})

const point = { pointerId: 1, isPrimary: true, button: 0, clientX: 200, clientY: 60 }

it('selects the nearest day only on release, allowing a little finger movement', () => {
  const { graph, slider } = renderChart()
  fireEvent.pointerDown(graph, point)
  expect(slider.value).toBe('6')
  fireEvent.pointerUp(graph, { ...point, clientX: 203 })
  expect(slider.value).toBe('3')
  expect(slider.getAttribute('aria-valuetext')).toContain('2026-10-22')
})

it('ignores a long press even if the browser sends a click after release', () => {
  const { graph, slider } = renderChart()
  const down = createEvent.pointerDown(graph, point)
  fireEvent(graph, down)
  const up = createEvent.pointerUp(graph, point)
  Object.defineProperty(up, 'timeStamp', { value: down.timeStamp + 500 })
  fireEvent(graph, up)
  fireEvent.click(graph)
  expect(slider.value).toBe('6')
  expect(screen.queryByRole('button', { name: 'Show full period' })).toBeNull()
})

it('keeps the selected day through scrolling, dragging back and cancelled taps', () => {
  const { graph, slider } = renderChart()
  fireEvent.change(slider, { target: { value: '1' } })
  fireEvent.pointerDown(graph, point)
  fireEvent.pointerMove(graph, { ...point, clientY: 30 })
  fireEvent.pointerUp(graph, point)
  expect(slider.value).toBe('1')
  fireEvent.pointerDown(graph, point)
  fireEvent.pointerUp(graph, { ...point, clientX: 260 })
  expect(slider.value).toBe('1')
  fireEvent.pointerDown(graph, point)
  fireEvent.pointerCancel(graph, point)
  fireEvent.pointerUp(graph, point)
  expect(slider.value).toBe('1')
})
