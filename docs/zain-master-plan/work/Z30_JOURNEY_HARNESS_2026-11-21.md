# Z-30 — Journey harness scaffold (2026-11-21)

BRANCH = `build/first-working`
STATUS = **IN_PROGRESS** (J01 wired; J06/J18/J21 partial beyond stub)

## Delivered this increment

| Item                                                          | Path                                                                                             |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Shared harness (launch, fixture DB, screenshots, result JSON) | `scripts/journeys/lib/`                                                                          |
| Silent NSIS `/S` helper + SmartScreen note                    | `scripts/journeys/lib/nsis-install.ts`                                                           |
| Replay provider seed (existing `dev-replay-agent.ts`)         | `scripts/journeys/lib/replay-provider.ts`                                                        |
| Network capture placeholder                                   | `scripts/journeys/lib/network-capture.ts`                                                        |
| J01 (FWB core steps)                                          | `scripts/journeys/j01-install-launch.ts`                                                         |
| J06 review/diff (partial)                                     | `scripts/journeys/j06-review-diff.ts` + `lib/z31-fixture.ts` + `lib/checkpoint-restore-steps.ts` |
| J21 terminal matrix (partial)                                 | `scripts/journeys/j21-terminal.ts` (+ shared terminal helpers in `lib/fwb-steps.ts`)             |
| J18 quarantine restore (partial)                              | `scripts/journeys/j18-restore-checkpoint.ts` + `lib/checkpoint-quarantine-steps.ts`              |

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

J21 (GATE-J21 partial):

```powershell
node --experimental-strip-types scripts/journeys/j21-terminal.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j21\run1
```

Expect `J21_PARTIAL` today: `launch/powershell/gitBash/wslShell=PASS`, `killHung=SKIP` (no dedicated
Kill control in the terminal drawer; Close Terminal uses a native Electron confirm the harness cannot
reliably drive). Full `J21_PASSED` needs a hung-process kill control in-panel.

J18 (GATE-J18 partial):

```powershell
node --experimental-strip-types scripts/journeys/j18-restore-checkpoint.ts `
  --executable $exe --artifacts-dir D:\zain-build\journey-j18\run1
# optional: --skip-ui for Node-only GitVcsDriver + CheckpointQuarantine round-trip
```

Expect `J18_PARTIAL` today: `fixtureSeed/quarantineOnRestore/listQuarantine/restoreFromQuarantine=PASS`
(untracked file quarantined on checkpoint restore, listed, restored via production
`CheckpointQuarantine` + `GitVcsDriver`); `launch/settingsSourceControl=PASS`, `quarantineUi=SKIP`
(Settings → Source control shows the Checkpoint quarantine section, but the installed-build list
did not surface the stamp entry for a clickable restore — honest SKIP, not PASS). Full `J18_PASSED`
needs the UI list+Restore selected file path green against a live quarantine stamp.

## Verification (this increment)

| Run          | Dir                                      | Status                       |
| ------------ | ---------------------------------------- | ---------------------------- |
| smoke-verify | `D:\zain-build\journey-j01\smoke-verify` | `J01_CORE_PASSED`            |
| run1         | `D:\zain-build\journey-j01\run1`         | `J01_CORE_PASSED`            |
| run2         | `D:\zain-build\journey-j01\run2`         | `J01_CORE_PASSED`            |
| run3         | `D:\zain-build\journey-j01\run3`         | `J01_CORE_PASSED`            |
| j06 run1     | `D:\zain-build\journey-j06\run1`         | `J06_PARTIAL_RESTORE_PASSED` |
| j18 run1     | `D:\zain-build\journey-j18\run1`         | `J18_PARTIAL`                |
| j21 run1     | `D:\zain-build\journey-j21\run1`         | `J21_PARTIAL`                |
| consec1      | `D:\zain-build\journey-j01\consec1`      | `J01_CORE_PASSED`            |
| consec2      | `D:\zain-build\journey-j01\consec2`      | `J01_CORE_PASSED`            |
| consec3      | `D:\zain-build\journey-j01\consec3`      | `J01_CORE_PASSED`            |

Core steps: `launch/terminal/worktree/diff=PASS`, `provider=SKIP`, document title `Zain (Beta)`. Three consecutive runs: **PASS** (also reconfirmed `consec1`–`consec3` on rebuilt installer).

J06 run1: Diff shows Z-31 multi-file fixture; hunk+file restore via `CheckpointSelectionRestore` **PASS**; turn-scoped Accept/Reject UI **SKIP** (documented limit).

J21 run1: PowerShell / Git Bash / `wsl.exe` markers **PASS** (no shell-profile picker — nested via default PowerShell); `killHung` **SKIP** (control search documented in `j21-results.json` notes).

J18 run1: GitVcsDriver restore quarantines untracked `j18-keep-me.txt`; list + restore round-trip **PASS**; Settings → Source control **PASS**; quarantine entry list/restore click **SKIP** (section visible, stamp not listed in UI).

## Still open for Z-30 DONE

- [x] Three consecutive J01 core passes recorded under `D:\zain-build\journey-j01\`
- [ ] Replay provider turn green on the **installed** build (ACP picker + showcase)
- [x] J06 beyond stub (partial — restore green; UI Reject click still blocked on missing turn checkpoint seed)
- [x] J21 beyond stub (partial — shell matrix green; killHung SKIP until dedicated kill control)
- [x] J18 beyond stub (partial — GitVcsDriver+CheckpointQuarantine green; UI list/restore SKIP)
- [ ] Real network capture hook
- [ ] Electron fuses check documented against the packaged app
- [x] One live-provider smoke recorded separately — cite Q-05 `FIRST_WORKING_BUILD_PASSED` (`fwb01-artifacts-provider2`)
- [ ] J06 full `J06_PASSED` (turn-scoped CheckpointDiffFileActions + UI Reject)
- [ ] J18 full `J18_PASSED` (Settings Checkpoint quarantine list + Restore selected file)
- [ ] J21 full `J21_PASSED` (dedicated hung-process kill control)
