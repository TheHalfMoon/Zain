# Z-14 — Hardware-specific performance baseline (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **DONE_UNREVIEWED** (Zain core n=5 + diff_render n=5 + terminal_open n=5 + agent_turn_overhead n=5 replay; remaining gaps: T3 **BLOCKED_PENDING_FOUNDER_APPROVAL**, 50k fixture, 5 min idle, file-cache flush; GATE-PERF-BASE **not fully met**)

## Harness

| Item              | Path / value                                                                                                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Script            | `scripts/perf/z14-perf-baseline.ts`                                                                                                                                                                                                     |
| Installed exe     | `D:\zain-build\smoke-install\Zain.exe`                                                                                                                                                                                                  |
| Exe SHA-256       | Core (`T08-28-21-750Z`): `8EABE34907BFA65FAA391BB99F9C6E79807305254617BD88D07D08455C589EDD`; subsequent `--diff-probe` / `--terminal-probe` / `--agent-probe` (`T13-29-56`, `T15-12-36`, `T15-24-55`): `D2D66AAD...` (Z-22/F1 rebuilds) |
| CSV               | `D:\zain-build\perf\z14-baseline-2026-11-21T08-28-21-750Z.csv`                                                                                                                                                                          |
| Summary           | `D:\zain-build\perf\z14-summary-2026-11-21T08-28-21-750Z.csv`                                                                                                                                                                           |
| Machine JSON      | `D:\zain-build\perf\z14-machine-2026-11-21T08-28-21-750Z.json`                                                                                                                                                                          |
| Run log           | `D:\zain-build\perf\z14-run.log`                                                                                                                                                                                                        |
| Synthetic fixture | `D:\zain-build\perf\fixtures\synth-10000` (**10 000** files; not 50 000)                                                                                                                                                                |

```powershell
. D:\Zain-Dev\docs\zain-master-plan\work\z08_build_shell.ps1
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/perf/z14-perf-baseline.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --out-dir D:\zain-build\perf `
  --iterations 5 --idle-settle-ms 60000 --file-count 10000 --diff-lines 5000
