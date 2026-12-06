# 09 — Performance Plan

```text
PRINCIPLE = targets come from measurements on the founder's machine against the upstream T3 release build, not from
            competitor marketing; every threshold below marked PROVISIONAL is replaced by Z-14's measured numbers
BASELINE  = V3 09 §3 benchmarks B1–B14 and budgets NF-01..NF-08 (F-15, C-21) remain; this plan adds hardware binding
```

## 1. Reference machine (measured 2026-11-08)

| Item              | Value                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| CPU               | Intel Core i5-13420H, 8 cores / 12 threads                                                              |
| Memory            | 15.7 GB                                                                                                 |
| GPU               | Intel UHD Graphics (integrated)                                                                         |
| Storage           | C: 200 GB (3.4 GB free), D: 257 GB (20 GB free); NVMe model not recorded                                |
| OS                | Windows 11 Home 10.0.26300                                                                              |
| Toolchain present | Node 24.19.0, pnpm 9.12.0, Rust 1.97.1 MSVC, VS Build Tools 2022, Windows SDK 10.0.26100, Python 3.14.7 |

Measurement conditions for every benchmark: AC power, no other build running, 5 runs, report median and p95, record
free RAM before each run. Background `cargo build --release` jobs from other projects were running on this machine
during the audit; Z-14 must check for and record such contention.

## 2. Metrics and thresholds

| Gate            | Metric                           | Method                                                                                                                        | Threshold                                                  | Zain measured (2026-11-21)                                                                                                                                                                                                 | Status                                                                              |
| --------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| GATE-PERF-01    | Cold start to interactive window | Reboot-free cold start: kill all Zain processes, clear OS file cache where possible, launch, wait for first interactive frame | ≤ 1.10 × donor baseline and ≤ 6 s                          | median **11485 ms**, p95 **14528 ms** (n=5)                                                                                                                                                                                | MEASURED_ZAIN — threshold still provisional (T3 blocked)                            |
| GATE-PERF-02    | Warm start                       | Relaunch within 60 s                                                                                                          | ≤ 1.10 × donor baseline and ≤ 3 s                          | median **11398 ms**, p95 **11519 ms** (n=5)                                                                                                                                                                                | MEASURED_ZAIN — threshold still provisional (T3 blocked)                            |
| GATE-PERF-03    | Idle memory, one project open    | Sum of working sets of all Zain processes after 5 min idle                                                                    | ≤ 1.15 × donor baseline and ≤ 1.2 GB                       | median **754.7 MB** (791334912 B), p95 **756.6 MB** (n=5); settle **60 s** not 5 min                                                                                                                                       | MEASURED_ZAIN — settle shortened under RAM/time; threshold provisional (T3 blocked) |
| GATE-PERF-04    | Terminal open                    | Median of 10 opens to prompt                                                                                                  | ≤ 700 ms                                                   | median **168 ms**, p95 **206 ms** (n=5; GATE method wants 10)                                                                                                                                                              | MEASURED_ZAIN_n5 — expand to 10 opens later; threshold provisional (T3 blocked)     |
| GATE-PERF-05    | Large repository                 | 50k-file fixture: open to interactive; git status refresh                                                                     | open ≤ 5 s; status ≤ 2 s                                   | open median **11485 ms** on **10k-file** synthetic (scaled); host `git status` **73 ms** (n=1)                                                                                                                             | SCALED_FIXTURE — 50k deferred; UI git refresh not instrumented                      |
| GATE-PERF-07    | Local completion                 | 20 prompts × 5 runs with a local FIM model                                                                                    | p50 ≤ 600 ms to first suggestion, else lane off by default | —                                                                                                                                                                                                                          | PROVISIONAL (Z-12)                                                                  |
| GATE-CTX-01     | Local index                      | 50k-file fixture: initial build, incremental update, query                                                                    | initial <= 10 min CPU-only; update <= 2 s; query <= 300 ms | 50,002 files offline (`2026-12-06`): initial `41,172.3 ms`; update median `261.3 ms`; text query median `181.9 ms`; symbol query median `27.95 ms`; `0` egress; `0` ignored canary hits (`z28-gate-ctx01-2026-12-04.json`) | MET in substance (held on Z-28 upstream F-17/Z-11)                                  |
| V3 C-21 / B13   | Effect overhead through the Core | p95 per mediated effect                                                                                                       | ≤ 25 ms (V3 NF-04)                                         | —                                                                                                                                                                                                                          | V3 budget                                                                           |
| V3 F-15 / B1–B3 | Offline and startup budgets      | V3 09 §3                                                                                                                      | V3 NF-01..03                                               | —                                                                                                                                                                                                                          | V3 budget                                                                           |

