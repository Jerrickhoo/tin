# Tin · Milestones 1 and 2 handoff

19 December 2026 · Live since 21 December 2026 · [Original prompt](milestones-1-2-prompt.md)

**Both milestones are released.** Migrations 015, 016 and 017 were installed on production on 21 December 2026, and `main` was updated right after, in `516de1f`. Most of this page was written before that, as a record of the work and its tests.

## Where to start

- Open `C:\Codes\Finance App`, branch `revamp`. The work is in the commit that added this file. Its diff against `9e4ad9a` mixes three things: work from before the audit, the first repair and this session. Keep all of it, including migrations 015–017.
- The original evidence is in `C:\Users\user\Documents\Tin-Audit-20261219\`. Its `lab\` folder is the pre-repair snapshot. Keep it read-only.
- Use fake accounts and disposable databases only. Leave real records, credentials and linked projects alone.

## Status by finding

**Tested** means a check ran and passed. **Read only** means the code was inspected and nothing exercised it.

### Milestone 1

| Finding                      | Status         | Tested                                                                                                                                                                                                                                                                                                                                                                                                                                     | Not tested, or still limited                                                                                                                                                                                                                                  |
| ---------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01, F19 · Account isolation | Passes locally | A version 4 store with two offline ₱100 purchases survives session expiry, a switch to B, a restart and a return to A. Each ID is sent once, in order. MFA exit, two tabs, and an owner change in one tab while another stays open. Wallet target, week start, entry defaults and backup date follow the account. Theme settings stay with the device. A store with no owner stays closed, is never sent, and Settings now says it exists. | A failed or blocked browser database upgrade has only a mocked boot test. Reminders and opening prompts use the same per-account keys, but were only read. The notice about unowned records has no export, because any signed-in person could then read them. |
| F02 · Reset                  | Passes locally | Two browser profiles and a second tab. Reset before a push, during a push, between pull pages, with the reply lost, with the connection lost, with the browser killed, and after booting offline. Stale writes are refused with `PT409`, drafts move to recovery, and a retry does not reset twice.                                                                                                                                        | A stale week-start preference is still accepted after a reset. It is not money.                                                                                                                                                                               |
| F28 · Release checks         | Guards pass    | 9 guard tests. Migrations 001–014 then 015–017 on PostgreSQL 18, with an upgraded account, private helpers and the generation table.                                                                                                                                                                                                                                                                                                       | `prepare-p8-release.mjs` includes 015–017, the seven capabilities and the generation table. This was read only, because running it needs the live project.                                                                                                    |

### Milestone 2

| Finding                                           | Status         | Tested                                                                                                                                                                                                                                                                                                                                                              | Not tested, or still limited                                                                                                                                                                                                                       |
| ------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F20 · Rejected operations                         | Passes locally | Goal, reserve, purchase and return roll back together while an unrelated expense is sent once, including after a lost reply and restart. Income, debts, repayments, voids, restores, goals, budgets, bills and month changes can be rebuilt from History. Rebuilding twice, or after a crash, records once.                                                         | Corrections, balance checks and backup restores open their own screen instead. An amount cannot be edited inside a draft. The rollback is one database transaction, so a crash inside it was read only. The message still shows the database code. |
| F15–F17 · Backup and restore                      | Passes locally | Canceled downloads on Home and Settings are called requests. Versions 1–5, a debt-only file, a goal-only merge, newer voids, changed amounts and remapped IDs with later activity kept.                                                                                                                                                                             | The server refuses a restore above 10,000 rows. Tin does not warn first.                                                                                                                                                                           |
| F03, F04, F10, F21 · Dates, amounts, failed reads | Passes locally | ₱45 at 09:00 on Home, History, Insights and Calendar. Noon and midnight without a reload. ₱30,000 split once and ₱10,000 held for next month. Failed first loads and refreshes on nine screens, with every figure returning. Malformed amounts by keyboard and keypad.                                                                                              | Budget opens an envelope before showing its money. Reconciliation at 09:00 was not driven in the browser.                                                                                                                                          |
| F05, F06, F22 · Corrections                       | Passes locally | ₱2,000 corrected to ₱200 in both directions. A ₱300 refund cannot return after the purchase becomes ₱200. ₱600 to ₱500 previews ₱400 to ₱500 Online.                                                                                                                                                                                                                | Correcting a loan still means voiding it and adding a new one.                                                                                                                                                                                     |
| F07–F09, F18 · Spending and returns               | Passes locally | Home, Insights, Budget and Goals show the same ₱250 gap. Two ₱300 bills never claim the same peso. Untagged money stays visible. ₱650 and ₱800 warnings, three fast taps post once, and the warning uses money spent on another device a moment earlier. Full, partial, voided, other-envelope and closed-goal returns. A reimbursement does not count as a return. | None known locally.                                                                                                                                                                                                                                |
| F11–F14 · Statements                              | Passes locally | Same reference from two providers, repeated fares, overlapping files, interrupted batches and both sides of a transfer. A ₱5,000 withdrawal and ₱300 refund change cash by ₱300 and earnings by zero. Rows whose sign and type disagree now ask "Was this money in or out?"                                                                                         | Comparing and correcting old imports is still done by hand.                                                                                                                                                                                        |
| F26 · Recurring posting                           | Passes locally | Refused push, failed date update, lost reply, restart, two devices together, the 31st in short months, and a deliberate void. Each due date has one group, none skipped or brought back.                                                                                                                                                                            | Run against the local server, not hosted Supabase.                                                                                                                                                                                                 |

F23, F24, F25, F27 and F29 were left for [milestone 3](milestone-3-handoff.md).

## Bugs found and fixed in this session

1. A reset during a pull left the other device on "Sync stuck".
2. A lost reset reply left the account without envelopes until a reload.
3. Setup cut off between envelopes and categories never recovered.
4. Two open tabs each sent the same queue. The server removed the duplicates, so no money doubled.
5. The keypad could not delete a malformed amount.
6. A repayment against a debt from a rejected restore was still sent.
7. Two devices posting the same bill left false "rejected" drafts.
8. A refused automatic posting was announced as posted, with raw server text.
9. Most rejected drafts could only be read as JSON.
10. A backup blocked by a conflict told people to create envelopes.

## Files changed in this session

- **Sync, reset, accounts:** `src/db/{sync,reset,seed,dexie,remote}.ts`, `src/lib/{account-reset,errors}.ts`
- **Recurring:** `src/db/recurring.ts`
- **Draft rebuild, new:** `src/db/draft.ts`, `src/lib/draft-summary.ts`, `src/features/entries/DraftReview.tsx`, used by `History.tsx`
- **Statements, keypad, Settings:** `src/lib/{import-parse,keypad}.ts`, `src/features/import/ImportStatement.tsx`, `src/features/settings/Settings.tsx`
- **New tests:** `src/db/{acceptance,recurring-server,reset,seed}.test.ts`, `src/features/import/ImportStatement.test.tsx`
- **Extended tests:** `src/db/{sync-loop,owner-lifecycle,financial-remote,recurring-catchup}.test.ts`, `src/lib/{account-reset,keypad,import-parse,restore}.test.ts`, `History.test.tsx`, `Settings.test.tsx`
- **Local lab, new:** `scripts/lab/`

Two existing tests had their setup changed, not their expected money. `recurring-catchup` now empties its queue when it pretends to sync, and `financial-remote` answers the new duplicate lookup. One History test no longer opens a section that was removed. No migration or existing script changed.

## Results

| Check                                                | Result                                                                    |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| Source tests                                         | 1,010 passed in 86 files. 5 skipped, because they need the lab server     |
| Same client on real PostgreSQL                       | 35 passed                                                                 |
| Disposable SQL                                       | 214 assertions passed                                                     |
| Release guards                                       | 9 passed                                                                  |
| Types, lint, colour tokens, contrast, isolated build | Passed                                                                    |
| Independent journal                                  | 20 checkpoints, 520 values, byte-identical to the original `expected.csv` |
| Migration and reset race                             | 8 passed                                                                  |
| Milestone 1 in the browser                           | 38 passed. 841 requests, none under the wrong account                     |
| Milestone 2 in the browser                           | 73 passed                                                                 |

The final run confirmed that the source did not change while it ran. In that run the new `bills` scenario stopped on a mistake in its own setup. It was corrected and rerun alone against the same app build, and its 5 checks passed. The other 68 passed in the full run.

Three acceptance cases return early on the lab server because they fake a refusal or a local change: the preview-to-save change and the two rollback cases. They are proven locally only. The `drafts` browser scenario covers a real server refusal.

## Run the checks again

From the project root in PowerShell:

```powershell
$env:VITE_SUPABASE_URL = 'http://127.0.0.1:46582'
$env:VITE_SUPABASE_ANON_KEY = 'offline-synthetic'
npx.cmd --offline vitest run src/ --maxWorkers=4
npm.cmd run check:guards
npm.cmd run check:sql
npm.cmd run check:tokens
npm.cmd run check:contrast
npx.cmd --offline tsc --noEmit -p tsconfig.app.json
npm.cmd run lint

