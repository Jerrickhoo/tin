import { Link, useLocation } from 'react-router'
import type { ReactNode } from 'react'
import { useAddSheet } from '../app-context'

const iconProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className: 'size-[23px]',
  'aria-hidden': true,
}
const HomeIcon = (
  <svg {...iconProps}>
    <path d="M3 10 12 3l9 7v9a2 2 0 0 1-2 2h-5v-7h-4v7H5a2 2 0 0 1-2-2Z" />
  </svg>
)
const HistoryIcon = (
  <svg {...iconProps}>
    <path d="M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2" />
  </svg>
)
const InsightsIcon = (
  <svg {...iconProps}>
    <path d="M4 20v-7m8 7V4m8 16V9" strokeWidth="3.2" />
  </svg>
)
const SettingsIcon = (
  <svg {...iconProps}>
    <path d="M3 7h3m6 0h9M3 17h9m6 0h3" />
    <circle cx="9" cy="7" r="3" />
    <circle cx="15" cy="17" r="3" />
  </svg>
)
const PlusIcon = (
  <svg {...iconProps} className="size-7" strokeWidth="2.3">
    <path d="M12 4v16M4 12h16" />
  </svg>
)
const DESTINATIONS = [
  { to: '/', label: 'Home', icon: HomeIcon },
  { to: '/history', label: 'History', icon: HistoryIcon },
  { to: '/insights', label: 'Insights', icon: InsightsIcon },
  { to: '/settings', label: 'Settings', icon: SettingsIcon },
] as const

/* Banded, not blended. A smooth 3-stop gradient is the one thing a 1990s
   sprite could never do — 8-bit shading was flat cels stacked light-to-dark,
   so hard stops at whole percentages read as "pixel art" where an interpolated
   ramp reads as "CSS". Three bands is also what survives the dither layer
   without visible banding artifacts of its own. */
const ADD_GRADIENT =
  'var(--add-background, linear-gradient(180deg, color-mix(in srgb, var(--color-accent), white 20%) 0 34%, var(--color-accent) 34% 68%, color-mix(in srgb, var(--color-accent), black 12%) 68% 100%))'

/**
 * Two navigations, one source of destinations.
 *
 * A thumb-reachable bottom bar is right on a phone and wrong on a laptop, where
 * it strands the app's controls a thousand pixels below the thing you're
 * reading and leaves the whole left half of the window empty. Above `md` the
 * same destinations become a persistent left rail: always visible, labelled,
 * and next to the content instead of exiled from it.
 */
