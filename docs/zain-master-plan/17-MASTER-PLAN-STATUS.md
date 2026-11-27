# 17 — Master Plan Status (canonical)

```text
UPDATED  = 2026-11-08 (history; live state in §4 and work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md)
VERDICT  = CONDITIONALLY READY (00 §8)
RULE     = every line below cites evidence; no percentages
```

> **Note:** §§1–3 reflect 2026-11-08; current state is in §4 and `work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md`.

## 1. Planning tracks

| Track                                 | State                                                                                                                 | Evidence                                             |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Repository audit                      | DONE                                                                                                                  | 01 (code, CI, PRs, branches, history reconciliation) |
| Competitor research (delta to V3 R10) | DONE, with stated limits                                                                                              | 03 §0, §5                                            |
| Source verification (licenses, pins)  | 42 sources: 20 VERIFIED (LICENSE re-read), 13 RECORDED_V3, 4 PROPRIETARY, 3 UNVERIFIED, 1 UNRESOLVED, 1 founder-owned | registry/zain-source-registry.csv                    |
| Architecture readiness                | DONE (ADR-001 confirmed; ADR-Z01..Z07)                                                                                | 05                                                   |
| Design readiness                      | Proposal only; Z-17 finalizes tokens with contrast proofs                                                             | 08 §3                                                |
| Task contracts                        | DONE for Z-01..Z-34; V3 contracts mirrored and drift-checked                                                          | 11; `zmp.py check`                                   |
| Registries and validator              | DONE_UNREVIEWED (Z-05)                                                                                                | 15                                                   |
| Independent reviews                   | 4 EGM passes, 80 findings: 72 fixed, 3 partial, 3 decisions, 2 rejected with reasons                                  | 14                                                   |
| Founder decisions                     | DONE: DEC-01..DEC-16 decided 2026-11-08 (Z-25, unreviewed)                                                            | 13 §2                                                |

## 2. Gates (state on 2026-11-08)

| Gate            | State                                                                                                                             | Evidence      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| GATE-PLAN-01    | MET in substance (exit 0), recorded NOT_MET until Z-05 review                                                                     | 15 §1         |
| GATE-PLAN-02    | MET in substance (35/35), recorded NOT_MET until Z-05 review                                                                      | 15 §2         |
| GATE-PRIV-03    | MET in substance (0 live credentials; DEC-16 accepted), recorded NOT_MET until Z-03 review                                        | 18            |
| GATE-PRIV-01    | NOT_APPLICABLE: the founder made both repositories public again at 01:31Z (DEC-02 reversed)                                       | Z-01 evidence |
| GATE-REV-01     | NOT MET: route authorized (DEC-01: founder T2 sign-off, OCR on ChatGPT as advisory); Z-06 dry run pending                         | 06 §3, 14     |
| GATE-RES-01     | NOT MET (D:, chosen by DEC-12, has 15 GB free; needs at least 30 GB)                                                              | 09 §1         |
| GATE-TOOL-01    | MET in substance (build shell: Node v26.12.1, pnpm 12.14.0; MSVC, SDK, Rust recorded), recorded NOT_MET until Z-07 and Z-08 close | 15 §4         |
| All other gates | NOT MET (no build exists)                                                                                                         | —             |

## 3. Blockers

| Blocker                                                                    | Dependency                                                                                        | Owner           |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------- |
| Reviewer route qualification: OCR on the ChatGPT login, one dry-run review | Z-06                                                                                              | Founder + agent |
| Disk capacity (was D: 15 GB)                                               | Z-07 DONE_UNREVIEWED — D: ~90.7 GB free on 2026-11-21                                             | —               |
| Isolated account, provider route                                           | Z-09 **BLOCKED_PENDING_FOUNDER_ADMIN** (runbook in work/Z09_ISOLATED_ACCOUNT_2026-11-21.md); Z-10 | Founder         |

## 4. Session handoff log

**2026-11-27, Phase E IRP-1 qualification (`work/REVIEW_F10`, `REVIEW_C00`, `REVIEW_F13`, `REVIEW_CLUSTER-A..D_2026-11-27.md`).** Audited all `DONE_UNREVIEWED` tasks (plus `C-00`) across priority tasks and Clusters A–D (`Z-06` `SUPERSEDED` by `DEC-18` IRP-1; `C-01` reverted to `IN_PROGRESS` at `81564729`):

