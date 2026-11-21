# Z-30 — Journey harness scaffold (2026-11-21)

BRANCH = `build/first-working`
STATUS = **IN_PROGRESS** (J01 wired; J06 partial beyond stub; J18/J21 still stubbed)

## Delivered this increment

| Item                                                          | Path                                                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Shared harness (launch, fixture DB, screenshots, result JSON) | `scripts/journeys/lib/`                                                                          |
| Silent NSIS `/S` helper + SmartScreen note                    | `scripts/journeys/lib/nsis-install.ts`                                                           |
| Replay provider seed (existing `dev-replay-agent.ts`)         | `scripts/journeys/lib/replay-provider.ts`                                                        |
| Network capture placeholder                                   | `scripts/journeys/lib/network-capture.ts`                                                        |
| J01 (FWB core steps)                                          | `scripts/journeys/j01-install-launch.ts`                                                         |
| J06 review/diff (partial)                                     | `scripts/journeys/j06-review-diff.ts` + `lib/z31-fixture.ts` + `lib/checkpoint-restore-steps.ts` |
| J18 / J21 stubs                                               | `scripts/journeys/j18-*.ts`, `j21-*.ts`                                                          |

`scripts/smoke-fwb01.ts` remains the original FWB gate; J01 adapts its steps via `lib/fwb-steps.ts` instead of duplicating large blobs.

## Replay approach (chosen)

**Reuse the in-tree Replay (dev) ACP agent** — do not invent a packaged production provider.

- Agent: `apps/server/scripts/dev-replay-agent.ts` (same agent `vp run dev` registers)
- Scenarios / models: `showcase`, `todo-list`, `approval`, `question`, `multi-turn`
- Fixtures: `apps/server/scripts/dev-replay/` + orchestration-v2 testkit NDJSON (no secrets)
- Packaged builds do not auto-seed the agent (no checkout path). `--replay` writes `ZAIN_HOME/userdata/settings.json` with an `acpRegistry` instance (`devReplay`) whose `commandPath` is `node` and `commandArgs` point at the absolute agent path in this checkout.
- `--live` keeps the FWB Codex ambient-login path for a separate live smoke.
- Unit/integration replay helpers in `packages/provider-testing` stay for server tests; journeys do not reimplement them.

## Silent NSIS install

SmartScreen on unsigned builds is **manual** once per machine/user ("More info" → "Run anyway"). Then:

```powershell
& "D:\zain-build\artifacts\Zain-0.1.6-x64.exe" /S /D=D:\zain-build\smoke-install
Test-Path "D:\zain-build\smoke-install\Zain.exe"
```

Or from the journey runner:

```powershell
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --install --workspace <git-repo> --artifacts-dir D:\zain-build\journey-j01-run1
```

## Isolated-account scheduled-task procedure

1. Use the founder-approved isolated Windows account (Q-05 / A5). Do not run journeys against the daily-driver profile.
2. Log on that account once; complete SmartScreen for the NSIS installer if prompted.
3. Silent-install to a fixed path (example: `D:\zain-build\smoke-install`).
4. Create a scheduled task (Task Scheduler → Create Task):
   - **Trigger:** At log on (isolated account) — or On demand for manual 3-run loops
   - **Action:** Start a program
     - Program: `node` (full path from the Z-08 build shell)
     - Arguments: `--experimental-strip-types D:\Zain-Dev\scripts\journeys\j01-install-launch.ts --executable D:\zain-build\smoke-install\Zain.exe --workspace <synthetic-git-repo> --artifacts-dir D:\zain-build\journey-j01\%DATE% --replay`
     - Start in: `D:\Zain-Dev`
   - **Settings:** Run only when user is logged on (Playwright needs an interactive desktop session for Electron)
5. Network capture remains a placeholder (`lib/network-capture.ts`); attach OS firewall / proxy logging around the task when GATE egress capture is implemented.
6. Collect `*-results.json` + PNGs from the artifacts dir after each run.

## How to run J01 (core, three consecutive runs)

Prerequisites: installed `Zain.exe`, a disposable git workspace, Node from the build shell, repo at `D:\Zain-Dev`.

```powershell
cd D:\Zain-Dev
$exe = "D:\zain-build\smoke-install\Zain.exe"
$ws  = "<path-to-synthetic-git-repo>"

# Run 1
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\run1

# Run 2
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\run2

# Run 3
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\run3
```

Expect `JOURNEY_STATUS=J01_CORE_PASSED` with
`launch/terminal/worktree/diff=PASS` and `provider=SKIP`.

Optional provider modes:

```powershell
# Deterministic Replay (dev) seed + UI turn attempt
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\replay1 --replay

# Live Codex (separate from replay acceptance)
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\live1 --live
```

J06 (GATE-J06 partial):

```powershell
node --experimental-strip-types scripts/journeys/j06-review-diff.ts `
  --executable $exe --artifacts-dir D:\zain-build\journey-j06\run1
# optional: --replay (showcase turn probe; does not seed multi-file checkpoint UI)
```

Expect `J06_PARTIAL_RESTORE_PASSED` today: `launch/fixtureTurn/perHunkReject/perFileReject=PASS`,
`checkpointActionsUi/uiFileReject/uiHunkReject=SKIP` (turn-scoped DiffPanel actions need a
checkpointed agent turn; packaged showcase replay does not write that pair). Full `J06_PASSED`
requires visible `CheckpointDiffFileActions` + UI Reject click.

Remaining stubs (exit 0, write stub JSON only):

```powershell
node --experimental-strip-types scripts/journeys/j18-restore-checkpoint.ts
node --experimental-strip-types scripts/journeys/j21-terminal.ts
```

## Verification (this increment)

| Run          | Dir                                      | Status                       |
| ------------ | ---------------------------------------- | ---------------------------- |
| smoke-verify | `D:\zain-build\journey-j01\smoke-verify` | `J01_CORE_PASSED`            |
| run1         | `D:\zain-build\journey-j01\run1`         | `J01_CORE_PASSED`            |
| run2         | `D:\zain-build\journey-j01\run2`         | `J01_CORE_PASSED`            |
| run3         | `D:\zain-build\journey-j01\run3`         | `J01_CORE_PASSED`            |
| j06 run1     | `D:\zain-build\journey-j06\run1`         | `J06_PARTIAL_RESTORE_PASSED` |

Core steps: `launch/terminal/worktree/diff=PASS`, `provider=SKIP`, document title `Zain (Beta)`. Three consecutive runs: **PASS**.

J06 run1: Diff shows Z-31 multi-file fixture; hunk+file restore via `CheckpointSelectionRestore` **PASS**; turn-scoped Accept/Reject UI **SKIP** (documented limit).

## Still open for Z-30 DONE

- [x] Three consecutive J01 core passes recorded under `D:\zain-build\journey-j01\`
- [ ] Replay provider turn green on the **installed** build (ACP picker + showcase)
- [x] J06 beyond stub (partial — restore green; UI Reject click still blocked on missing turn checkpoint seed)
- [ ] Implement J18 / J21 beyond stubs
- [ ] Real network capture hook
- [ ] Electron fuses check documented against the packaged app
- [ ] One live-provider smoke recorded separately (can cite Q-05 FWB provider pass meanwhile)
- [ ] J06 full `J06_PASSED` (turn-scoped CheckpointDiffFileActions + UI Reject)
