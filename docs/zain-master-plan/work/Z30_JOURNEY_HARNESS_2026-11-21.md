# Z-30 — Journey harness scaffold (2026-11-21)

BRANCH = `build/first-working`
STATUS = **DONE_UNREVIEWED** (J01 + J06 + J18 + J21 full on installed build)

## Delivered this increment

| Item                                                          | Path                                                                                    |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Shared harness (launch, fixture DB, screenshots, result JSON) | `scripts/journeys/lib/`                                                                 |
| Silent NSIS `/S` helper + SmartScreen note                    | `scripts/journeys/lib/nsis-install.ts`                                                  |
| Replay provider seed (existing `dev-replay-agent.ts`)         | `scripts/journeys/lib/replay-provider.ts`                                               |
| Real Playwright network capture (opt-in `--capture-network`)  | `scripts/journeys/lib/network-capture.ts` → `{journey}-network.jsonl`                   |
| J01 (FWB core steps)                                          | `scripts/journeys/j01-install-launch.ts`                                                |
| J06 review/diff (full with `--replay`)                        | `scripts/journeys/j06-review-diff.ts` + `lib/z31-fixture.ts` + Multi-file writes replay |
| J21 terminal matrix (full)                                    | `scripts/journeys/j21-terminal.ts` (+ Kill Terminal in `ThreadTerminalDrawer`)          |
| J18 quarantine restore (full)                                 | `scripts/journeys/j18-restore-checkpoint.ts` + `lib/checkpoint-quarantine-steps.ts`     |

`scripts/smoke-fwb01.ts` remains the original FWB gate; J01 adapts its steps via `lib/fwb-steps.ts` instead of duplicating large blobs.

## Replay approach (chosen)

**Reuse the in-tree Replay (dev) ACP agent** — do not invent a packaged production provider.

- Agent: `apps/server/scripts/dev-replay-agent.ts` (same agent `vp run dev` registers)
- Scenarios / models: `showcase`, `multi-file-writes` (disk edits + turn checkpoint), `todo-list`, `approval`, `question`, `multi-turn`
- Fixtures: `apps/server/scripts/dev-replay/` + orchestration-v2 testkit NDJSON (no secrets)
- `multi-file-writes` is the only scenario that materializes completed edit diffs onto the session cwd (needed for DiffPanel `CheckpointDiffFileActions`)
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
5. Optional Playwright network capture: pass `--capture-network` on J01/J21 to write `{journey}-network.jsonl` (URL/method/resourceType/status; token query params + Authorization values redacted). Default off — volume is high (~300+ rows on J01 core).
6. Collect `*-results.json` + PNGs (+ optional `*-network.jsonl`) from the artifacts dir after each run.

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

# Optional: Playwright network JSONL (opt-in; high volume)
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\netcap1 `
  --capture-network
```

Expect `JOURNEY_STATUS=J01_CORE_PASSED` with
`launch/terminal/worktree/diff=PASS` and `provider=SKIP`.
With `--capture-network`, also expect `j01-network.jsonl` under the artifacts dir.

Optional provider modes:

```powershell
# Deterministic Replay (dev) seed + UI turn attempt
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\replay1 --replay

# Live Codex (separate from replay acceptance)
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j01\live1 --live
```

J06 (GATE-J06):

```powershell
# Full pass — Multi-file writes replay seeds turn checkpoint + DiffPanel Reject UI
node --experimental-strip-types scripts/journeys/j06-review-diff.ts `
  --executable $exe --artifacts-dir D:\zain-build\journey-j06\replay1 --replay

# Node restore-only path (no UI Reject) still exits 0 as J06_PARTIAL_RESTORE_PASSED
node --experimental-strip-types scripts/journeys/j06-review-diff.ts `
  --executable $exe --artifacts-dir D:\zain-build\journey-j06\run1
```