- **Promoted to `DONE` (`7`):** `C-00` (`work/REVIEW_C00_2026-11-27.md`, conditional weaker claims recorded), `F-10` (`work/REVIEW_F10_2026-11-27.md`, sidecar packaging + live `zain-core.exe` probe verified; `C-06`/`F-18` routed downstream), `F-13` (`work/REVIEW_F13_2026-11-27.md` + `work/COVERAGE_2026-11-27.md`, live `S1–S8` classification), `Z-03` (`work/REVIEW_CLUSTER-A_2026-11-27.md`, repo/comment scan + `DEC-16` verified; `P7` profile email open), `Z-04` (`work/REVIEW_CLUSTER-A_2026-11-27.md`, `34/34` tags / `12` closed PRs verified), `Z-24` (`work/REVIEW_CLUSTER-B_2026-11-27.md`, Win11 Home `B-01` amendment verified; isolated run pending `Z-09`), and `Z-25` (`work/REVIEW_CLUSTER-B_2026-11-27.md`, Cycle 1 delta fixed stale `"all as recommended"` & `blockers`).
- **Retained at `DONE_UNREVIEWED` with IRP-1 `FAIL` (`11`):**
  - Cluster A (`work/REVIEW_CLUSTER-A_2026-11-27.md`): `Z-05` (`test_zmp_mutations.py` crashes at Case 19 + fails Cases 20/28, falsifying `15 §2`), `Z-07` (missing `D:` largest-dirs report, Q-01 disk/RAM output & Q-04 peak replacement; Q-04 started at `3.99 GB` RAM without `RESOURCE_BLOCKED`), `Z-08` (own pins/SHAs pass, but `DONE` blocked until prerequisite `Z-07` closes).
  - Cluster B (`work/REVIEW_CLUSTER-B_2026-11-27.md`): `Z-14` (undisclosed second `Zain.exe` SHA-256 `D2D66AAD...` across probe CSVs + `refreshDiffPanel` sleeps `500 ms` before `t0`), `Z-18` (`19 §4:66` false branch/SHA claim, `19 §2:41` `3` vs `739` dangling `git fsck` objects, missing verbatim transcript excerpts).
  - Cluster C (`work/REVIEW_CLUSTER-C_2026-11-27.md`): `Z-30` (missing replay fixture SHA-256s + `J01 consec1..3` rebuild claim contradicted), `Z-31` (`GitWorkflowService.ts:479` `3` `tsc` errors, missing `checkpointRef` deletes worktree files via `allowNonZeroExit: true`, negative outside-hunk tests never prove production `rejectCheckpointSelection` confinement).
  - Cluster D (`work/REVIEW_CLUSTER-D_2026-11-27.md`): `Q-01` (`NOTICE` `pingdotgg/zain` rename bleed, squashed `062c3668` import/rename, missing `Build Learning`), `Q-02` (`stripDonorAmbientEnv` test-only, `T3` symbols in `DesktopCliCommand`/`DesktopBackendPool`/`binCli`, `FWB-02..04` incomplete, missing `Build Learning`), `Q-03` (Claude SDK shipped via `claudeHistoryWorker` despite overlay claim, web/mobile/scripts `publicConfig` missing `ZAIN_ALLOW_CLOUD_PUBLIC_CONFIG`, CSP `challenges.cloudflare.com` + `DesktopClerk` `Option.none` bug, `EGR-02` unrun, missing `Build Learning`), `Q-04` (excluded `@anthropic-ai/claude-agent-sdk`, LGPL-3.0 `heic-to@1.5.2`, `@clerk/*`, and `relayTracing` ship in `server.asar`/`dist`; Windows CLI SEA omitted; `.task-cache.json` + excluded SDK build staging remain; missing `CI-02`/`PKG-01`/`PKG-02`/`LIC-02`/`Build Learning`), `Q-05` (missing build/install/disk/RAM metrics + `Build Learning`), `Q-06` (`DesktopClerk` `Option.none` bug, `smoke-fwb01` pre-creates worktree via external `git`, missing `Build Learning`).
