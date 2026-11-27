# DEC-18 — Founder Execution Directive, Governance Simplification, and Plan Amendments

```text
DATE       = 2026-11-27
DECISION   = DEC-18 (numbered DEC-18 because DEC-13..DEC-17 already exist in 13-RISKS-AND-OPEN-DECISIONS.md)
STATUS     = DECIDED (founder execution directive, 2026-11-27)
BRANCH     = build/first-working
SCOPE      = Full Zain R0a–R7 execution, copy-first authority, Zain identity, IRP-1 AI qualification, registry & dependency amendments
```

## 1. Authorized Founder Mandates (2026-11-27)

1. **Copy-first engineering.** Copy, adapt, integrate, and rename authorized source implementations (T3 Code, Orca, OpenCode, Pi, Alibaba Open Code Review, PStack, Cursor Team Kit, AI Hero, Desktop Commander MCP, Codex Windows sandbox, Monaco, Playwright, etc.) before writing equivalents from scratch. Maintain exact provenance in `registry/zain-source-registry.csv` and `THIRD_PARTY/` / `NOTICE`.
2. **Complete Zain-native identity.** Migrate all Zain-owned packages, executables, Rust crates, CLI commands, env vars (`ZAIN_*`), home dirs (`~/.zain-ide`), protocol identifiers, MCP names, UI copy, and docs to Zain while keeping external agent interoperability identifiers and legal attribution accurate.
3. **Independent AI review (IRP-1) for development qualification.** Replaces human-only development approval gates for ordinary engineering tasks (`DONE_UNREVIEWED → DONE` when IRP-1 completes with zero open must-fix findings). Because `ocr` LLM auth (ChatGPT) expired on 2026-11-08, IRP-1 uses local deterministic `ocr delegate preview|rule` paired with fresh-context independent reviewer subagents applying `ps-review` bars (correctness, parsimony, product vs spec, plus security on security/authority diffs). **Z-06 is marked `SUPERSEDED`** for public-repository content.
   - **Data-path disclosure:** OCR CLI executes locally for deterministic file/rule selection; review inference runs via host-agent subagent model (remote provider) on public-repository content only after pre-push secret scan verification.
4. **Continuous qualified commits on `build/first-working`.** `build/first-working` was scanned (`origin/main...HEAD`, 11 secret regex hits triaged as test fixtures; source rights checked) and pushed to `origin/build/first-working` at `a1780bca` (DEC-09 amended, 17 §4, no PR).

## 2. Preserved Human / Physical / External Gates (NOT waived)

- **Windows Hello biometric gesture:** A1 (`FG-02b` WebAuthn `GetAssertion` — `A2` isolated Electron approval window remains selected until Hello + `zain-approve` exist).
- **Elevated Windows Administrator actions:** `Z-09` (`ZainSmoke` local Windows test account creation).
- **User credentials and official provider logins:** No secret extraction, token relay, or unauthorized OAuth bypass (`Z-10`, `F-22`).
- **Paid actions or infrastructure:** Zero mandatory Zain subscription or paid services.
- **External publication, visibility changes, releases, and merges to `main`:** Do not open PRs, merge to `main`, publish packages/releases, or alter repository settings/visibility while `Z-02` (10 GitHub Apps with repository access) remains open and without explicit authority.

## 3. Dependency Amendments (2026-11-27)

Applied to `specs/008-wepld-v3-unified-replan/14_TASK_CATALOG.md` + `docs/zain-master-plan/registry/{zain-task-backlog.csv,zain-dependency-edges.csv}`, verified by `plan_graph.py` (`errors=0`) and `zmp.py check` (`errors=0`):

