import { useSyncExternalStore } from 'react'
import { hasUnreadPatchNotes, subscribePatchNotes } from '../../lib/patch-notes'
import { MenuRow } from '../settings/MenuRow'

/** The Settings row for patch notes. It says "New" until they are read. */
export function PatchNotesRow() {
  const unread = useSyncExternalStore(subscribePatchNotes, hasUnreadPatchNotes, () => false)
  return (
    <MenuRow
      to="/patch-notes"
      icon="notes"
      title="Patch notes"
      value={unread ? 'New' : undefined}
      highlight
    />
  )
}
