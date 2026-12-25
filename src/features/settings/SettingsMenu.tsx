import { useSyncExternalStore, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Chevron } from '../../components/Chevron'
import { PatchNotesRow } from '../updates/PatchNotesRow'
import { getTheme, subscribeTheme, THEME_PRESETS } from '../../lib/theme'
import { MenuRow } from './MenuRow'

function MenuGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-sm text-ink-mute">{title}</h2>
      <ul className="card py-1">{children}</ul>
    </section>
  )
}

/** The first Settings screen: one row for each page, with its current value. */
export function SettingsMenu({
  remindersOn,
  backup,
}: {
  remindersOn: boolean
  backup: { text: string; due: boolean }
}) {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme)

  return (
    <>
      <MenuGroup title="Money">
        {/* Phones already have Budget in the bottom bar. */}
        <MenuRow className="max-md:hidden" to="/budget" icon="budget" title="Budget planning" />
        <MenuRow to="/envelopes" icon="envelope" title="Envelopes & categories" />
        <MenuRow to="/goals" icon="goal" title="Goals & allocations" />
        <MenuRow to="/recurring" icon="calendar" title="Upcoming" />
        <MenuRow to="/settings/balances" icon="cash" title="Balances" />
      </MenuGroup>

      <MenuGroup title="App">
        <MenuRow
          to="/settings/appearance"
          icon="theme"
          title="Appearance"
          value={THEME_PRESETS.find((preset) => preset.id === theme)?.name}
        />
        <MenuRow
          to="/settings/reminders"
          icon="bell"
          title="Reminders & week start"
          value={remindersOn ? 'On' : 'Off'}
        />
        <PatchNotesRow />
        <MenuRow to="/split" icon="split" title="70/20/10 guide" />
      </MenuGroup>

      <MenuGroup title="Data & account">
        <MenuRow
          to="/settings/data"
          icon="backup"
          title="Backup & restore"
          value={backup.text}
          highlight={backup.due}
        />
        <MenuRow to="/import" icon="import" title="Import a statement" />
        <MenuRow to="/settings/account" icon="account" title="Login & security" />
      </MenuGroup>
    </>
  )
}

/** One Settings page: a way back, a title, then its cards. */
export function SettingsPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <header>
        <Link
          to="/settings"
          className="-ml-1 inline-flex min-h-11 items-center gap-1 text-sm text-accent"
        >
          <Chevron to="left" />
          Settings
        </Link>
        <h1 className="font-display text-[1rem] text-ink">{title}</h1>
      </header>
      {children}
    </>
  )
}
