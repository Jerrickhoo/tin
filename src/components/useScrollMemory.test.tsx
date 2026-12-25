// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Link, MemoryRouter, useNavigate } from 'react-router'
import { useScrollMemory } from './useScrollMemory'

// jsdom has no real layout, so this page can only scroll as far as it is tall.
let top = 0
let tall = 5000
let grow = () => {}
class FakeResizeObserver {
  private readonly changed: () => void
  constructor(changed: () => void) {
    this.changed = changed
  }
  observe() {
    grow = this.changed
  }
  disconnect() {
    grow = () => {}
  }
}
function App() {
  useScrollMemory()
  const navigate = useNavigate()
  return (
    <>
      <Link to="/insights?day=12" replace>
        Pick a day
      </Link>
      <Link to="/history">Open entries</Link>
      <button onClick={() => void navigate(-1)}>Back</button>
    </>
  )
}
const click = (name: string) => fireEvent.click(screen.getByText(name))
const scroll = (to: number) => {
  top = to
  fireEvent.scroll(window)
}

beforeEach(() => {
  top = 0
  tall = 5000
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  Object.defineProperty(document.documentElement, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => (top = Math.min(value, tall)),
  })
  render(
    <MemoryRouter initialEntries={['/insights']}>
      <App />
    </MemoryRouter>,
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document.documentElement, 'scrollTop')
})

it('opens a page at its top and goes Back to your place', () => {
  scroll(600)
  click('Open entries')
  expect(top).toBe(0)
  scroll(90)
  click('Back')
  expect(top).toBe(600)
})
it('keeps your place when only the day or month changes', () => {
  scroll(600)
  click('Pick a day')
  expect(top).toBe(600)
  click('Open entries')
  expect(top).toBe(0)
  click('Back')
  expect(top).toBe(600)
})
it('waits for a page that is still loading', () => {
  scroll(600)
  click('Open entries')
  tall = 100
  click('Back')
  expect(top).toBe(100)
  tall = 400
  grow()
  expect(top).toBe(400)
  tall = 5000
  grow()
  expect(top).toBe(600)
  // Once there, a page that keeps growing is left alone.
  top = 700
  grow()
  expect(top).toBe(700)
})
it('stops as soon as you move the page yourself', () => {
  scroll(600)
  click('Open entries')
  tall = 100
  click('Back')
  fireEvent.pointerDown(window)
  tall = 5000
  grow()
  expect(top).toBe(100)
})
