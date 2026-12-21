/** The first paint, masthead and tin label share the paths in index.html. */
function Lettering() {
  return <use href="#tin-lettering" />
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
          className="tin-coin"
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
        <path
          className="tin-glint"
          d="m47 3 3 10M40 15l3 8M106 14l2 7M107 30l1 4"
          stroke="var(--color-accent)"
        />
      </g>
    </svg>
  )
}
