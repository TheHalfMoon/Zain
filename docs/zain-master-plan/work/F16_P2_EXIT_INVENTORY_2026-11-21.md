# F-16 — P2 exit inventory only (2026-11-21)

```text
TASK     = F-16
STATUS   = IN_PROGRESS (inventory only — not DONE)
BRANCH   = build/first-working
HEAD_REF = tip at inventory commit
DATE     = 2026-11-21
RULE     = Do not fake DONE. Map acceptance → current evidence with PASS / PARTIAL / GAP.
```

## Contract sources

| Source                                                                             | What it says for F-16                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `specs/008-wepld-v3-unified-replan/14_TASK_CATALOG.md`                             | **F-16** P2 exit: install, chat + Codex + ACP + Claude (API key) sessions, worktree, diff, terminal, preview. Acceptance = **DoD in 08 P2**. Tests: e2e smoke; **V1-01**; **V1-06**; **TERM-01**. Reqs: PR-01..04, PR-08, PR-09. Deps: F-01..F-09, F-11, F-12, F-14, F-15, Y-00, N-02. |
| `specs/008-wepld-v3-unified-replan/08_MIGRATION_AND_IMPLEMENTATION_ROADMAP.md` §P2 | **DoD:** installable unsigned/dev-signed `Zain-Setup.exe`; Codex + ACP + (user-provided) Claude sessions work. Phase table also lists worktrees, diff, terminal, browser.                                                                                                              |
| `specs/008-wepld-v3-unified-replan/23_ACCEPTANCE_TEST_REGISTRY.md`                 | **TERM-01** = PTY spawn, input, output, resize, kill on Windows. **V1-01** / **V1-06** = 03F definitions. **FWB-01** = install, launch, terminal, worktree, diff, one real provider turn.                                                                                              |
| `specs/008-wepld-v3-unified-replan/03F_CLAUDE_FEATURE_PARITY_AND_TEST_MAPPING.md`  | **V1-01:** composer escalates to a task with visible plan; close/reopen resumes. **V1-06:** two worktree threads in parallel without file interference.                                                                                                                                |
| `docs/zain-master-plan/13-RISKS-AND-OPEN-DECISIONS.md` **DEC-14**                  | Claude session in F-16 is **optional**; F-16 may pass with Codex + ACP; Claude tested only if founder supplies a key.                                                                                                                                                                  |
| `docs/zain-master-plan/registry/zain-task-backlog.csv`                             | F-16 row (canonical ZMP status). Was `NOT_STARTED` → set **`IN_PROGRESS`** this inventory.                                                                                                                                                                                             |
| `docs/zain-master-plan/11-TASK-CONTRACTS.md`                                       | **No dedicated F-16 contract table.** F-16 appears only as a gate opened by Z-22 and as a dependency of Z-15 / Z-21 / Z-33 / Z-34.                                                                                                                                                     |

## Evidence corpus (cited below)

| ID         | Work note / artifact                                      | Claimed local status (honest)                                                               |
| ---------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| FWB / Q-05 | `work/Q05_SMOKE_EVIDENCE_2026-11-21.md`                   | **`FIRST_WORKING_BUILD_PASSED`** (Codex provider turn on installed build)                   |
| Z-30       | `work/Z30_JOURNEY_HARNESS_2026-11-21.md`                  | Evidence says DONE_UNREVIEWED for J01/J06/J18/J21; backlog/contract still lag               |
| Z-11       | `work/Z11_MODEL_GATEWAY_2026-11-21.md`                    | DONE_UNREVIEWED with listed remaining gaps                                                  |
| Z-13       | `work/Z13_EXTERNAL_EDITOR_2026-11-21.md`                  | Launcher path PASS; UI triggers deferred                                                    |
| Z-21       | `work/Z21_CRASH_RECOVERY_2026-11-21.md`                   | DONE_UNREVIEWED; GATE-J13 + GATE-REC-01 **MET**                                             |
| Z-22       | `work/Z22_UNSIGNED_TRUST_2026-11-21.md`                   | DONE_UNREVIEWED locally; protocol uninstall SKIP on older 0.1.6; backlog still NOT_STARTED  |
| Z-27       | `work/Z27_CHECKPOINT_QUARANTINE_2026-11-21.md` + Z-30 J18 | Quarantine + Settings restore evidenced via J18; note still lists older “wire UI” remainder |
| Z-31       | `work/Z31_HUNK_ACCEPT_REJECT_2026-11-21.md` + Z-30 J06    | Implemented; `J06_PASSED` with `--replay`                                                   |
| F-14 (dep) | `work/F14_A11Y_2026-11-21.md`                             | IN_PROGRESS; GATE-A11Y-01 **NOT_MET**                                                       |
| Installer  | `work/SESSION_HANDOFF_2026-11-21.md`                      | Current private NSIS SHA-256 `7A479DF9…` (Half Moon publisher)                              |

## Acceptance → evidence map

Verdict vocabulary: **PASS** = acceptance item met with cited installed/scripted proof · **PARTIAL** = real progress but missing a required step or breadth · **GAP** = no credible F-16 evidence yet.

