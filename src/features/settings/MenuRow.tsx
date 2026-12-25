import { Link } from 'react-router'
import { Chevron } from '../../components/Chevron'

// Same grid and line weight as the icons in the nav bar.
const ICONS = {
  budget: 'M20 8H5a2 2 0 0 1-.4-4L17 2v6M3 6v13a2 2 0 0 0 2 2h15V8M20 12h-4a2 2 0 0 0 0 4h4',
  envelope: 'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM3 8l9 6 9-6',
  goal: 'M5 21V4M5 4h13l-3 4.5L18 13H5',
  calendar:
    'M7 5h10a4 4 0 0 1 4 4v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V9a4 4 0 0 1 4-4ZM7 3v4M17 3v4M3 10h18',
  cash: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM6.5 12h.01M17.5 12h.01',
  theme: 'M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11ZM12 17a3 3 0 0 0 3-3',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4ZM10 21h4',
  notes: 'M6 3h9l4 4v14H6ZM14 3v5h5M9 13h7M9 17h5',
  split: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 12V3M12 12l8.5 3',
  backup: 'M12 3v12M7 10l5 5 5-5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
  import: 'M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21ZM9 8h6M9 12h6',
  account:
    'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1ZM8 11V7a4 4 0 0 1 8 0v4',
} as const

/** A row in the Settings menu. The whole row is the link. */
export function MenuRow({
  to,
  icon,
  title,
  value,
  highlight = false,
  className = '',
}: {
  to: string
  icon: keyof typeof ICONS
  title: string
  value?: string
  /** Draws the eye to a value that needs attention. */
  highlight?: boolean
  className?: string
}) {
  return (
    <li className={className}>
      <Link
        to={to}
        className="flex min-h-12 items-center gap-3 px-3 py-2 text-ink no-underline transition-colors hover:bg-raised focus-visible:-outline-offset-2"
      >
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="size-5 shrink-0 text-ink-mute"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={ICONS[icon]} />
        </svg>
        <span className="min-w-0 flex-1">{title}</span>
        {value && (
          <span className={`shrink-0 text-sm ${highlight ? 'text-accent' : 'text-ink-mute'}`}>
            {value}
          </span>
        )}
        <Chevron className="-mr-1 size-5 text-ink-mute" />
      </Link>
    </li>
  )
}