- **Distribution hold:** NSIS `31DE1055…` and installed `D:\zain-build\smoke-install` are **NOT distributable** (founder-local use only until `F-02`, `F-20`, `F-06`, and `F-05` land and `PKG-01`, `LIC-02`, and `EGR-02` pass; `.task-cache.json` is tracked but unused without the opt-in `infra/task-cache` preload and will be removed in `F-02`).
- **Tooling & resource regressions:** `tools/test_zmp_mutations.py` currently exits `1` (Cases `19`, `20`, `28`); `specs/008-wepld-v3-unified-replan/tools/test_plan_graph_mutations.py` fails `2/26`; `npm` is missing from build-shell `D:\zain-build\tools\node-v26.12.1-win-x64`; live `D:` is ~`17 GB` (`16.94 GiB`) free (below `GATE-RES-01`'s `30 GB`, so no NSIS rebuild until space is freed).

**2026-11-27, Option A (`ADR-Z01`) spike gating & EGM closeout fixes (`81564729`).** Per Planner Option A decision following `work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md`: gated `codexCoreMediation.ts` off by default (`ZAIN_CORE_MEDIATION_SPIKE=1` or `ZAIN_REQUIRE_CORE_MEDIATION=1` opt-in), removed `writeTextFile` from `AntigravityAdapterV2.ts` `clientFileSystem` (matching `AntigravityAcpSupport.ts:132`), passed IRP-1 Cycle 2 (`work/REVIEW_SPIKE-HOOK-GATING_2026-11-27.md`, `AntigravityAdapterV2.test.ts:339` & `334-377` green, `CodexAdapterV2.test.ts` `141/141`, `coreBridge` `30/30`, `COREBRIDGE_ERRORS=0`, `tsc-ratchet` `60` baseline), and pushed `81564729`. Reverted `C-01` to `IN_PROGRESS` in `registry/zain-task-backlog.csv` and recorded EGM / `C-00` / `F-10` / `C-02` / `C-06` addenda.

**2026-11-27, CoreBridge fixes & Google EGM review (`work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md`).** Fixed `Effect.catchAll` regressions and `CoreBridgeSession`/`EffectSpikeClient` exit-await bugs (`d2dc4f02`), added `scripts/tsc-ratchet.mjs` (`686b8c0d`, `apps/server` `tsc` errors reduced `122 -> 60`), passed IRP-1 Cycle 3 (`work/REVIEW_COREBRIDGE-REGRESSION_2026-11-27.md`, `917a54d9`), and executed the 4-persona Google EGM + synthesizer audit (`work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md`). EGM surfaced 3 Critical Core mediation defects (`CRITICAL-1` dual-process/`DataRootLock` collision, `CRITICAL-2` post-hoc/bypassed Codex hooks + stubbed `main.rs` effect handlers, `CRITICAL-3` 2nd-edit ACP `writeTextFile` collision + 100% packaged Desktop soft-skip), triggering Planner review before Phase E `DONE_UNREVIEWED` promotions. Current anchor docs: `work/BASELINE_2026-11-27.md`, `work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md` (superseding `work/SESSION_HANDOFF_2026-11-21.md`).

**2026-11-27, DEC-18 & registry reconciliation.** Founder execution directive recorded in `work/DEC-18_FOUNDER_DIRECTIVE_2026-11-27.md` (`13-RISKS-AND-OPEN-DECISIONS.md` `DEC-18`): copy-first authority, Zain identity, IRP-1 (`ocr delegate` + fresh-context subagent review) replacing human-only dev qualification (`Z-06` `SUPERSEDED`), and 6 V3 + 3 ZMP dependency/gate amendments verified by `plan_graph.py` (`errors=0`) and `zmp.py check` (`errors=0`). `build/first-working` scanned (11 secret hits triaged as test fixtures), backed up (`D:\zain-build\backups\zain-build-first-working-a1780bca-20261127.bundle`), and pushed to `origin/build/first-working` (no PR). Phase B heavy baseline initially deferred (`work/BASELINE_2026-11-27.md`); stale `D:\Zain-Dev\target` (1.86 GB) removed (`D:` 8.93 GB free). Superseded handoff: `work/SESSION_HANDOFF_2026-11-21.md`.

**2026-11-21, Z-09 Increment 1.** Isolated-account runbook written (`work/Z09_ISOLATED_ACCOUNT_2026-11-21.md`). Agent session is Medium IL (Administrators deny-only); `New-LocalUser` probe returned Access denied. Account **not** created. Status **BLOCKED** / `BLOCKED_PENDING_FOUNDER_ADMIN`: founder runs elevated create for `ZainSmoke`, first logon, then pastes `whoami /groups` + profile listing for GATE-ISO-01.

**2026-11-21 (implementation session).** Canonical checkout created at `D:\Zain-Dev` from TheHalfMoon/Zain (id 1334408699) `main`@`0a843a2`. Planning docs checked out onto local `build/first-working`. Validators: `zmp.py check` 0 errors; mutation suite 35/35; `plan_graph.py --check` 0 errors. D: free ~90.7 GB (Z-07 unblocked); build shell Node v26.12.1 / pnpm 12.14.0. Q-00 remains DONE. Founder DEC-17: all copied sources renamed to Zain. Q-01: T3 v0.1.7 (`322f6544` / tree `c18fd951`) imported; mechanical Zain rename applied across product code; provenance under `THIRD_PARTY/t3code` + `docs/vendor/t3code`. Next: Q-02 coexistence overlays, Q-03 egress strip, frozen `pnpm install`, Q-04 Windows build. Free RAM ~3 GB — avoid concurrent heavy builds.

**2026-11-08 (Claude Opus, planning session).** Located the repository (TheHalfMoon/Zain, public), audited main
and all 353 refs, reconciled the reported history (E-series and 70458ae belong to Ascout), measured the machine,
refreshed donor licenses and competitor research, wrote this plan with 7 registries, a fail-closed validator and a
35-case mutation suite, ran 4 EGM review passes and applied their dispositions (first release moved to R0b; approval
levels, gateway scope and source pins corrected). No product code was changed. Nothing was pushed. Next: founder
decisions (DEC-01, DEC-02, DEC-04, DEC-07, DEC-08, DEC-12), then Z-03 and Z-18.

**2026-11-08, follow-up.** At the founder's direction, TheHalfMoon/Zain was made PRIVATE (00:37:46Z, verified; 0 forks).
The plan branch was then pushed; no workflow runs on non-main branch pushes and no PR was opened.

**2026-11-08, Z-03.** Public-exposure assessment done (18): no live credential in either repository; the founder's
personal email (1,482 Zain and 72 wepld commits) and Windows username were public; wepld/wepld still exposes them.
Z-03 is DONE_UNREVIEWED; GATE-PRIV-03 waits for the founder's DEC-16.

**2026-11-08, DEC-16.** The founder accepted the historical exposure; history is not rewritten. Git commits on the
founder's PC now use the GitHub noreply address, and the two other wepld identities proved to be founder-owned.
New finding P7: the account's public profile email is still the personal address. Founder to do: GitHub email
privacy settings, profile email, wepld/wepld visibility (18 §8).

**2026-11-08, Z-25.** The founder decided DEC-01..DEC-15 in chat, each as recommended (13 §2): R0b is the first
release, T3 re-pins to v0.1.7, builds go on D:, the governance chain is frozen, OCR on the founder's ChatGPT login
is the advisory reviewer. Founder actions left: make wepld/wepld private, 0 USD spending limit, free D: to 30 GB,
GitHub email settings, OCR setup for the Z-06 dry run.

**2026-11-08, wepld/wepld.** Made private at 2026-11-08T01:22:38Z with the `wepld` login, founder-approved in chat (DEC-02).
Evidence: `gh repo edit wepld/wepld --visibility private` succeeded; `gh repo view` as owner returns PRIVATE with 0
forks; an anonymous `GET /repos/wepld/wepld` returns 404. Z-01 now waits only on the 0 USD spending limit.

**2026-11-08, visibility reversed.** At the founder's direction both repositories were made public again (Zain
01:31:32Z, wepld/wepld 01:31:33Z; anonymous API 200, 0 forks). Before the change all 353 branch tips matched the last
full fetch, so nothing new had been pushed while private. The founder also directed that everything live in the
repository: ADR-Z04 is withdrawn, the build branch is pushed (DEC-09 amended), and the session scripts are in
`work/`. Z-01 is NOT_NEEDED, GATE-PRIV-01 is NOT_APPLICABLE, and DEC-03 is moot while public.