```

## Machine / conditions

| Item             | Value                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| CPU              | 13th Gen Intel Core i5-13420H                                                                               |
| RAM              | 16105.7 MB total; ~4.1 GB free at harness start                                                             |
| OS               | Windows_NT 10.0.26300                                                                                       |
| File-cache clear | SKIPPED (no admin EmptyStandbyList helper)                                                                  |
| Idle settle      | **60 s** (GATE-PERF-03 method says 5 min; shortened under time/RAM)                                         |
| Contention       | MsMpEng, Memory Compression, ChatGPT, Vivaldi, **T3 Code (Beta)**, Codex, Cursor — recorded in machine JSON |
| Electron         | One Zain instance at a time; kill between runs                                                              |

## Upstream T3

**BLOCKED_PENDING_FOUNDER_APPROVAL** — harness writes blocked CSV rows for every metric; no upstream download; no competitor comparison claimed. Final GATE thresholds remain provisional until the founder-approved pin is measured in the same isolated account.

## Zain results (installed build)

| Metric                 |   n |                Median |                   p95 | Notes                                                                                                |
| ---------------------- | --: | --------------------: | --------------------: | ---------------------------------------------------------------------------------------------------- |
| cold_start_ms          |   5 |                 11485 |                 14528 | Interactive = seeded thread item visible                                                             |
| warm_start_ms          |   5 |                 11398 |                 11519 | Relaunch within 60 s of prior close                                                                  |
| idle_rss_bytes         |   5 | 791334912 (~754.7 MB) | 793378816 (~756.6 MB) | Sum of `Zain` process WorkingSet64 after 60 s settle                                                 |
| large_repo_open_ms     |   5 |                 11485 |                 14528 | Same as cold open on **10k** synthetic workspace (`SCALED_FIXTURE`)                                  |
| terminal_open_ms       |   5 |                   168 |                   206 | **OK** — toggle drawer → terminal canvas; raw 182/168/159/166/206; see below                         |
| git_status_refresh_ms  |   1 |                73.028 |                73.028 | Host `git status --porcelain` only (`HOST_GIT_ONLY`)                                                 |
| diff_render_ms         |   5 |                   424 |                   433 | **OK** — Uncommitted + Refresh; 5k-line dirty on **10k** fixture; raw 424/427/248/433/281; see below |
| agent_turn_overhead_ms |   5 |                  9150 |                  9530 | **OK_REPLAY** — local showcase stream; raw 9150/9136/9106/9452/9530; see below                       |

### Raw cold / warm / idle (for audit)

Cold ms: 13950, 14528, 11112, 10477, 11485  
Warm ms: 11398, 11014, 9773, 11519, 11502  
Idle RSS bytes: 792825856, 436649984, 776208384, 793378816, 791334912

(Idle run 2 is a low outlier; still included in median/p95.)

## Honest gaps / blockers

1. **T3 upstream comparison** — blocked pending founder download approval.
2. **50k-file fixture** — deferred; 10k synthetic used and labeled `SCALED_FIXTURE`.
3. **5 min idle** — used 60 s settle; re-run with `--idle-settle-ms 300000` when the machine is quieter.
4. **Diff render** — Uncommitted probe **PASS** (n=5): median **424 ms**, p95 **433 ms** (raw 424, 427, 248, 433, 281). Path: open seeded thread → Diff → Uncommitted → Refresh → `DIFF_FIXTURE.txt` visible. Measures time-to-filename in Uncommitted file list (not full 5k-line patch paint). Fixture **10k** files (`SCALED` vs 50k). CSV `D:\zain-build\perf\z14-baseline-2026-11-21T13-29-56-396Z.csv`; summary `…T13-29-56-396Z.csv`. Harness: `--diff-probe --iterations 5 --file-count 10000 --diff-lines 5000`. Prior n=1 probe was 185 ms (`…T12-59-06-907Z`).
5. **Terminal open** — n=5 **PASS**: median **168 ms**, p95 **206 ms** (raw 182, 168, 159, 166, 206). Path: open seeded thread → Toggle terminal drawer → `[data-terminal-owner] canvas`. CSV `D:\zain-build\perf\z14-baseline-2026-11-21T15-12-36-608Z.csv`; summary `…T15-12-36-608Z.csv`. Harness: `--terminal-probe --iterations 5 --file-count 10000`. Prior n=1 probe was 179 ms (core run). GATE method asks for 10 opens; this is 5-run median/p95 for Z-14 contract parity.
6. **Agent-turn** — n=5 **PASS** (replay): median **9150 ms**, p95 **9530 ms** (raw 9150, 9136, 9106, 9452, 9530). Path: launch with `providerMode=replay` → open seeded thread → showcase replay turn to final assistant marker. Excludes remote model time by construction. CSV `D:\zain-build\perf\z14-baseline-2026-11-21T15-24-55-545Z.csv`; summary `…T15-24-55-545Z.csv`. Harness: `--agent-probe --iterations 5 --file-count 10000`. Prior n=1 was 12737 ms (core run). Earlier aborted probe `…T15-18-23-648Z` had 4/5 OK then fixture-DB open failure on iter 5 — discarded for the clean n=5 set.
7. **File cache flush** — not performed (no admin helper).
8. **Background contention** — T3 Code + browsers + Defender active; numbers are still useful but not a clean isolated-account baseline.
9. **GATE-PERF-BASE** — **not fully met**: T3 comparison still blocked; 50k fixture deferred; several gates still provisional / scaled.

## 09-PERFORMANCE-PLAN

Provisional absolute/ratio **thresholds** unchanged until T3 lands. Zain measured median/p95 written into §2 for GATE-PERF-01..05 where sampled. Agent-turn tracked line updated to n=5 replay.

## Diff-probe command (n=5)

```powershell
. D:\Zain-Dev\docs\zain-master-plan\work\z08_build_shell.ps1
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/perf/z14-perf-baseline.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --out-dir D:\zain-build\perf `
  --diff-probe --iterations 5 --file-count 10000 --diff-lines 5000
```

## Terminal-probe command (n=5)

```powershell
. D:\Zain-Dev\docs\zain-master-plan\work\z08_build_shell.ps1
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/perf/z14-perf-baseline.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --out-dir D:\zain-build\perf `
  --terminal-probe --iterations 5 --file-count 10000
```

## Agent-probe command (n=5)

```powershell
. D:\Zain-Dev\docs\zain-master-plan\work\z08_build_shell.ps1
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/perf/z14-perf-baseline.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --out-dir D:\zain-build\perf `
  --agent-probe --iterations 5 --file-count 10000
```

## Next increments

- Founder: approve upstream T3 pin download → re-run harness with T3 path (same account).
- Grow fixture to 50k or pin a public large repo commit.
- Optional GATE-PERF-04 expand terminal to 10 opens; optional 5 min idle settle on a quieter session.
- Do **not** claim GATE-PERF-BASE fully met until T3 + remaining scaled gaps close.

## 2026-11-27 Audit & Timing Fix Note

- Disclosed the binary SHA-256 split between the core baseline (`8EABE349...` at `T08-28-21-750Z`) and the later probe runs (`D2D66AAD...` at `T13-29-56`, `T15-12-36`, `T15-24-55`).
- Fixed `scripts/perf/z14-perf-baseline.ts` (`measureDiffRender`) so `t0 = performance.now()` starts immediately before clicking Refresh diff, with no `500 ms` `setTimeout` inside or before the timed window. Re-measurement on the R0b build remains open before promoting `Z-14` to `DONE`.
- **Build Learning:** Always start DOM/render latency timers strictly before triggering the refresh interaction and record exact per-run binary SHA-256 hashes when installers are rebuilt mid-sweep.