Expect `J06_PASSED` with `--replay`: `replayTurn/fixtureTurn/checkpointActionsUi/uiFileReject/uiHunkReject/perHunkReject/perFileReject=PASS`
(ACP picker → Multi-file writes; disk writes to `a.txt`/`b.txt`/`c.txt`; Diff scope Latest turn;
UI Reject `b.txt` restores pre-turn bytes). Without `--replay`, expect `J06_PARTIAL_RESTORE_PASSED`
(UI actions SKIP).

J21 (GATE-J21):

```powershell
node --experimental-strip-types scripts/journeys/j21-terminal.ts `
  --executable $exe --workspace $ws --artifacts-dir D:\zain-build\journey-j21\run3
```

Expect **`J21_PASSED`**: `launch/powershell/gitBash/wslShell/killHung=PASS`. Hung kill uses the
in-panel **Kill Terminal** control (CircleStop; no native confirm) → `terminal.close` →
`stopProcess` / SIGTERM→SIGKILL. Drawer closes when the last session dies; journey reopens a shell
and writes `j21-killhung-out.txt`. Packaged proof requires the Kill-control NSIS rebuild
(SHA256 `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E`).

J18 (GATE-J18):

```powershell
node --experimental-strip-types scripts/journeys/j18-restore-checkpoint.ts `
  --executable $exe --artifacts-dir D:\zain-build\journey-j18\run3
# optional: --skip-ui for Node-only GitVcsDriver + CheckpointQuarantine round-trip
```

Expect **`J18_PASSED`**: Node round-trip green, then the same workspace is opened via
`createLaunchContext` (J06 pattern); Settings → Checkpoint quarantine Lists `j18-keep-me.txt`
and Restore selected file succeeds (`quarantineUi=PASS`). Prior `J18_PARTIAL` SKIP was Settings
losing the thread route (`useActiveProjectTarget` null → "Open a project thread…"); fixed by
falling back to the sole project / settings scope workspace.

## Verification (this increment)

| Run          | Dir                                      | Status                                           |
| ------------ | ---------------------------------------- | ------------------------------------------------ |
| smoke-verify | `D:\zain-build\journey-j01\smoke-verify` | `J01_CORE_PASSED`                                |
| run1         | `D:\zain-build\journey-j01\run1`         | `J01_CORE_PASSED`                                |
| run2         | `D:\zain-build\journey-j01\run2`         | `J01_CORE_PASSED`                                |
| run3         | `D:\zain-build\journey-j01\run3`         | `J01_CORE_PASSED`                                |
| j06 run1     | `D:\zain-build\journey-j06\run1`         | `J06_PARTIAL_RESTORE_PASSED` (no `--replay`)     |
| j06 replay1  | `D:\zain-build\journey-j06\replay1`      | **`J06_PASSED`** (Multi-file writes + UI Reject) |
| j18 run1     | `D:\zain-build\journey-j18\run1`         | `J18_PARTIAL` (pre-fix; Settings active null)    |
| j18 run3     | `D:\zain-build\journey-j18\run3`         | **`J18_PASSED`** (List + Restore selected file)  |
| j21 run1     | `D:\zain-build\journey-j21\run1`         | `J21_PARTIAL` (pre–Kill Terminal)                |
| j21 run3     | `D:\zain-build\journey-j21\run3`         | **`J21_PASSED`** (Kill Terminal + reopen marker) |
| consec1      | `D:\zain-build\journey-j01\consec1`      | `J01_CORE_PASSED`                                |
| consec2      | `D:\zain-build\journey-j01\consec2`      | `J01_CORE_PASSED`                                |
| consec3      | `D:\zain-build\journey-j01\consec3`      | `J01_CORE_PASSED`                                |
| netcap1      | `D:\zain-build\journey-j01\netcap1`      | `J01_CORE_PASSED` + network JSONL                |
| replay2      | `D:\zain-build\journey-j01\replay2`      | `J01_PASSED` (provider=PASS, showcase markers)   |
| j06 consec-1 | `D:\zain-build\journey-j06\consec-1`     | **`J06_PASSED`** (`--replay`)                    |
| j06 consec-2 | `D:\zain-build\journey-j06\consec-2`     | **`J06_PASSED`** (`--replay`)                    |
| j06 consec-3 | `D:\zain-build\journey-j06\consec-3`     | **`J06_PASSED`** (`--replay`)                    |
| j18 consec-1 | `D:\zain-build\journey-j18\consec-1`     | **`J18_PASSED`** (no `--replay`; N/A)            |
| j18 consec-2 | `D:\zain-build\journey-j18\consec-2`     | **`J18_PASSED`** (no `--replay`; N/A)            |
| j18 consec-3 | `D:\zain-build\journey-j18\consec-3`     | **`J18_PASSED`** (no `--replay`; N/A)            |
| j21 consec-1 | `D:\zain-build\journey-j21\consec-1`     | **`J21_PASSED`** (no `--replay`; N/A)            |
| j21 consec-2 | `D:\zain-build\journey-j21\consec-2`     | **`J21_PASSED`** (no `--replay`; N/A)            |
| j21 consec-3 | `D:\zain-build\journey-j21\consec-3`     | **`J21_PASSED`** (no `--replay`; N/A)            |

