// A tab keeps its own generation until it has reconciled with the server.
export interface LedgerSession {
  owner: string
  generation: number
}
export let ledgerSession: LedgerSession | undefined
export function bindLedger(session?: LedgerSession) {
  ledgerSession = session
}

export function checkLedgerSession(expected: LedgerSession | undefined) {
  if (expected !== ledgerSession)
    throw new Error('Account or ledger changed. Reopen the entry before saving.')
}