| Edge / Task   | Change                                              | Kind              | One-line justification                                                                                                                                                 |
| ------------- | --------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `C-00`        | `B-03` → `—`                                        | Relaxation        | Windows feasibility spikes ran on a throwaway branch and did not need a full T3 suite run (`B-03` still gates `F-12` / R0 hardening).                                  |
| `F-10`        | `F-01` → `Q-04`                                     | Relaxation        | Packaging `zain-core` beside `server.asar` needs a working Windows build (`Q-04`), not `main` admission (`F-01` still gates merging to `main`).                        |
| `F-13`        | `F-16` → `Q-01`                                     | Relaxation        | Seam walkthrough needs the imported T3 tree (`Q-01`), not the P2 exit.                                                                                                 |
| `C-01`        | `F-16, C-00, F-10, F-13` → `Q-05, C-00, F-10, F-13` | Relaxation        | G3 Core mediation spike needs installed working Codex/ACP sessions (`Q-05`), not the full P2 exit.                                                                     |
| `C-09`        | `C-06, C-10` → `C-06, C-10, F-06`                   | Explicit ancestor | `C-09` runs `V1-17` / Claude approval tests requiring `F-06` (user-consented Claude SDK load), previously inherited only via `C-01 → F-16`.                            |
| `Y-08`        | `Y-03..Y-07, Y-10` → `Y-00, Y-03..Y-07, Y-10`       | Explicit ancestor | `Y-08` runs `BRW-AT-04` and `BRW-AT-14` requiring `Y-00` (Preview cookie/partition/relay hardening), previously inherited only via `F-16`.                             |
| `Z-06 → Q-01` | Removed (`gate`, ZMP)                               | Gate retirement   | `Q-01` proceeded on 2026-11-21 without the A7 relay reviewer (`Z-06` `SUPERSEDED`); the A7 review obligation for `Q-01..Q-06` moves to IRP-1 qualification in Phase E. |
| `Z-09 → Q-05` | Retargeted to `Z-09 → F-16` (`gate`, ZMP)           | Gate retarget     | Isolated-account smoke (`A5`) still gates P2 exit (`F-16`); `Q-05` ran FWB-01 on the founder profile under `ZAIN_HOME` isolation with `Z-09` recorded as a residual.   |
| `Z-10 → Q-05` | Retargeted to `Z-10 → F-16` (`gate`, ZMP)           | Gate retarget     | Consented provider-route token-absence audit (`A6`) still gates P2 exit (`F-16`); `Q-05` used official Codex CLI ambient login per `DEC-08`.                           |

## 4. Registry & Catalog Integrity Notes (2026-11-27)

- **Malformed rows repaired:** `zain-task-backlog.csv` lines 83 (`C-02`, 30→24 cells) and 87 (`C-06`, 25→24 cells) repaired for unquoted commas in `status_evidence`; UTF-8 BOM stripped from `zain-acceptance-gates.csv`.
- **Status reconciliations:**
  - `Q-01..Q-06`, `Z-30`, `Z-31` → `DONE_UNREVIEWED` (with explicit `Z-09` / cross-read / shortcut residuals).
  - `F-16` → `IN_PROGRESS` (hard P2 surfaces pass, but residual deps `F-05`, `F-06`, `F-07`, `Y-00`, `F-14` remain open).
  - `Z-10`, `Z-11`, `Z-13`, `Z-21`, `Z-22`, `Z-27` → `IN_PROGRESS` (`Z-21` downgraded from `DONE_UNREVIEWED` under `E-DONE-BEFORE-DEPS` because its prerequisite `F-16` is `IN_PROGRESS`).
  - `Z-06` → `SUPERSEDED` (IRP-1 replaces relay reviewer route for public content).
  - Gates: `GATE-A11Y-01`, `GATE-REC-01`, `GATE-J13` → `NOT_MET` in CSV (`MET in substance` preserved in `evidence` while implementing tasks remain `IN_PROGRESS`, matching `GATE-PRIV-03` / `GATE-TOOL-01` convention); `GATE-J21` → `MET` (`Z-30` `DONE_UNREVIEWED`, `consec-1/2/3` `J21_PASSED`).
- **Catalog provenance fix & `sync-v3` warning:** Fixed mechanical-rename provenance typos in `14_TASK_CATALOG.md` (`Q-00`, `Q-01`, `Q-04`: `pingdotgg/zain@36d4d711` → `pingdotgg/t3code@36d4d711` and `zain@36d4d711` → `t3code@36d4d711`). **Do NOT run `zmp.py sync-v3` without reconciling `14_TASK_CATALOG.md` vs `zain-task-backlog.csv` title/deliverables drift for `Q-00`, `Q-02`, `Q-04`, `B-01`**, as `sync-v3` overwrites backlog-curated text for those four rows.