**Z-14 baseline run.** Harness `scripts/perf/z14-perf-baseline.ts`; CSV `D:\zain-build\perf\z14-baseline-2026-11-21T08-28-21-750Z.csv`;
installed `D:\zain-build\smoke-install\Zain.exe` SHA-256 `8EABE34907BFA65FAA391BB99F9C6E79807305254617BD88D07D08455C589EDD` for core baseline (`T08-28-21-750Z`) and `D2D66AAD...` for probe series (`T13-29-56`, `T15-12-36`, `T15-24-55`; `measureDiffRender` timer bug repaired `2026-11-27`, awaiting R0b re-measurement).
Upstream T3 comparison: **BLOCKED_PENDING_FOUNDER_APPROVAL** (no download). Contention during run included T3 Code (Beta), Cursor, browsers, Defender (~4.1 GB free at start).

**Tracked without gate (Z-14).** Agent-turn overhead (replay, excludes remote model): median **9150 ms**, p95 **9530 ms** (n=5, `--agent-probe`; CSV `…T15-24-55-545Z`). Diff render 5k-line dirty file (Uncommitted scope → filename visible): median **424 ms**, p95 **433 ms** (n=5, `--diff-probe` on 10k fixture; not full patch paint). Terminal open (`--terminal-probe`): median **168 ms**, p95 **206 ms** (n=5; CSV `…T15-12-36-608Z`). See `work/Z14_PERF_BASELINE_2026-11-21.md`. GATE-PERF-BASE **not fully met** (T3 blocked; 50k deferred).

**Why thresholds stay provisional until T3 lands.** The ratios against the upstream release build (1.10× and 1.15×) bound Zain's
added cost, since a fork should not be much slower than its donor. Absolute ceilings stay loose for a 16 GB laptop with an
integrated GPU. **Final thresholds** are min(absolute ceiling, upstream median × ratio), set from Z-14 once the founder
approves the upstream pin download, so no gate can pass itself. The 50k-file fixture remains a pinned large public
repository (or honest synthetic scale recorded in Z-14). The local completion model and quantization are named in Z-12.

## 3. Additional measurements without gates (tracked for regressions)

| Measurement                                                 | Why                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| Agent-turn overhead excluding model time                    | Shows the cost of orchestration, checkpoints and (from R1) Core mediation |
| Diff render for 5k changed lines                            | Diff review is a core journey                                             |
| Checkpoint capture and restore time on the 50k-file fixture | Revert must stay usable on large repositories                             |
| Memory after 8 h of agent activity                          | Long-running stability                                                    |
| Shutdown time and orphaned processes after quit             | Child-process cleanup (ProcessHost from R1)                               |
| Installer size, install time and uninstall residue          | J01, GATE-PKG-02                                                          |
| Cold build wall time, peak RAM and disk for Q-04            | Feeds GATE-RES-01's measured threshold                                    |

## 4. Real desktop tests, not mocks

Every performance and journey test runs against the installed NSIS build in the isolated account (Z-09), driven by
Playwright for Electron or OS-level scripts. Component-level microbenchmarks may supplement these tests but cannot
replace them. Results are stored as CSV with the installer SHA-256 and the machine description.