**2026-11-08, Z-18.** Incident close-out done (19). All 175 deleted files in the OneDrive wepld checkout are
recoverable from git and GitHub; one commit exists only locally; uncommitted work in the checkout and ten sibling
worktrees is gone; OneDrive sync has been idle since 2026-06-26, so it did not spread the deletion. The agent's own
`git fetch --dry-run` pruned ten stale worktree records (19 §4); requirement R4 prevents a repeat. Z-18 is
DONE_UNREVIEWED; requirements R1-R6 go to Z-19.

**2026-11-08, Q-00 draft.** The R0a pre-admission record is drafted (20): T3 pinned to v0.1.7 (`322f6544`) with
lockfile digests; toolchain gaps (Node 24.19.0 vs 26.12.1, pnpm 9.12.0 vs 12.14.0); LOCAL_ONLY route without the
embedded WSL archive; 860-package shipped closure with 30 packages dispositioned. Q-00 is REVIEW_BLOCKED on the
founder's T2 sign-off; Q-01 is also RESOURCE_BLOCKED (D: 16.5 GB, free RAM 1.6 GB).

**2026-11-08, Q-00 approved.** The founder approved the admission record as drafted: package decisions, the
LOCAL_ONLY route without the WSL archive, and Rust 1.97.1. The seam and citation re-check followed (20 §8): of 171
cited ranges, 114 match (43 in place, 71 shifted), 28 changed, 12 lost their anchor and 1 file was removed; all nine
seams still exist. Q-00 is DONE_UNREVIEWED until the founder confirms §8; Q-01 waits on disk, RAM and Z-08.

