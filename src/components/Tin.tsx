/** Lettering shared by the masthead and the little label on the tin. */
function Lettering() {
  return (
    <g fill="currentColor">
      <path d="M2 20 6 4Q9 6 20 5L44 3l-4 16h-2q1-11-9-10l-7 29q-2 7 6 6l-.6 2H5l.5-2q5 0 7-7l7-28Q9 8 4 20Z" />
      <path d="M33 25q5-6 11-6 5 0 3 6l-5 15q-1 4 5-2l1 1q-5 8-12 8-5 0-3-7l5-15q1-4-4 1Z" />
      <circle cx="46" cy="11" r="5" />
      <path d="M49 26q6-7 11-7 4 0 2 8 6-8 12-8 7 0 4 9l-4 12q-1 4 5-2l1 1q-5 8-12 8-5 0-3-7l4-13q1-5-3-2-5 4-7 11l-3 10h-9l7-21q1-4-4 2Z" />
    </g>
  )
}

export function Wordmark() {
  return (
    <svg className="tin-wordmark" viewBox="0 0 82 50" aria-hidden>
      <Lettering />
    </svg>
  )
}

export function SavingsTin() {
  return (
    <svg
      className="savings-tin"
      viewBox="0 0 142 154"
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <g strokeWidth="1.5">
        {/* The rolled seams follow the same ellipse as the lid. */}
        <g transform="rotate(8 72 99)">
          <path d="M22 60v70a50 15 0 0 0 100 0V60" fill="var(--color-base)" />
          {[63, 69, 116, 122, 128].map((y) => (
            <path key={y} d={'M22 ' + y + 'a50 15 0 0 0 100 0'} />
          ))}
          {[25, 28, 32, 37, 43, 93, 99, 104, 108, 111, 114, 117, 120].map((x) => {
            const y = 15 * Math.sqrt(1 - ((x - 72) / 50) ** 2)
            return (
              <path key={x} strokeWidth={x > 107 ? 1.6 : 1} d={'M' + x + ' ' + (71 + y) + 'v43'} />
            )
          })}
          <path d="M21 58v4a51 15 0 0 0 102 0v-4" fill="var(--color-base)" />
          <ellipse cx="72" cy="58" rx="51" ry="15" fill="var(--color-base)" />
          <ellipse cx="72" cy="58" rx="45" ry="11.5" strokeWidth="1" />
          <path d="M48 59 94 55" strokeWidth="4.5" />
          <g transform="translate(47 93) scale(.53 .64)" stroke="none">
            <Lettering />
          </g>
        </g>
        <g
          transform="translate(77 27) rotate(-21)"
          stroke="var(--color-accent)"
          fill="var(--color-accent)"
        >
          <ellipse cx="3" cy="1" rx="18" ry="22" fill="var(--color-base)" />
          <ellipse rx="18" ry="22" />
          <ellipse rx="15" ry="19" fill="none" stroke="var(--color-base)" strokeWidth="1" />
          <path
            d="M-5 11v-22h6a7 7 0 0 1 0 14h-6M-10-6H11M-10-2H11"
            stroke="var(--color-base)"
            strokeWidth="2"
          />
        </g>
        <path d="m47 3 3 10M40 15l3 8M106 14l2 7M107 30l1 4" stroke="var(--color-accent)" />
      </g>
    </svg>
  )
}
