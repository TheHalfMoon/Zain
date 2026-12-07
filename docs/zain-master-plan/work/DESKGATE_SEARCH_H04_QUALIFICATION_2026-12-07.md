# Wave 2C-15 Qualification Report — DeskGate Search Adapters (`H-04`) & `dgB3` Optimization

Date: 2026-12-07  
Workspace: `D:\Zain-Dev` (`build/first-working`, base `f4e21983`)  
Specs: `specs/008-wepld-v3-unified-replan/research/R18_DESKGATE.md`, `specs/008-wepld-v3-unified-replan/14_TASK_CATALOG.md`, `docs/zain-master-plan/12-TEST-QA-AND-DEFINITION-OF-DONE.md`  
Independent Review Verdict: `PASS` (`work/REVIEW_WAVE2C15_H04_2026-12-07.md`, IRP-1 Round 3 `d76b2df1`)

---

## 1. Scope Implemented (`H-04` + `dgB3` / IPC Optimization)

- **`@thehalfmoon/deskgate` (`packages/deskgate/src/`):**
  - Added `packages/deskgate/src/search/searchState.ts` (`validateSearchFilePattern`, `paginateSearchResults`, `parseRipgrepJsonLine`, linear-time `matchesSearchFilePattern` globbing supporting `**`, `*`, and `?` with zero `RegExp` backtracking) and exported it through `packages/deskgate/src/index.ts`.
  - Added `start_search`, `get_more_search_results`, `stop_search`, and `list_searches` schemas, tool descriptions, `DeskGateHostShape` / `DeskGateBypassFlags` (`skipSearchResultRealpathFilter`), `ServerDeskGateToolkit` entries, and adapters (`schemas.ts`, `descriptions.ts`, `host.ts`, `tools.ts`, `adapters.ts`).
  - Updated `apps/server/src/provider/agentContextBudget.json` (`mcpToolListJsonBytes`: `58302` -> `60744`).
- **Rust Core & `ProcessHost` (`crates/core/src/{host_cli.rs,policy.rs}`, `apps/server/src/process/ProcessHost.ts`, `apps/server/src/fsGate/FsGate.ts`):**
  - Added read-only `fs_gate_read` op in `--process-host` (`host_cli.rs:1474-1541`) allowlisting only `stat`, `stat_metadata`, `list_directory`, `read`, `batch_read` with `allow_cloud_reparse=false` and `quota_override=None`; routed `FsGate` read-only ops through `ProcessHost.fsGateRead`.
  - Added `is_ripgrep_read_only_search` (`crates/core/src/policy.rs:511-520`) permitting `process.spawn` with `read_only_search` scope + `tool == "ripgrep"` under `PermissionMode::Auto` without weakening Step 1/2/3/4/4b/6/Manual security floors.
  - Replaced quadratic `StringDecoder`/`#stdoutRemainder` accumulation in `ProcessHost.ts` (`282-308`) with O(N) `Buffer[]` newline framing and changed `emit_json_line` (`host_cli.rs:876-884`) to single-buffer `serde_json::to_vec` + `write_all` + `flush`.
- **Host Search Bridge & ConPTY Race Fix (`apps/server/src/deskgate/DeskGateHostLive.ts`, `apps/server/src/mcp/toolkits/deskgate/handlers.ts`):**
  - Wired `startSearch`, `getMoreSearchResults`, `stopSearch`, and `listSearches` with dual Core mediation (`fs.read` via `fsGate.statMetadata` on all search roots including `"."` and external dirs + `process.spawn` with `read_only_search` and secret-redacted proposals), `--no-config` + `--no-follow` + `RIPGREP_CONFIG_PATH: ""`, non-CWD `resolveRipgrepBinary`, per-session `realpathSync.native` caching (`isRealPathWithinRoot`), O(N) `Buffer[]` stdout framing, `Effect.onInterrupt` + idempotent `finalizeSession` lifecycle cleanup, bounded `searchSessions` (cap 128), and bounded background `forkDetach` deadline (`60s` floor).
  - Fixed ConPTY prompt-wait race in `waitForSessionSettled` using monotonic `evictedLines + completedLines` baseline tracking and saturated-buffer detection, plus exhaustive `permissionModeForCaller` `"manual"` fallback.

