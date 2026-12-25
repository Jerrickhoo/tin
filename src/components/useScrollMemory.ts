import { useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'

/**
 * Opens each page at its top. Going Back puts you where you were on it.
 * Changes inside one page, like picking another month, leave you in place.
 */
export function useScrollMemory(): void {
  const { key, pathname } = useLocation()
  const goingBack = useNavigationType() === 'POP'
  const places = useRef(new Map<string, number>())
  const page = useRef(pathname)

  useLayoutEffect(() => {
    const root = document.documentElement
    const remember = () => void places.current.set(key, root.scrollTop)
    const left = new AbortController()
    let growing: ResizeObserver | undefined
    const settle = () => growing?.disconnect()

    if (page.current === pathname) remember()
    else {
      page.current = pathname
      const place = (goingBack && places.current.get(key)) || 0
      const go = () => {
        root.scrollTop = place
        const there = root.scrollTop >= place - 1
        if (there) settle()
        return there
      }
      // A page that is still loading is too short, so try again as it grows.
      // Stop once the person moves the page, or after a few seconds.
      if (!go() && typeof ResizeObserver !== 'undefined') {
        growing = new ResizeObserver(go)
        growing.observe(document.body)
        setTimeout(settle, 3000)
        for (const move of ['pointerdown', 'wheel', 'keydown'])
          window.addEventListener(move, settle, { passive: true, signal: left.signal })
      }
    }

    window.addEventListener('scroll', remember, { passive: true, signal: left.signal })
    return () => {
      left.abort()
      settle()
    }
  }, [key, pathname, goingBack])
}