### Three consecutive installed runs (GATE contract breadth — 2026-11-21)

Against `D:\zain-build\smoke-install\Zain.exe` (Y-00 NSIS EXE SHA256 `81D6C56A…`); Zain killed between each run (one Electron at a time).

| Journey | Mode                           | consec-1     | consec-2     | consec-3     | Verdict  |
| ------- | ------------------------------ | ------------ | ------------ | ------------ | -------- |
| J06     | `--replay` (Multi-file writes) | `J06_PASSED` | `J06_PASSED` | `J06_PASSED` | **PASS** |
| J18     | no replay (quarantine UI N/A)  | `J18_PASSED` | `J18_PASSED` | `J18_PASSED` | **PASS** |
| J21     | no replay (terminal matrix)    | `J21_PASSED` | `J21_PASSED` | `J21_PASSED` | **PASS** |

Core steps: `launch/terminal/worktree/diff=PASS`, `provider=SKIP`, document title `Zain (Beta)`. Three consecutive runs: **PASS** (also reconfirmed `consec1`–`consec3` on rebuilt installer).

Replay (`--replay`, `replay2`): ACP picker selects sidebar `devReplay` → Showcase; assistant turn verified with transcript markers `clamp helper` and `This turn is a replay` (not the fixture bubble). Picker label `Showcase`. Earlier `replay1` matched the seeded fixture assistant while still on Codex — not counted.

J06 run1 (no `--replay`): Diff shows Z-31 multi-file fixture; hunk+file restore via `CheckpointSelectionRestore` **PASS**; turn-scoped Accept/Reject UI **SKIP**.

J06 replay1 (`--replay`): Multi-file writes scenario writes `a.txt`/`b.txt`/`c.txt` on disk, creates a real turn checkpoint; Diff Latest turn shows `CheckpointDiffFileActions`; UI Reject `b.txt` + hunk reject on `a.txt` **PASS** → **`J06_PASSED`**.

J21 run1: PowerShell / Git Bash / `wsl.exe` markers **PASS** (no shell-profile picker — nested via default PowerShell); `killHung` **SKIP** (pre–Kill Terminal).

J21 run3 (Kill Terminal rebuild): shell matrix **PASS**; `Start-Sleep -Seconds 600` then **Kill Terminal** → drawer closes; reopen writes `j21-killhung-out.txt` → **`J21_PASSED`**.

J18 run1: GitVcsDriver round-trip **PASS**; Settings section visible but List unavailable (`useActiveProjectTarget` null on `/settings`) → `quarantineUi=SKIP` / `J18_PARTIAL`.

J18 run3 (rebuilt install): same workspace for fixture DB + stamp; Settings falls back to sole project cwd; List shows `j18-keep-me.txt`; Restore selected file toast → **`J18_PASSED`**.

## Still open for Z-30 DONE

