// Rule 1 (ROADMAP §1): money is integer centavos — 10000 = ₱100.00.
// Format only at display time, parse only at input time; nothing in between
// ever holds a float.

/**
 * Hard ceiling for parsed amounts: ₱999,999,999,999.99.
 * Far below Number.MAX_SAFE_INTEGER and far below the scale where
 * `centavos / 100` could lose a centavo to float rounding.
 */
export const MAX_CENTAVOS = 99_999_999_999_999

const php = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' })

/** 10000 → "₱100.00" · -5600 → "-₱56.00". Throws on non-integer input. */
export function formatPHP(centavos: number): string {
  if (!Number.isSafeInteger(centavos)) {
    throw new RangeError(`formatPHP expects integer centavos, got ${centavos}`)
  }
  return php.format(centavos / 100)
}

/**
 * User input → centavos, or null if the input isn't a valid amount.
 * Accepts "100", "1,234.5", "0.01", ".5". Rejects more than 2 decimals,
 * misplaced commas, signs, trailing dots, and anything over MAX_CENTAVOS.
 */
export function parseAmountToCentavos(input: string): number | null {
  const raw = input.trim()
  const grouped = /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(raw)
  const plain = /^(\d+|\d*\.\d{1,2})$/.test(raw)
  if (!grouped && !plain) return null

  const [whole = '', frac = ''] = raw.replace(/,/g, '').split('.')
  const centavos = BigInt(whole === '' ? '0' : whole) * 100n + BigInt((frac + '00').slice(0, 2))
  if (centavos > BigInt(MAX_CENTAVOS)) return null
  return Number(centavos)
}

/** Keep the calculation and its preview in integer centavos, including change. */
function readExpression(input: string) {
  const tokens = input.trim().split(/([+−-])/)
  // Preserve the existing "120+" shortcut. A pending subtraction must wait
  // for the change amount so the full tender cannot be saved by accident.
  if (tokens.at(-1) === '' && tokens.at(-2) === '+') tokens.splice(-2)
  const terms: number[] = []
  let total = 0
  for (let i = 0; i < tokens.length; i += 2) {
    const centavos = parseAmountToCentavos(tokens[i])
    if (centavos === null) return null
    const signed = i === 0 || tokens[i - 1] === '+' ? centavos : -centavos
    terms.push(signed)
    total += signed
    if (Math.abs(total) > MAX_CENTAVOS) return null
  }
  return { total, terms }
}

export function parseAmountExpression(input: string): number | null {
  return readExpression(input)?.total ?? null
}

/** Signed amounts for the preview. A single amount needs no working. */
export function amountExpressionTerms(input: string): number[] | null {
  const result = readExpression(input)
  return result && result.terms.length > 1 ? result.terms : null
}

/* ── Amount input ──────────────────────────────────────────────────────────
   These live here rather than in lib/keypad.ts because they are about the
   FIELD, not about the pad: Settings' money targets use them with the phone's
   own keyboard and no pad in sight (§17.10 — the two screens had two parsers
   and broke separately; they now have one). */

/** What the amount field shows while empty. Never a real value to delete. */
export const AMOUNT_PLACEHOLDER = '0.00'

/**
 * Twelve pesos digits and two centavos — anything more can only ever produce a
 * value `parseAmountToCentavos` rejects, so it is refused at the field instead
 * of being accepted and then silently blocking the save.
 *
 * Exported for lib/keypad.ts, which enforces the same ceiling from the other
 * side: the sanitiser filters what ARRIVES in the field, the pad refuses what
 * would leave it unparseable. Two enforcement points, one pair of numbers.
 */
export const MAX_INT_DIGITS = 12
export const MAX_DECIMALS = 2

/** Both halves of an expression term: `12.34` → whole `12`, rest `.34`. */
function splitTerm(term: string): { whole: string; rest: string } {
  const dot = term.indexOf('.')
  return dot < 0 ? { whole: term, rest: '' } : { whole: term.slice(0, dot), rest: term.slice(dot) }
}

/**
 * '007' is not a number and '05' is not five pesos — per expression term.
 *
 * Shared with lib/keypad.ts, which needs the identical rule applied to the
 * identical places: a caret that can be moved means the zeros can be created
 * anywhere, including in the second term of a sum. The caret moves left by
 * however many of the stripped zeros it had already passed.
 */
export function collapseAmountLeadingZeros(value: string, caret: number): AmountEdit {
  const out: string[] = []
  let nextCaret = caret
  // Where this term starts in the ORIGINAL string — the caret is an offset into
  // that, not into what is being built.
  let cursor = 0

  for (const term of value.split(/([+-])/)) {
    const { whole, rest } = splitTerm(term)
    const trimmed = whole.replace(/^0+(?=\d)/, '')
    const removed = whole.length - trimmed.length
    if (removed > 0 && caret > cursor) nextCaret -= Math.min(removed, caret - cursor)
    out.push(trimmed + rest)
    cursor += term.length // Operators are separate tokens.
  }

  return { value: out.join(''), caret: Math.max(0, nextCaret) }
}

/** A field edit: the text, and where the caret belongs afterwards. */
export interface AmountEdit {
  value: string
  caret: number
}

/**
 * centavos → the text the amount field should hold.
 *
 * **Drops a trailing `.00`, and that is the whole point of it existing.**
 * `(c / 100).toFixed(2)` gives `"50.00"`, which is a dead end: the centavos are
 * full, so the next digit typed at the end of it has nowhere to go. Every route
 * that pre-fills an amount went through `toFixed(2)` — the frequent-amount
 * chips, History's "Fix", and Settings' money targets — so tapping any of them
 * handed you a number you could only clear and retype. `"50"` parses to exactly
 * the same centavos and stays open for another digit.
 */
export function centavosToAmountText(centavos: number): string {
  const text = (Math.abs(centavos) / 100).toFixed(2)
  return text.endsWith('.00') ? text.slice(0, -3) : text
}

// Strip display formatting only when every term is unambiguous.
export function sanitizeAmountInput(
  raw: string,
  caret: number,
  { allowExpression = false }: { allowExpression?: boolean } = {},
): AmountEdit {
  const at = Math.max(0, Math.min(caret, raw.length))
  const terms = allowExpression ? raw.split(/[+−-]/) : [raw]
  if (
    terms.some((term, i) => {
      const amount = term.trim().replace(/^₱\s*/, '')
      if (!amount) return i !== terms.length - 1 || term.trim() !== ''
      return !/^(?:\d{0,12}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d{0,2})?$/.test(amount)
    })
  )
    return { value: raw, caret: at }
  const strip = (s: string) => s.replace(/[₱,\s]/g, '').replace(/−/g, '-')
  return collapseAmountLeadingZeros(strip(raw), strip(raw.slice(0, at)).length)
}
