# ZAIN-PERFORMANCE-BASELINE — Pre-Integration Host, Core & DeskGate Baseline (`Wave J-0`)

**Date:** 2026-12-07
**Measured Baseline Commit:** `ec3fd019` (`build/first-working`, immediately post Wave 2C-15 `H-04` + `dgB3`)
**Measurement Host:** Windows 11 x64 (`rustc 1.100.0`, `cargo 1.100.0`, `node v24.19.0`, `python 3.14.7`, `3.478 GB` free on `D:\`)

---

## 1. `zain-core.exe` Release Binary Baseline (`D:\zain-build\cargo-target\release\zain-core.exe`)

Measured directly with .NET `System.Diagnostics.Process` (`ProcessStartInfo`, pre-Jcode integration):

| Metric                                          | Run 1 (Cold) |      Run 2 |      Run 3 | Notes                                    |
| ----------------------------------------------- | -----------: | ---------: | ---------: | ---------------------------------------- |
| Cold CLI exit latency                           |   `27.07 ms` | `15.23 ms` | `14.19 ms` | Direct `zain-core.exe --help` / CLI exit |
| `--process-host` idle Working Set (`WS_MB`)     |    `3.92 MB` |          — |          — | Long-lived JSONL stdio worker idle RAM   |
| `--process-host` idle Private Bytes (`PRIV_MB`) |    `0.64 MB` |          — |          — | Minimal resident memory footprint        |

---

## 2. DeskGate + Core Mediation End-to-End Benchmarks (`Wave 2C-15` Measured)

Measured via `Wave2C15DeskGateSearch.test.ts` and the full 8-file `apps/server` test run (`--no-file-parallelism`):

### `DG_BENCHMARK_METRICS` (p50 / p95 vs R18 §6 Thresholds)

| Benchmark ID | Operation                                                       | Measured p50 | Measured p95 | Target Budget | Status                                         |
| ------------ | --------------------------------------------------------------- | -----------: | -----------: | ------------- | ---------------------------------------------- |
| `dgB1`       | Adapter/schema validation overhead                              |    `0.08 ms` |    `0.29 ms` | `<= 5 ms`     | **PASS**                                       |
| `dgB2`       | Core-mediated directory listing / read                          |    `4.14 ms` |    `4.82 ms` | `<= 25 ms`    | **PASS**                                       |
| `dgB3`       | Large-file framed stdio read (`fs_gate_read` / O(N) `Buffer[]`) |   `19.34 ms` |   `28.77 ms` | `<= 60 ms`    | **PASS** (improved from `50.54 ms` Wave 2C-14) |
| `dgB4`       | Core-mediated process launch + settle (Win)                     |   `52.24 ms` |   `65.41 ms` | `<= 250 ms`   | **PASS**                                       |
| `dgB5`       | Bounded PTY interaction round-trip                              |   `15.58 ms` |   `30.11 ms` | `<= 100 ms`   | **PASS**                                       |
| `dgB9`       | Core policy & ledger receipt cycle                              |   `23.61 ms` |   `24.81 ms` | `<= 300 ms`   | **PASS**                                       |
| `terminate`  | Graceful + Job Object process tree kill                         |  `254.63 ms` |  `257.21 ms` | `<= 1500 ms`  | **PASS**                                       |

### `DG_B8_METRICS` (H-04 Core-Mediated Warm-Cache Search)

| Run Mode                                                         | Measured p50 | Measured p95 | Target Budget | Status   |
| ---------------------------------------------------------------- | -----------: | -----------: | ------------- | -------- |
| Solo (`Wave2C15DeskGateSearch.test.ts`, `18.83 s` test duration) |  `228.59 ms` |  `237.38 ms` | `<= 1500 ms`  | **PASS** |
| Full 8-file server Vitest suite (`--no-file-parallelism`)        |  `915.45 ms` | `1433.69 ms` | `<= 1500 ms`  | **PASS** |

---

## 3. Code Index Baseline (`Z-28` / `GATE-CTX-01`, `50,002`-File Fixture)

Recorded prior to Jcode integration (`docs/zain-master-plan/work/Z28_LOCAL_CODE_INDEX_2026-12-04.md`):

- Initial offline index build: `41,172.3 ms` (`<= 10 min`)
- Incremental file-change update median: `261.3 ms` (`<= 2 s`)
- Text query median: `181.9 ms` (`<= 300 ms`)
- Tree-sitter symbol query median: `27.95 ms` (`<= 300 ms`)
- Egress captured: `0` bytes; `.gitignore`/`.zainignore` canary hits: `0`

---

## 4. Target Envelopes for Upcoming Jcode Native Engine Waves (`Waves J-1..J-6`)

| Metric                                                                       | Target Envelope                                                                                                                                                                                                                              | Wave Measured                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Incremental `D:\zain-build\cargo-target` compile disk delta                  | `< 450 MB` release delta (`< 600 MB` clean target budget); `383.48 MB` -> `1,212.16 MB` observed in `J-1` (`debug + release` tests + clippy)                                                                                                 | Wave J-1 (`1,212.16 MB` debug+release, `1.103 GB` free on `D:\`)                                                                                                                                                                                                                     |
| `zain-fuzzy` query latency                                                   | Picker (`<= 1k–3k` items): upstream `examples/bench.rs` (`3k x 7` = `191.56 ms` / `27.36 ms` avg); `bench_realistic.rs` (`9k`) `49.42–207.68 ms`; unindexed `100k` brute DP `2.34 s` p50 / `6.32 s` p99 (use Z-28 prefilter -> top-K rerank) | Wave J-1 (Observed & calibrated)                                                                                                                                                                                                                                                     |
| `zain-command-risk` classification latency                                   | `< 200 us` avg/p99 (`29.45 us` observed avg in `--release` post-IRP-1 hardening; `17.49 us` pre-hardening)                                                                                                                                   | Wave J-1 (`29.45 us` **PASS**)                                                                                                                                                                                                                                                       |
| `zain-engine` headless cold start                                            | `< 80 ms` (solo)                                                                                                                                                                                                                             | Wave J-2 (`19.92 ms` p50 solo warm-cache; `27.54–30.18 ms` cold-cache solo; `265.98 ms` under Windows host load; env-gated `ZAIN_J2_STRICT_BENCH` not forwarded by `vp` runner)                                                                                                      |
| `1,000` NDJSON round-trips over Windows Named Pipe                           | `< 250 ms` total (`< 0.25 ms` p50)                                                                                                                                                                                                           | Wave J-2 (Rust-to-Rust `--release`: `37.29–74.72 ms` / `37.29–74.72 us` avg; Node client -> Pipe solo: `120.21–215.82 ms` total, `0.088–0.181 ms` p50; loaded host: `802.91 ms` / `0.305 ms` p50)                                                                                    |
| Core-mediated engine tool call delta vs direct `DeskGateHost`                | `< 5 ms` p95                                                                                                                                                                                                                                 | Wave J-2 (Solo: `1.93–2.00 ms` p95 delta [`11.61–13.01 ms` direct vs `14.22–14.57 ms` engine p50]; pre-warmup: `5.75 ms`; Windows 10x CPU spike: `36.89 ms`)                                                                                                                         |
| Multi-session RSS scaling (`1 / 5 / 10 / 25 / 50 / 100` concurrent sessions) | `< 6 MB` marginal RSS/session; zero Windows handle leaks                                                                                                                                                                                     | Wave J-3 (`1/10/25/50/100` sessions on release `zain-engine.exe`: `4.63 / 4.64 / 4.71 / 4.77 / 4.83 MB` WorkingSet64, `0.0021 MB/session` marginal; `0.93 -> 1.14 MB` PrivateMemorySize64, `0.0021 MB/session` marginal; Rust `swarm_scaling` 100 isolated workers + `101`-cap pass) |
| Context compaction (`zain-compaction`, `128k` tokens)                        | `< 25 ms`                                                                                                                                                                                                                                    | Wave J-4 (`4.50 ms` measured on `296,789 -> 23,243` tokens; `4` non-evictable anchors preserved across repeated compactions)                                                                                                                                                         |
| Brain FTS5 retrieval (`50k` memories)                                        | `< 10 ms` p95                                                                                                                                                                                                                                | Wave J-4 (`0.938 ms` p50 / `1.778 ms` p95 across `50,001` Brain FTS5 rows with cached prepared statements, 16 MB cache, and `optimize`)                                                                                                                                              |
| UI render frame regression (`apps/web`) during 25-agent swarm stream         | `0` dropped frames (`web` bundle delta `< 5%`)                                                                                                                                                                                               | Wave J-5 (`0` dropped frames across `100` updates of `25` concurrent agents; `total_ms=121.428`, `max_frame_ms=14.611 < 16.67`; `apps/web` bundle delta `+20,387 bytes` / `+0.046%`)                                                                                                 |

---

## 5. Post-Integration Comparative Benchmark (`Wave J-6`)

For full pre-integration (`ec3fd019`) vs post-integration (`c2061d6b` / `Wave J-6`) release measurements and signoff evidence, see [`ZAIN-BENCHMARK-COMPARISON.md`](ZAIN-BENCHMARK-COMPARISON.md) and [`ZAIN-NATIVE-ENGINE-QUALIFICATION.md`](ZAIN-NATIVE-ENGINE-QUALIFICATION.md).
