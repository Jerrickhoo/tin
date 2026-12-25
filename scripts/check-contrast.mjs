// WCAG contrast verifier for every theme preset (ROADMAP §6 / 7.5).
// §6 claims every text token clears AA (4.5:1) on base/surface/raised — this
// script proves it from the actual tokens in theme.css, so the claim can never
// silently rot when a colour is nudged. Exits non-zero on any AA failure.
//
//   node scripts/check-contrast.mjs   (npm run check:contrast)

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(resolve(here, '../src/styles/theme.css'), 'utf8')

const parseTokens = (block) =>
  Object.fromEntries(
    [...block.matchAll(/--color-([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]),
  )
const defaults = parseTokens(css.match(/@theme\s*\{([^}]+)\}/s)?.[1] ?? '')
const palettes = new Map([['default', defaults]])
for (const m of css.matchAll(/\[data-theme='([\w-]+)'\]\s*\{([^}]+)\}/g)) {
  palettes.set(m[1], { ...defaults, ...parseTokens(m[2]) })
}
const themeSource = readFileSync(resolve(here, '../src/lib/theme.ts'), 'utf8')
const presetIds = [...themeSource.matchAll(/id:\s*'([\w-]+)'/g)].map((m) => m[1])
if (!presetIds.length || presetIds.some((id) => !palettes.has(id))) {
  throw new Error('Every theme preset needs a palette in theme.css')
}

const srgbToLinear = (c) => {
  const s = c / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}
const luminance = (hex) => {
  const n = parseInt(hex.slice(1), 16)
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
}
// Chart shades are blends of two theme colours, so blend them here the way browsers do.
const toLms = (hex) => {
  const n = parseInt(hex.slice(1), 16)
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(srgbToLinear)
  return [
    0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b,
    0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
    0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b,
  ].map(Math.cbrt)
}
const blend = (top, share, under) => {
  const back = toLms(under)
  const [l, m, s] = toLms(top).map((v, i) => (v * share + back[i] * (1 - share)) ** 3)
  const channels = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => {
    const c = Math.min(1, Math.max(0, v))
    const encoded = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
    return Math.round(encoded * 255)
      .toString(16)
      .padStart(2, '0')
  })
  return '#' + channels.join('')
}
const parseBlends = (block) =>
  [
    ...block.matchAll(
      /--((?:heat|chart)-[\w-]+):\s*color-mix\(in oklab, var\(--color-([\w-]+)\) (\d+)%, var\(--color-([\w-]+)\)\)/g,
    ),
  ].map(([, name, top, share, under]) => [name, top, share / 100, under])
const sharedBlends = parseBlends(css.match(/:root,\s*\[data-theme\]\s*\{([^}]+)\}/)?.[1] ?? '')
const themeBlends = new Map()
for (const m of css.matchAll(/((?:\[data-theme='[\w-]+'\],?\s*)+)\{([^}]+)\}/g)) {
  for (const [, name] of m[1].matchAll(/'([\w-]+)'/g)) {
    themeBlends.set(name, [...(themeBlends.get(name) ?? []), ...parseBlends(m[2])])
  }
}
for (const [name, tokens] of palettes) {
  for (const [shade, top, share, under] of [...sharedBlends, ...(themeBlends.get(name) ?? [])]) {
    tokens[shade] = blend(tokens[top], share, tokens[under])
  }
}

const ratio = (fg, bg) => {
  const [a, b] = [luminance(fg) + 0.05, luminance(bg) + 0.05]
  return Math.max(a, b) / Math.min(a, b)
}

const AA = 4.5 // normal-size text
const GRAPHIC = 3 // bars and other shapes
const surfaces = ['base', 'surface', 'raised']
// text roles that must be readable on every surface
const textRoles = [
  'ink',
  'ink-soft',
  'ink-mute',
  'accent',
  'pos',
  'neg',
  'warn',
  'needs',
  'savings',
  'wants',
]

const checks = []
for (const fg of textRoles) {
  for (const bg of surfaces) checks.push([fg, bg, AA])
}
// button text sits on the accent fill, not a surface
checks.push(['on-accent', 'accent', AA])
// day numbers on the spending calendar
for (const shade of ['heat-1', 'heat-2', 'heat-back']) checks.push(['ink', shade, AA])
for (const shade of ['heat-3', 'heat-4']) checks.push(['on-accent', shade, AA])
// the paler part of a month's bar
checks.push(['chart-rest', 'base', GRAPHIC])

let failures = 0
console.log('\n  theme preset contrast (AA = 4.5:1 for text, 3:1 for graphics)\n')
for (const [name, tokens] of palettes) {
  let worst = Infinity
  let worstGraphic = Infinity
  let paletteFailures = 0
  const paletteChecks = tokens.highlight
    ? [...checks, ...textRoles.map((role) => [role, 'highlight', AA])]
    : checks
  for (const [fg, bg, min] of paletteChecks) {
    if (!tokens[fg] || !tokens[bg]) {
      console.log(`  ✗ ${name}: ${fg} on ${bg} — token missing from theme.css`)
      paletteFailures++
      continue
    }
    const r = ratio(tokens[fg], tokens[bg])
    if (min === AA) worst = Math.min(worst, r)
    else worstGraphic = Math.min(worstGraphic, r)
    if (r < min) {
      paletteFailures++
      console.log(`  ✗ ${name}: ${fg} on ${bg} ${r.toFixed(2)} : 1`)
    }
  }
  failures += paletteFailures
  console.log(
    `  ${paletteFailures ? '✗' : '✓'} ${name.padEnd(10)} ${paletteChecks.length} pairings, lowest text ${worst.toFixed(2)} : 1, lowest graphic ${worstGraphic.toFixed(2)} : 1`,
  )
}

console.log('')
if (failures > 0) {
  console.error(`  ${failures} pairing(s) below AA — fix theme.css before shipping.\n`)
  process.exit(1)
}
console.log('  all pairings clear AA ✓\n')
