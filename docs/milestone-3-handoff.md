# Tin · Milestone 3 handoff

20 December 2026 · Live since 21 December 2026 · [Milestones 1 and 2](milestones-1-2-handoff.md)

Milestone 3 is the five findings left over from the repair plan (`Tin-repair-plan.md` in the audit folder): F23, F24, F25, F27 and F29. No document defined it, so this scope is an assumption. F26 was finished in milestone 2.

**There is no new migration.** The server rules needed for F25 were already there. This version does need 015, 016 and 017 from milestones 1 and 2. They were installed on production on 21 December 2026, before it went live.

## What changed

| Finding                       | Before                                                                                                        | Now                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F23 · History                 | Income included refunds and loans. An envelope filter counted the whole salary. The daily figure had no name. | Filters are Income, Purchases, Returns, Loans and repayments, Transfers and Adjustments. Needs shows its ₱21,000 share beside the full ₱30,000, and totals count only the share. The daily figure is called "Earned less spent". |
| F24 · Subscription periods    | A January stop showed as stopped in December. "This month" mixed due dates with payment dates.                | Status and price are the ones in force now, with the next change beside them. "Bills due this month" and "Paid out this month" are separate.                                                                                     |
| F25 · Stopping a subscription | Cancel tracking wiped every unpaid bill and released its money.                                               | "Stop renewals" ends future bills only. Every unpaid bill is listed and stays due unless it is ticked as no longer owed.                                                                                                         |
| F27 · Opening balances        | One account per save, so a split wallet needed two entries.                                                   | Cash, Online and an optional "Not sure" amount are reviewed together and saved as one entry. A second visit asks whether to correct a balance or add money.                                                                      |
| F29 · Pace on Home            | Hidden for envelopes named Wants or Savings, in English.                                                      | Follows the envelope, not its name. "Show pace" and "Hide pace" are in the envelope's details.                                                                                                                                   |

## Decisions to know about

- **Pause and Cancel tracking became one action.** Pausing already kept unpaid bills on the device and the server, so "Stop renewals" saves the same `paused` record. That is why nothing new is needed on the server. A stopped plan can be restarted.
- **Old cancellations are untouched.** Plans canceled earlier stay canceled and their bills stay cleared. Canceled appears as a filter only when such a plan exists.
- **Paid out is money that left.** It includes fees and ignores voided payments. It does not subtract refunds.
- **Pace defaults to the first envelope only.** Tin creates three envelopes in a fixed order and never reorders them, so each device agrees.

## Limits

- The pace choice is saved on one device and is cleared by signing out.
- Someone who renamed Wants or Savings before this update will see their pace line disappear once. "Show pace" brings it back.
- Opening balances cannot be edited in place. Correct one with a balance check, or void it in History and record it again.
- A category filter still counts the whole entry. Purchases have one category, so this matters only for old split entries.
- Hosted Supabase, an installed app on a phone and an upgrade from the deployed build are still untested.

## Files

- **Calculations:** `src/lib/{ledger-filter,subscriptions,local-keys,money-type}.ts`, `src/lib/pace-preference.ts` (new), `src/db/entries.ts`
- **Screens:** `History.tsx`, `OpeningBalancesSheet.tsx`, `Subscriptions.tsx`, `Upcoming.tsx`, `Home.tsx`, `Settings.tsx`
- **Tests:** the matching test files, `OpeningBalancesSheet.test.tsx` (new), `src/db/acceptance.test.ts`, `scripts/check-schedules-sql.mjs`, and the `meaning`, `stopping`, `opening` and `rename` scenarios in `scripts/lab/screens.mjs`

Existing tests changed only where a label or filter name changed on purpose. No expected money changed.

## Results

| Check                                         | Result                                                                |
| --------------------------------------------- | --------------------------------------------------------------------- |
| Source tests                                  | 1,028 passed in 87 files. 5 skipped, because they need the lab server |
| Same client on real PostgreSQL                | 37 passed                                                             |
| Disposable SQL                                | 217 assertions passed                                                 |
| Types, lint, tokens, contrast, release guards | Passed                                                                |
| Independent journal                           | 520 values, byte-identical to the original `expected.csv`             |
| Migration and reset race                      | 8 passed                                                              |
| Browser, `screens.mjs`                        | 92 passed. 19 are new, and most of those ran on a 320 pixel screen    |
| Browser, `reset.mjs`                          | 38 passed. 825 requests, none under the wrong account                 |

In the final run one new source test read the screen before it refreshed. Only that test was corrected. The full source suite was then rerun and passed, and the test's file passed 8 more times under load. No app code changed after the final run.

Run the checks with the commands in the [milestones 1 and 2 handoff](milestones-1-2-handoff.md#run-the-checks-again). For the new browser checks only: `node scripts/lab/screens.mjs meaning stopping opening rename`.