- [x] Three consecutive J01 core passes recorded under `D:\zain-build\journey-j01\`
- [x] Replay provider turn green on the **installed** build (ACP picker + showcase) — `replay2` `J01_PASSED`; markers `clamp helper` + `This turn is a replay`
- [x] J06 beyond stub — full **`J06_PASSED`** via `--replay` Multi-file writes (`journey-j06/replay1`)
- [x] J21 beyond stub — full **`J21_PASSED`** (`journey-j21/run3`; Kill Terminal + reopen marker)
- [x] J18 beyond stub — full **`J18_PASSED`** (`journey-j18/run3`; Settings List + Restore)
- [x] Real network capture hook — Playwright `BrowserContext` listeners in `lib/network-capture.ts`; opt-in `--capture-network` on J01/J21; example: `D:\zain-build\journey-j01\netcap1\j01-network.jsonl` (**327** rows; fields `url`/`method`/`resourceType`/`status`; secrets redacted)
- [x] Electron fuses check documented against the packaged app — see § Electron automation posture below
- [x] One live-provider smoke recorded separately — cite Q-05 `FIRST_WORKING_BUILD_PASSED` (`fwb01-artifacts-provider2`)
- [x] J06 full `J06_PASSED` (turn-scoped CheckpointDiffFileActions + UI Reject) — `replay1`
- [x] J18 full `J18_PASSED` (Settings Checkpoint quarantine list + Restore selected file) — `run3`
- [x] J21 full `J21_PASSED` (dedicated Kill Terminal → PTY kill) — `run3`
- [x] Three consecutive installed runs per journey — J06 `--replay` + J18 + J21 under `journey-j{06,18,21}/consec-{1,2,3}` (Zain killed between runs)
- [ ] Isolated-account scheduled-task path (Z-09) — founder admin still blocked; not required to claim consec evidence on this machine

## Electron automation posture (packaged app)

Checked against `apps/desktop/src/window/DesktopWindow.ts`, backend/CLI spawn paths, and the J21 Kill Terminal rebuild (`Zain-0.1.6-x64.exe` SHA256 `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E`; prior J18 build was `C16E2DB7…`).

Stack: Electron `44.10.1`, electron-builder `26.16.1` (ships `@electron/fuses` `^1.8.0` and first-class `build.electronFuses` / `FuseOptionsV1` — flips after pack, before sign).

| Control                              | Observed                                                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Main window `contextIsolation`       | `true`                                                                                                                                       |
| Main window `nodeIntegration`        | `false`                                                                                                                                      |
| `@electron/fuses` FlipFuses in build | **Not applied** — deliberate (see conflict below). No `electronFuses` in `scripts/build-desktop-artifact.ts` `createBuildConfig`.            |
| Playwright attach                    | `_electron.launch({ executablePath })` against installed `Zain.exe` works for J01/J13/J21 (no remote debugging port required by the harness) |

### Decision (2026-11-21): document-only — do **not** FlipFuses yet

Recommended secure defaults conflict with both product runtime and the journey harness:

1. **`runAsNode: false` would break the packaged app.** Desktop backend spawn uses `process.execPath` + `ELECTRON_RUN_AS_NODE=1` (`apps/desktop/src/backend/DesktopBackendConfiguration.ts`). The Windows/Linux CLI shim and snapshot helper processes do the same (`DesktopCliShim.ts`, snap-shot processes). Disabling RunAsNode stops those Node-mode launches.
2. **`enableNodeCliInspectArguments: false` would break Playwright.** Playwright Electron docs: if `_electron.launch` times out, ensure `FuseV1Options.EnableNodeCliInspectArguments` is not `false`. Confirmed in microsoft/playwright#19854. Journey harness: `scripts/journeys/lib/harness.ts` → `_electron.launch({ executablePath })`.

Partial FlipFuses (harden ASAR/cookie/NODE_OPTIONS while leaving RunAsNode + NodeCliInspect on) was considered and rejected for this pass: it would claim “fuses flipped” while the two highest-value hardening bits stay open, and still needs a full NSIS rebuild to prove attach + backend boot. Prefer an honest OPEN until RunAsNode can be retired (bundled Node / UtilityProcess) and/or the harness no longer needs inspect CLI args.

### OPEN — FlipFuses after RunAsNode + inspect conflicts clear

Wire via electron-builder `electronFuses` in `createBuildConfig` (no manual afterPack FlipFuses needed on 26.x):

```json
{
  "runAsNode": false,
  "enableCookieEncryption": true,
  "enableNodeOptionsEnvironmentVariable": false,
  "enableNodeCliInspectArguments": false,
  "enableEmbeddedAsarIntegrityValidation": true,
  "onlyLoadAppFromAsar": true,
  "grantFileProtocolExtraPrivileges": false
}
```

Notes for the packaging pass that lands this:

- Electron 44 / Windows: ASAR integrity fuse is supported (`electron>=30`); electron-builder writes the Integrity resource when ASAR integrity is enabled.
- Do **not** set `enableNodeCliInspectArguments: false` until either the journey harness stops using `_electron.launch` attach or a verified alternate attach path exists.
- Do **not** set `runAsNode: false` until backend + CLI shim + snapshot helpers no longer depend on `ELECTRON_RUN_AS_NODE`.
- Validate on the next sequential NSIS rebuild: cold start of installed `Zain.exe`, one `_electron.launch` journey (J01), and CLI shim `zain --version` (or equivalent).

## Replay fixture digests (SHA-256, verified 2026-11-27)

| Fixture                          | Path                                                                                                          | SHA-256                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `showcase`                       | `apps/server/scripts/dev-replay/showcase_transcript.ndjson`                                                   | `4019474613E92062DC0099774292BECAB6C1D15B9887C8EB24D2BBF040545BC1` |
| `multi_file_writes`              | `apps/server/scripts/dev-replay/multi_file_writes_transcript.ndjson`                                          | `2ADFB839EA21CECA02F931BD35060E3109909F31FA48935063A4A58F0C35B9CB` |
| `todo_list`                      | `apps/server/src/orchestration-v2/testkit/fixtures/todo_list/registry_transcript.ndjson`                      | `560623D69777188138A1D9A7FBC0CC994F4067EB2A7D30AE113B0667456EC45E` |
| `tool_call_read_only_on_request` | `apps/server/src/orchestration-v2/testkit/fixtures/tool_call_read_only_on_request/registry_transcript.ndjson` | `F9C09F88E3B8480C44ADC62BA30C085A33044A6BFC1611839128C3F80EA5AD81` |
| `acp_elicitation`                | `apps/server/src/orchestration-v2/testkit/fixtures/acp_elicitation/registry_transcript.ndjson`                | `544A05A240A700ECAD527FA785E9B8ADF203FC8E93C48E9185E790BA86F103EE` |
| `multi_turn`                     | `apps/server/src/orchestration-v2/testkit/fixtures/multi_turn/registry_transcript.ndjson`                     | `B26C7BB7225D863AC7D14E001464D6E7DC479909136014B854F0AB1D21A0`     |

## 2026-11-27 Corrections & Build Learning

- **Clarification on `consec1`–`consec3` and `81D6C56A…`:** `consec1`–`consec3` (`09:26–09:27Z`) ran with `providerMode: "none"`, `provider: "SKIP"`, `install: "SKIP"` (core steps only, not `--replay` runs); `replay2` is `n=1`. At `§ Three consecutive installed runs`, `81D6C56A…` identifies the installed `Zain.exe` (paired with NSIS `609C7683…`), whereas later `31DE1055…` awaits a clean R0b re-run. Three consecutive `J01 --replay` runs on a single current R0b build remain open before promoting `Z-30` to `DONE`.
- **Build Learning:** Distinguish installed `Zain.exe` hashes from outer NSIS installer hashes, never extrapolate `n=1` `--replay` runs into `n=3` claims, and hash every NDJSON replay fixture into docs at creation time.