export function NavBar() {
  const { pathname } = useLocation()
  const activePath = [
    '/settings',
    '/envelopes',
    '/recurring',
    '/import',
    '/patch-notes',
    '/budget',
    '/goals',
    '/debts',
  ].includes(pathname)
    ? '/settings'
    : pathname === '/calendar'
      ? '/insights'
      : pathname
  const { open } = useAddSheet()

  return (
    <>
      {/* ---- phone: bottom tab bar, Add as the raised centre button ---- */}

      <nav className="app-nav-mobile fixed inset-x-0 bottom-0 z-30 border-t-2 border-line bg-base md:hidden">
        <div className="mx-auto flex w-full max-w-sm items-end px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] max-[320px]:grid max-[320px]:grid-cols-3 max-[320px]:gap-1">
          <TabLink {...DESTINATIONS[0]} active={activePath === DESTINATIONS[0].to} />
          <TabLink {...DESTINATIONS[1]} active={activePath === DESTINATIONS[1].to} />

          <div className="relative mx-1 shrink-0 max-[320px]:justify-self-center">
            <button
              type="button"
              onClick={() => open()}
              aria-label="Add an entry"
              className="app-add-button press relative flex size-[3.25rem] -translate-y-4 items-center justify-center border-2 border-accent text-on-accent shadow-[3px_3px_0_0_rgb(0_0_0/0.55)] max-[320px]:translate-y-0"
              style={{ background: ADD_GRADIENT }}
            >
              {PlusIcon}
            </button>
          </div>

          <TabLink {...DESTINATIONS[2]} active={activePath === DESTINATIONS[2].to} />
          <TabLink {...DESTINATIONS[3]} active={activePath === DESTINATIONS[3].to} />
        </div>
      </nav>

      {/* ---- desktop: persistent left rail ---- */}
      <nav className="app-nav-desktop fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r-2 border-line bg-surface px-3 py-6 md:flex">
        {/* Press Start 2P runs roughly 2.3x wider and taller-in-the-box than
            Nunito did, so every size that switches to it steps DOWN — `text-xl`
            here became `text-sm` and still occupies more room than before.
            `tracking-tight` is dropped throughout for the same reason it is
            everywhere else in this reskin: the face is already drawn on a fixed
            grid, and negative tracking collides its stems. */}
        <div className="px-2.5">
          <p className="font-display text-sm text-accent">Tin</p>
          <p className="mt-1.5 text-xs text-ink-mute">70 / 20 / 10, honestly</p>
        </div>

        <button
          type="button"
          onClick={() => open()}
          aria-label="Add an entry"
          className="app-add-button press mt-6 flex items-center justify-center gap-2 border-2 border-accent px-4 py-2.5 font-display text-[0.625rem] text-on-accent shadow-[3px_3px_0_0_rgb(0_0_0/0.55)]"
          style={{ background: ADD_GRADIENT }}
        >
          <span className="-ml-1">{PlusIcon}</span>
          Add an entry
        </button>

        <div className="mt-6 flex flex-col gap-1">
          {DESTINATIONS.map((d) => (
            <RailLink key={d.to} {...d} active={activePath === d.to} />
          ))}
        </div>

        <p className="mt-auto px-2.5 text-xs text-ink-mute">
          Press{' '}
          <kbd className="rounded border border-line bg-base px-1.5 py-0.5 font-sans text-[0.6875rem] text-ink-soft">
            N
          </kbd>{' '}
          to add from anywhere.
        </p>
      </nav>
    </>
  )
}

function TabLink({
  to,
  label,
  icon,
  active,
}: {
  to: string
  label: string
  icon: ReactNode
  active: boolean
}) {
  return (
    <Link
      to={to}
      aria-current={active ? 'page' : undefined}
      className={`flex min-w-0 flex-1 flex-col items-center gap-1 rounded-xl px-1 py-1.5 transition-colors ${
        active ? 'text-accent' : 'text-ink-mute'
      }`}
    >
      <span className="relative flex h-6 items-center justify-center">
        {active && <span aria-hidden className="absolute -inset-x-2 inset-y-0 bg-accent/15" />}
        <span className="relative">{icon}</span>
      </span>
      <span
        className={`max-w-full break-words text-center text-[0.6875rem] ${active ? 'font-semibold' : ''}`}
      >
        {label}
      </span>
      {/* A 2px block under the active tab. The icon tint alone carried this
          before; against pastels on plum that hue shift is a weaker signal
          than it was against violet on near-black, and it is the only cue a
          red-green colourblind viewer gets on this bar. */}
      <span aria-hidden className={`h-0.5 w-4 ${active ? 'bg-accent' : 'bg-transparent'}`} />
    </Link>
  )
}

function RailLink({
  to,
  label,
  icon,
  active,
}: {
  to: string
  label: string
  icon: ReactNode
  active: boolean
}) {
  return (
    <Link
      to={to}
      aria-current={active ? 'page' : undefined}
      className={`flex items-center gap-3 rounded-xl px-2.5 py-2.5 text-sm transition-colors ${
        active
          ? 'bg-accent/12 font-semibold text-accent'
          : 'text-ink-soft hover:bg-raised/70 hover:text-ink'
      }`}
    >
      {icon}
      {label}
    </Link>
  )
}
