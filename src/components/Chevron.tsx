const SHAPES = {
  left: 'm14 7-5 5 5 5',
  right: 'm10 7 5 5-5 5',
  down: 'm7 10 5 5 5-5',
  up: 'm7 14 5-5 5 5',
} as const

/** The small arrow that says a row opens, or which way a button moves. */
export function Chevron({
  to = 'right',
  className = 'size-5',
}: {
  to?: keyof typeof SHAPES
  className?: string
}) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      className={`shrink-0 ${className}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={SHAPES[to]} />
    </svg>
  )
}
