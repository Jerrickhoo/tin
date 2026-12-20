// Where the local lab finds its tools and puts its output.
// Nothing here reads project settings or reaches a hosted service.
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = fileURLToPath(new URL('../..', import.meta.url))
  .replaceAll('\\', '/')
  .replace(/\/$/, '')
export const OUT = (process.env.TIN_LAB_OUT ?? join(tmpdir(), 'tin-lab')).replaceAll('\\', '/')
mkdirSync(OUT, { recursive: true })

/** PostgreSQL 18 programs. Set TIN_LAB_POSTGRES to its bin folder if needed. */
export const POSTGRES =
  process.env.TIN_LAB_POSTGRES ?? join(homedir(), 'scoop/apps/postgresql/current/bin')

/** Find a package in TIN_LAB_MODULES, or in a copy npx already saved. */
export function toolPath(name) {
  const cache = join(process.env.LOCALAPPDATA ?? homedir(), 'npm-cache/_npx')
  const folders = process.env.TIN_LAB_MODULES
    ? [process.env.TIN_LAB_MODULES]
    : existsSync(cache)
      ? readdirSync(cache).map((id) => join(cache, id, 'node_modules'))
      : []
  const found = folders
    .map((dir) => join(dir, name, 'package.json'))
    .find((file) => existsSync(file))
  if (!found)
    throw new Error(
      `The lab needs ${name}. Set TIN_LAB_MODULES to a node_modules folder that has it.`,
    )
  return createRequire(found).resolve(name)
}
/** Load that package. */
export const tool = (name) => createRequire(import.meta.url)(toolPath(name))