### A. 08 P2 DoD + F-16 title surfaces

| #   | Acceptance item                                         | Verdict                       | Current evidence                                                                                                                                                                | Gaps                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Installable unsigned/dev-signed Windows installer       | **PARTIAL**                   | Silent `/S` install + launch: FWB (`Q05_SMOKE…`) and Z-30 J01 (`J01_CORE_PASSED` ×3). Z-22 posture + SHA list + uninstall harness `Z22_UNINSTALL_DIFF=PASS` (run3).             | Uninstall evidence tied to older installer SHA `F5087920…`, not re-proven on current Half Moon `7A479DF9…`. Protocol keys **SKIP** on that 0.1.6 build (macros in-tree for next package). Catalog name `Zain-Setup.exe` vs shipped `Zain-0.1.6-x64.exe` (naming only). |
| A2  | Chat / composer session usable                          | **PARTIAL**                   | Installed launch shows seeded project/thread; document title `Zain (Beta)` (FWB, J01). Chat composer is the ambient UI for provider turns.                                      | No dedicated “chat-only” journey separate from provider/replay. No V1-01 escalation proof (see B1).                                                                                                                                                                    |
| A3  | Codex session works                                     | **PASS**                      | FWB-01 provider step **PASS** with assistant token on installed build (`fwb01-artifacts-provider2`). Z-30 cites that live smoke for the harness live path.                      | Live Codex is ambient-login path; not re-run on every later NSIS rebuild.                                                                                                                                                                                              |
| A4  | ACP session works                                       | **PARTIAL**                   | Z-30 `--replay`: ACP picker → `devReplay` Showcase → `J01_PASSED` (`replay2`); Multi-file writes → `J06_PASSED` (`replay1`).                                                    | Proof is **dev replay ACP**, not a production third-party ACP agent. Hosted ACP beyond replay not separately smoke-logged for F-16.                                                                                                                                    |
| A5  | Claude (API key) session                                | **GAP** (optional per DEC-14) | DEC-14 allows F-16 without Claude if Codex + ACP pass.                                                                                                                          | No founder key run. **F-06** (SDK exclusion + consented load + installer-content gate) still backlog `NOT_STARTED` — blocks claiming Claude path ready even when optional.                                                                                             |
| A6  | Worktree create / use                                   | **PASS**                      | FWB + J01 `worktree=PASS` (`.zain/worktrees/…`). Z-21 Inc-6/8: worktree DB + BranchToolbar chrome after unclean kill **PASS**.                                                  | Parallel dual-worktree interference is V1-06 (B2), not covered by single-worktree smoke.                                                                                                                                                                               |
| A7  | Diff review                                             | **PASS**                      | FWB + J01 `diff=PASS`. Z-31 + Z-30 J06 `--replay`: per-file/per-hunk UI Reject **PASS** (`J06_PASSED`).                                                                         | Keyboard shortcuts for hunk actions still skipped (Z-31). Packaged a11y hunk path still tied to F-14 rebuild.                                                                                                                                                          |
| A8  | Terminal — TERM-01 (spawn, input, output, resize, kill) | **PARTIAL**                   | Spawn/input/output: FWB terminal file write **PASS**; J01 `terminal=PASS`. Kill: J21 Kill Terminal → `J21_PASSED`. Shell matrix PowerShell/Git Bash/WSL markers **PASS** (J21). | **Resize** not asserted in any journey. TERM-01 as a named registry row has no dedicated PASS artifact.                                                                                                                                                                |
| A9  | Preview / browser surface                               | **GAP**                       | Preview UI code exists (`apps/web/src/components/preview/PreviewPanel*.tsx`, file browser preview).                                                                             | **No** installed journey / FWB step for preview. **Y-00** (cookie strip / partition / eval outside Preview) backlog `NOT_STARTED`. scope_block still lists browser preview hardening open.                                                                             |

### B. Required F-16 tests (catalog)

