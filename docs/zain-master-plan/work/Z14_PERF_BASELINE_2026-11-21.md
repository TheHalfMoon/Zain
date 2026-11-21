# Z-14 — Hardware-specific performance baseline (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **IN_PROGRESS** (Zain core metrics n=5; T3 blocked; some extras partial/fail)

## Harness

| Item              | Path / value                                                             |
| ----------------- | ------------------------------------------------------------------------ |
| Script            | `scripts/perf/z14-perf-baseline.ts`                                      |
| Installed exe     | `D:\zain-build\smoke-install\Zain.exe`                                   |
| Exe SHA-256       | `8EABE34907BFA65FAA391BB99F9C6E79807305254617BD88D07D08455C589EDD`       |
| CSV               | `D:\zain-build\perf\z14-baseline-2026-11-21T08-28-21-750Z.csv`           |
| Summary           | `D:\zain-build\perf\z14-summary-2026-11-21T08-28-21-750Z.csv`            |
| Machine JSON      | `D:\zain-build\perf\z14-machine-2026-11-21T08-28-21-750Z.json`           |
| Run log           | `D:\zain-build\perf\z14-run.log`                                         |
| Synthetic fixture | `D:\zain-build\perf\fixtures\synth-10000` (**10 000** files; not 50 000) |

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

| Metric                 |   n |                Median |                   p95 | Notes                                                                                   |
| ---------------------- | --: | --------------------: | --------------------: | --------------------------------------------------------------------------------------- |
| cold_start_ms          |   5 |                 11485 |                 14528 | Interactive = seeded thread item visible                                                |
| warm_start_ms          |   5 |                 11398 |                 11519 | Relaunch within 60 s of prior close                                                     |
| idle_rss_bytes         |   5 | 791334912 (~754.7 MB) | 793378816 (~756.6 MB) | Sum of `Zain` process WorkingSet64 after 60 s settle                                    |
| large_repo_open_ms     |   5 |                 11485 |                 14528 | Same as cold open on **10k** synthetic workspace (`SCALED_FIXTURE`)                     |
| terminal_open_ms       |   1 |                   179 |                   179 | Toggle drawer → terminal canvas; expand later                                           |
| git_status_refresh_ms  |   1 |                73.028 |                73.028 | Host `git status --porcelain` only (`HOST_GIT_ONLY`)                                    |
| diff_render_ms         |   1 |                   185 |                   185 | **OK** (Increment 2 probe) — Uncommitted scope + Refresh; 5k-line dirty file; see below |
| agent_turn_overhead_ms |   1 |                 12737 |                 12737 | Replay (dev) local stream; excludes remote model time                                   |

### Raw cold / warm / idle (for audit)

Cold ms: 13950, 14528, 11112, 10477, 11485  
Warm ms: 11398, 11014, 9773, 11519, 11502  
Idle RSS bytes: 792825856, 436649984, 776208384, 793378816, 791334912

(Idle run 2 is a low outlier; still included in median/p95.)

## Honest gaps / blockers

1. **T3 upstream comparison** — blocked pending founder download approval.
2. **50k-file fixture** — deferred; 10k synthetic used and labeled `SCALED_FIXTURE`.
3. **5 min idle** — used 60 s settle; re-run with `--idle-settle-ms 300000` when the machine is quieter.
4. **Diff render** — Increment 2 probe **PASS** (`185 ms`, n=1): open seeded thread → Diff → Uncommitted → Refresh → `DIFF_FIXTURE.txt` visible. Measures time-to-filename in Uncommitted file list (not full 5k-line patch paint). CSV `D:\zain-build\perf\z14-baseline-2026-11-21T12-59-06-907Z.csv`. Harness: `--diff-probe`, `openSeededThread` in `launchTimed`. Expand to n=5 on 10k fixture next.
5. **Terminal / agent-turn** — n=1 under RAM budget; not yet 5-run median/p95.
6. **File cache flush** — not performed (no admin helper).
7. **Background contention** — T3 Code + browsers + Defender active; numbers are still useful but not a clean isolated-account baseline.

## 09-PERFORMANCE-PLAN

Provisional absolute/ratio **thresholds** unchanged until T3 lands. Zain measured median/p95 written into §2 for GATE-PERF-01..05 where sampled.

## Next increments

- Founder: approve upstream T3 pin download → re-run harness with `--product` path for T3 (same account).
- Grow fixture to 50k or pin a public large repo commit.
- Expand diff-render to n=5 on the 10k fixture (Uncommitted path proven).
- Expand terminal + agent-turn to n=5.
- Optional: 5 min idle settle on a quieter session.