---

## 2. Deterministic Verification Results (Post-Final-Edit)

- **Rust Core (`cargo build --release -p zain-core`, `task-27948` & `task-27976`):**
  - `zain_core` lib unit tests: `20 passed; 0 failed` (`35 filtered out`)
  - `c25_process_host` (`--test-threads=1`): `4 passed; 0 failed`
  - `h08_fs_gate` (`--test-threads=1`): `2 passed; 0 failed`
  - `c20_recovery_harness`, `c26_reconcile_contracts`, `k04_k08_review_core`: `1/1` each (`3/3` passed).
- **Static & Governance Boundaries (`task-28439` & `task-28444`):**
  - `corepack pnpm run check:deskgate-imports`: `PASS: scanned=14 violations=0`
  - `corepack pnpm run check:process-host-imports`: `PASS: scanned=3091 allowlisted=28 violations=0`
  - `corepack pnpm run r1:claims:check`: `PASS`
  - Typechecks (`@thehalfmoon/deskgate`, `@thehalfmoon/shared`, `apps/server/tsconfig.json --singleThreaded`, and strict `--exactOptionalPropertyTypes` on `Wave2C15DeskGateSearch.test.ts`): `0 errors` (`ALL_TSC_PASS=0`)
  - `corepack pnpm exec vp lint`: `0 errors`
  - `KNIP_DISABLE_RAW_TRANSFER=1 corepack pnpm run knip:check`: `exit 0`
- **Unit & Qualification Suites (`task-28439` & `task-28397`):**
  - `corepack pnpm --filter @thehalfmoon/deskgate test`: `1 passed (1)` file, `7 passed (7)` tests
  - Server Vitest (`8/8` files sequentially): `FsGate.test.ts`, `ProcessHost.test.ts`, `McpHttpServer.test.ts`, `McpToolAccess.test.ts`, `AgentContextBudget.test.ts`, `Manager.test.ts`, `Wave2C14DeskGateQualification.test.ts`, `Wave2C15DeskGateSearch.test.ts` — **`8 passed (8)` files, `188 passed (188)` tests**.

---

## 3. Benchmark Results (`DG_BENCHMARK_METRICS` & `DG_B8_METRICS`)

| Benchmark                                                 | Measured p50 (ms) | Measured p95 (ms) | Target                | Run / Notes                                                                                   |
| --------------------------------------------------------- | ----------------: | ----------------: | --------------------- | --------------------------------------------------------------------------------------------- |
| `DG-B1` (adapter overhead)                                |              0.08 |              0.29 | `p95 <= 5 ms`         | `task-28439` PASS                                                                             |
| `DG-B2` (`list_directory` 200 entries)                    |              4.14 |              4.82 | `p95 <= 25 ms`        | `task-28439` PASS                                                                             |
| `DG-B3` (`read_file` 1 MB, after O(N) Buffer framing fix) |         **19.34** |         **28.77** | `p95 <= 60 ms`        | `task-28439` PASS (down from `129.53 ms` initial regression & `50.54 ms` Wave 2C-14 baseline) |
| `DG-B4` (`start_process` first byte)                      |             52.24 |             65.41 | `p95 <= 250 ms` (Win) | `task-28439` PASS                                                                             |
| `DG-B5` (`interact_with_process` round-trip)              |             15.58 |             30.11 | `p95 <= 100 ms`       | `task-28439` PASS                                                                             |
| `DG-B8` (`start_search` 400-file warm cache, solo)        |        **228.59** |        **237.38** | `p95 <= 1500 ms`      | `task-28397` PASS                                                                             |
| `DG-B8` (`start_search` warm cache, 8-file suite)         |            915.45 |           1433.69 | `p95 <= 1500 ms`      | `task-28439` PASS                                                                             |
| `DG-B9` (`edit_block` 10 KB)                              |             23.61 |             24.81 | `p95 <= 300 ms`       | `task-28439` PASS                                                                             |
| Process tree termination (`force_terminate`)              |            254.63 |            257.21 | `<= 1500 ms`          | `task-28439` PASS                                                                             |