| #   | Test                                                                  | Verdict  | Current evidence                                                                                        | Gaps                                                                                                                       |
| --- | --------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| B1  | **V1-01** — composer escalates to task with plan; resume after reopen | **GAP**  | Z-21 proves project/thread restore and supervised prompt re-show after kill — adjacent durability only. | No scripted “Refactor X → visible plan/run → close → resume” on installed build. No V1-01 artifact under `D:\zain-build\`. |
| B2  | **V1-06** — two worktree threads parallel without file interference   | **GAP**  | Single worktree create (FWB/J01) + restore chrome (Z-21).                                               | No two-thread / two-worktree parallel run; no interference negative.                                                       |
| B3  | e2e smoke (FWB-01 class)                                              | **PASS** | `FIRST_WORKING_BUILD_PASSED` with all six FWB steps PASS. J01 core ×3 consecutive.                      | Provider step skipped on default J01 core; live Codex is the separate FWB/Q-05 run.                                        |

### C. Supporting R0b evidence that feeds P2 exit confidence

| #   | Related acceptance / gate           | Verdict                               | Evidence                                                                                                                                                      | Gaps                                                                                                                                                                                                        |
| --- | ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Z-30 harness (J01/J06/J18/J21)      | **PARTIAL**                           | Single full passes: J01 (incl. replay), J06 replay, J18, J21 documented. J01 has 3 consecutive core runs. Network capture + Electron fuse posture documented. | Contract asks **3 consecutive** runs **per** journey with replay provider. J06/J18/J21 lack a recorded consec trio. Isolated-account scheduled-task path still depends on **Z-09** (founder admin blocked). |
| C2  | Z-22 uninstall posture (opens F-16) | **PARTIAL**                           | Posture note, SHA list, instructions, uninstall diff PASS (older SHA).                                                                                        | Protocol removal not proven on build that registers handlers; not re-run on current publisher NSIS. Backlog status stale (`NOT_STARTED`).                                                                   |
| C3  | Z-31 hunk/file accept-reject        | **PASS** (for diff slice)             | Unit + `J06_PASSED` UI Reject.                                                                                                                                | Shortcuts absent; Accept is leave-bytes only.                                                                                                                                                               |
| C4  | Z-27 checkpoint quarantine          | **PARTIAL**                           | Unit quarantine tests PASS; Z-30 **J18_PASSED** Settings List + Restore selected file.                                                                        | Quarantine lives under git-common-dir (not “Zain data directory per project” as written); Z-27 note still mentions older UI wire remainder — reconcile note vs J18 before claiming DONE.                    |
| C5  | Z-13 external editor                | **PARTIAL**                           | Installed launcher path + negative meta/quote **J13_PASSED**.                                                                                                 | Diff/chat/terminal **UI** open-in-editor deferred; external-edit → diff refresh ≤2s not measured.                                                                                                           |
| C6  | Z-11 model gateway                  | **PARTIAL**                           | Route registry, fail-closed authorize, probes, Settings list/probe, budgets, binding — evidence DONE_UNREVIEWED.                                              | SCALED 12/20 fixtures; live Ollama optional; production `requiredCapabilities` still empty; GATE-MODEL packaged artifacts open. Not a hard F-16 DoD line, but weakens “sessions routed safely.”             |
| C7  | Z-21 crash restore                  | **PASS** (post-F-16 dep, already run) | GATE-J13 + GATE-REC-01 MET on installed build.                                                                                                                | Catalog listed Z-21 **after** F-16; evidence exists early — does not replace V1-01/V1-06.                                                                                                                   |

### D. Catalog dependencies (honest readiness — not acceptance by themselves)

| Dep                          | Backlog status (2026-11-21)                                                                        | Notes for P2 exit                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| F-01..F-09, F-11, F-12, N-02 | Mostly `NOT_STARTED` in CSV despite substantial fork/rebrand/install work on `build/first-working` | Status hygiene lag. F-16 cannot be marked DONE until each dep is dispositioned with evidence or explicit waiver. |
| F-14                         | `IN_PROGRESS`                                                                                      | GATE-A11Y-01 **NOT_MET**.                                                                                        |
| F-15                         | `NOT_STARTED`                                                                                      | Offline + B1–B3 vs P1 — no F-16 inventory evidence.                                                              |
| Y-00                         | `NOT_STARTED`                                                                                      | Blocks honest **preview** exit (A9).                                                                             |
| F-06                         | `NOT_STARTED`                                                                                      | Blocks Claude path; optional for DEC-14 but still a dep of F-16 in catalog.                                      |

## Top gaps blocking P2 exit (priority)

1. **V1-01** — no installed proof of composer → task/plan → resume after reopen.
2. **V1-06** — no two parallel worktree threads / non-interference proof.
3. **Preview (A9) + Y-00** — no journey evidence; browser hardening task not started.
4. **TERM-01 resize** — spawn/IO/kill covered; resize missing.
5. **Catalog deps unfinished / un-dispositioned** — especially **F-14** (a11y NOT_MET), **F-15**, **Y-00**, **F-06**; many F-* still `NOT_STARTED` in backlog.
6. **Z-30 breadth** — 3× consecutive replay runs missing for J06/J18/J21; Z-09 isolated account still founder-blocked.
7. **Z-22 on current NSIS** — re-run uninstall (+ protocol) against Half Moon `7A479DF9…` before treating install posture as closed for exit.

## Explicit non-claims

- This document does **not** set F-16 to DONE / DONE_UNREVIEWED.
- Passing FWB-01 + R0b journeys is **necessary but not sufficient** for F-16.
- Claude absence is allowed by DEC-14 only if Codex + ACP are accepted as the session pair; ACP today is replay-backed (**PARTIAL**), not a full production ACP matrix.

## Next increments (suggested; not started here)

1. Script V1-01 and V1-06 against installed `Zain.exe`; store under `D:\zain-build\f16-…`.
2. Add TERM-01 resize assertion to J21 (or a TERM-01 runner).
3. Add preview smoke + start Y-00 hardening.
4. Re-run Z-22 uninstall on current publisher installer; prove protocol removal.
5. Disposition F-14 / F-15 / Y-00 / F-06 (and stale F-* backlog rows) before any F-16 DONE claim.
6. Refresh Z-30 contract status only after 3× consec for J06/J18/J21 with `--replay`.
