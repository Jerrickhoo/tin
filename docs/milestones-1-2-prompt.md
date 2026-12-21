# Continue Tin milestones 1 and 2

Copy the prompt below into a new Codex session opened in `C:\Codes\Finance App`.

---

Continue implementing and verifying milestones 1 and 2 of the Tin financial correctness repair. Read `docs/milestones-1-2-handoff.md` first. If available, use `C:\Users\user\Documents\Tin-Audit-20261219\Tin-repair-plan.md` and `Tin-audit.html` for the original findings and acceptance cases. The audit folder's `lab` is a read-only pre-repair snapshot. Work in the current project.

Inspect `git status --short` and the relevant files before editing. Preserve all existing tracked and untracked work, including migrations 015–017. There are uncommitted changes from before the audit and from the repair. Keep progressing through implementation and testing without stopping after a plan.

1. **Finish milestone 1 first.** Prove F01, F19, F02 and F28 using synthetic accounts, two isolated browser profiles and two tabs. Start with an offline expense on device B, reset on A, then reconnect B. Test a reset during a push, a paginated pull and a lost reset acknowledgement. Verify owner isolation, recovery export, generation headers, server rejection of stale writes and safe retry. Fix any failure before moving on.
2. **Finish milestone 2.** Follow the open checks in the handoff for F20, F15–F17, F03–F04, F10, F21, F05–F06, F22, F07–F09, F18 and F11–F14. Include F26 because the recurring cursor risk was reproduced. Add focused regression tests for each gap. Keep F23–F25, F27 and F29 separate unless a dependency blocks these milestones.
3. **Reconcile the results.** Run the source-only suite, release guards, disposable SQL, TypeScript, lint, isolated build and independent journal as described in the handoff. Compare all 520 monetary values with the original expected CSV. Preserve the evidence and investigate any discrepancy without changing the expected results to force a pass.
4. **Update the handoff.** Record each finding's status, changed files, reproducible checks and remaining limitations. Distinguish tested behavior from code inspection. Finish with a concise report of what passed, what remains open and any release blockers.

Use synthetic data and disposable local services only. Do not read credentials, access live accounts, run staging or production probes, deploy, push, apply migrations to shared databases or discard existing user data. If a check is blocked, document exactly why and continue the other authorized local work.