**2026-11-08, Z-08.** With founder approval, Node 26.12.1 (41.9 MB, nodejs.org) and pnpm 12.14.0 (23.0 MB, GitHub)
were fetched to `D:\zain-build\tools`, SHA-256 verified, and wired into a per-session build shell
(`work/z08_build_shell.ps1`); the global Node and pnpm are unchanged. Manifest in 20 §2. Q-01 now waits only on
disk (D: 15.3 GB of 30 GB) and free RAM, plus the founder's confirmation of 20 §8.

**2026-11-08, Q-00 signed off.** The founder confirmed 20 §8, completing the T2 sign-off (DEC-01). Q-00 is DONE;
LIC-02 is re-checked on the packaged output at Q-04. Q-01 waits only on disk (Z-07) and free RAM.

**2026-11-08, Z-04 proposal.** Every one of the 352 non-main branches and 12 open PRs has a proposed disposition
(21): delete 187 merged and 117 closed-PR branches, archive 34 no-PR branches as tags then delete them, close the 12
open PRs (keeping #343's branch as reference), keep the 3 nested planning branches until one merge at G-03.
Salvage notes for #342 (into V3 09 §3) and #73 (into Design Studio) are written. Nothing is applied until the
founder approves.

**2026-11-08, Z-04 applied.** The founder approved all groups. The 12 open PRs are closed; 34 archive tags were
pushed and verified; 348 branches were deleted after a full-SHA manifest was committed (21 §6). Five branches remain:
main, the three nested planning branches and #343's reference branch. No CI ran. Z-04 is DONE_UNREVIEWED.

**2026-11-08, Z-02 inventory.** No webhooks, deploy keys, Actions secrets, rulesets or deployments. Ten GitHub Apps
hold repository access (22): CodeRabbit and cubic have automatic review OFF in repository config; Qodo is paused by
billing; Cursor, Devin, Graphite, Greptile, Sentry, Vercel and Claude have no documented OFF state. Five plan pushes
during today's private window created queued (never run) suites for five of them. GATE-PRIV-02 needs the founder to
remove Zain from the apps (22 §4), then a scratch-push check (22 §5). The founder decided to remove all 10, CodeRabbit
included (2026-11-08); the change is the founder's to make in GitHub settings.

**2026-11-08, reviewer route.** The founder said not to use CodeRabbit and to review with Alibaba OCR via OpenCode's
free models. Checked: OpenCode here reaches models only through a hosted third-party relay, and no local model runner
is installed, so the route is remote, not local. DEC-01 records it; Z-06 waits for the founder to confirm that data
path for public content.

**2026-11-08, Z-06 blocked.** The founder confirmed the relay route for public content only. The dry run could not
run: the relay answers every request with "telegram_required" until the founder joins its Telegram group or channel
and relinks the account at the relay's settings page. No repository content was sent (the first attempt never
opened a session; the probes sent one word). Retry uses `opencode run --standalone`, which applies the locked-down
run configuration instead of the shared background service.

## 5. Repository evidence

| Item           | Value                                                                                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base           | `23bea38c6dd0deefcae5d5188a18a7d061ab2588` (docs/r0a-opus-start-20261102)                                                                                                                                                 |
| Branch         | `docs/zain-master-plan-20261108`, pushed to the now-private TheHalfMoon/Zain (no PR)                                                                                                                                      |
| Commit         | recorded in the commit message history of that branch; see `git log -1`                                                                                                                                                   |
| Pull request   | none                                                                                                                                                                                                                      |
| Admission note | `.csv` and `.py` under `docs/` are not admitted by the current trusted-base policy (`wepld_integrity.py:621-624` allows only `docs/**.md` and `specs/**.md`), so DEC-11 decides how the registries and tools reach `main` |