node scripts/lab/migrations.mjs     # migrations and the reset race
node scripts/lab/server-tests.mjs   # acceptance and recurring tests on PostgreSQL
node scripts/lab/reset.mjs          # milestone 1 in the browser
node scripts/lab/screens.mjs        # milestone 2 in the browser
node scripts/lab/release.mjs        # the release script, with made-up accounts
node scripts/lab/upgrade.mjs        # from the live version to this one, in the browser
```

- The lab starts its own PostgreSQL on 127.0.0.1, builds the app with fake settings, refuses any bundle that names a hosted project, and deletes its database when it ends.
- It needs PostgreSQL 18, Microsoft Edge, `pg` and `playwright-core`. The last two are not project dependencies. The lab uses copies that npx saved, or the folder in `TIN_LAB_MODULES`. Set `TIN_LAB_POSTGRES` if PostgreSQL is not installed through scoop.
- Add `--staging` to `migrations`, `server-tests`, `reset` or `upgrade` to run the same checks on the staging project. They create their own throwaway accounts and remove them after a pass. A failed run keeps them as evidence. This needs its own go-ahead.
- Run the browser files one at a time, with nothing else heavy running. Add scenario names to run only those, for example `node scripts/lab/screens.mjs bills`.
- The `bills` scenario uses the last two days of the current month, so expect it to need new dates at month end.

For the independent journal, make a new empty folder with a `lab` subfolder. Copy in `src`, `scripts`, `supabase`, `public`, `index.html`, the package file and the TypeScript and Vite configs, and make `node_modules` available. Copy the original `probes/audit.test.ts` into `lab/src`, run `npx.cmd --offline vitest run src/audit.test.ts` from `lab`, then compare `observed.csv` with the original `expected.csv`. Never run it inside the project or the evidence folder.

## Before any release

This was the list before the release on 21 December 2026. No phone test is recorded yet for items 2 and 3.

1. **Hosted Supabase.** Tested on staging on 20 December 2026. See [Staging results](#staging-results). The authenticator code screen was only tested locally.
2. **The installed app on a real phone.** Only Microsoft Edge on Windows was used.
3. **Upgrading from the deployed build.** Tested in Microsoft Edge, locally and on staging, with the live version built from `main`. Not yet tested with an installed app on a phone.
4. **Order.** Done on 21 December 2026. Production had none of the three, so 015, 016 and 017 were installed in that order, before this version went live.
5. **A release script for these migrations.** Written, tested locally, then run on staging on 20 December 2026 and on production on 21 December 2026. It installed all three each time, and its verify step passed. See [Install the migrations](#install-the-migrations). Do not use `supabase db push --include-all`: 005 and 006 were installed by hand and are missing from production's migration history, so it could run them again.
6. **Merge `main` first.** Done on 20 December 2026, including the Vite 8.3.7 security patch. All checks were rerun on the merged code and passed.
7. **Authorization.** Staging, migrations and deployment each need a separate go-ahead.

Stop on any money mismatch and keep the ledger, queue and evidence. Do not clear local storage to fix a failed test on a real device. Do not remove generation checks to accommodate old clients.

## Install the migrations

**Staging and production both have them, so there is nothing left to run.** The steps are kept as a record.

`scripts/release-015-017.mjs` installs whichever of 015, 016 and 017 are missing. Each target needs its own go-ahead. Do staging first, then repeat with `production` in place of `staging`:

```powershell
node scripts/release-015-017.mjs prepare staging
node scripts/release-015-017.mjs apply staging --backup=<code from prepare>
node scripts/release-015-017.mjs verify staging
```

1. **Prepare** only reads. It finds what is installed, saves a private backup in `output/review`, restores that backup on this computer and rehearses the install there.
2. **Apply** installs in one transaction. It stops and undoes everything if the data changed after the backup, or if a migration changes an existing row or table, breaks an account's money checks or leaves permissions wrong.
3. **Verify** only reads. It compares the installed code with the rehearsal and the data with the backup, and checks that each account sees only its own rows. For production, it also checks what the website can reach.

- Do not use Tin between prepare and verify. A change before apply makes it refuse, and a change after it makes verify report a difference.
- If apply says the result is unknown, do not run it again. Run verify.
- Prepare refuses if the history and the database disagree, if there is an unknown table, or if server code was edited by hand. Find out why before going further.
- Keep the backup. It holds private money data, so never commit or share it. There is no automatic restore: the script only proves that the backup can be restored.
- Deploy soon after production passes verify, and do not reset an account in between. The old app could not save after a reset until it was refreshed.
- The local tests use a stand-in for the Supabase tool. The real tool worked on staging and production. The website check only runs on production.

## Staging results

Run on 20 December 2026 on the hosted staging project, after installing 015 to 017 there.

| Check                                              | Result                           |
| -------------------------------------------------- | -------------------------------- |
| Reset race, refused saves and account separation   | 7 passed                         |
| Resets in the browser                              | 35 passed                        |
| Same client on hosted Supabase, recurring bills    | 37 passed                        |
| Upgrade from the live version with waiting changes | 16 passed, after one test change |
| Original staging data compared with the backup     | Identical after all the tests    |

**The live version can need a second open.** The first upgrade run failed one check because the page was still on the live version. The browser had downloaded and activated the update, but the page missed the signal to reload. In a local repeat this happened in 11 of 50 tries, and every one was fixed by opening the app again. No money was wrong: the save that was interrupted landed once. The test allows one more open for the live version. After the first deploy, close and reopen Tin if the old version still shows.

**Later updates check for this themselves.** `public/app-update.js` loads before the app. If the page differs from the newest version saved on the device, or a file of the page is missing, it loads the page again, at most once per version. Updating this version to a later one, the first open missed the update in 17 of 24 tries before the fix and in 1 of 159 after it. The page whose files had been removed stayed blank before the fix and recovered after it.

One case remains. When the app is opened exactly as an update finishes installing, Edge leaves the update waiting for about 30 seconds. The old version works in the meantime, then the page reloads into the new one by itself. In plain Edge this took 31 seconds in all 10 forced tries. Under the test tool it can wait longer, because the debugger turns that limit off.
