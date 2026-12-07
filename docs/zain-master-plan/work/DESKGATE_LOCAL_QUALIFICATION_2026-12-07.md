# Wave 2C-14 Qualification Report — DeskGate Local (`H-01`, `H-02`, `H-03`, `H-05`)

Date: 2026-12-07  
Workspace: `D:\Zain-Dev` (`build/first-working`)  
Specs: `specs/008-wepld-v3-unified-replan/research/R18_DESKGATE.md`, `docs/zain-master-plan/specs/19_COMPONENT_SECURITY_REVISIONS.md`, `docs/zain-master-plan/specs/23_ACCEPTANCE_TEST_REGISTRY.md`  
Independent Review Verdict: `PASS` (`REVIEW_WAVE2C14_DESKGATE_2026-12-07.md`, IRP-1 Round 3 `2d8da7e2`)

---

## 1. Scope Implemented

- **`H-01` (`packages/deskgate` + Server `/mcp` DeskGate toolkit):**
  - Ported upstream schema/description/helper modules into `@thehalfmoon/deskgate` (`packages/deskgate/src/`): `schemas.ts`, `descriptions.ts`, `adapters.ts`, `tools.ts`, `host.ts`, `fs/lineEndings.ts`, `fs/readers.ts`, `fs/resolveTarget.ts`, `edit/editBlock.ts`, `process/outputPaging.ts`, `process/processState.ts`, `THIRD_PARTY_NOTICES.md`.
  - Registered DeskGate MCP toolkit on `/mcp` in `apps/server/src/mcp/McpHttpServer.ts` and `apps/server/src/mcp/toolkits/deskgate/handlers.ts` with caller resolution (`agent-thread`, `outside-mcp`, `user`) wired in `apps/server/src/server.ts` (with `RuntimeLayer.layerProjectService`).
  - Enforced static import isolation (`DG-N10`): `packages/deskgate` holds no runtime deps beyond `@thehalfmoon/contracts` and `effect`, guarded by `scripts/check-deskgate-imports.mjs` and `vite.config.ts` `oxlint` `eslint/no-restricted-imports` rules.
  - Configured `apps/server/src/deskgate/DeskGateHostLive.ts` as the pure host bridge (no second policy store, config file, blocklist, or telemetry egress).

- **`H-02` (Filesystem Adapters & Core `zain-core --fs-gate-serve`):**
  - Implemented `read_file`, `read_multiple_files`, `write_file`, `edit_block`, `create_directory`, `move_file`, `list_directory`, and `get_file_info` routed through Core PEP (`mediateAndExecute`) and executed via Rust Core `FsGate` (`crates/core/src/fs_gate.rs`, `host_cli.rs`, `apps/server/src/fsGate/FsGate.ts`).
  - Added persistent stdio worker `zain-core --fs-gate-serve` (`host_cli.rs`) with O(N) newline search and 256 KB pipe pump in `FsGate.ts` to eliminate per-call spawn overhead while retaining fail-closed Core handle confinement (`O_NOFOLLOW`, `O_NONBLOCK`, `ELOOP_ERRNO`, non-clobbering `linkat`, post-replace `file_id` check, `fdopendir`/`openat` directory listing, Windows `CREATE_NEW`/atomic replace/volume reserve/reparse checks).
  - Updated `crates/core/src/reconcile_contracts.rs` and `crates/core/src/effect_engine.rs` for `fs.mkdir` and `fs.move` reconciliation contracts and delimited redaction-placeholder recognition (`is_redacted_value_prefix`).

- **`H-03` (Process & Terminal Adapters + Core `initial_terminal_input` & `core-mediated` Dispatch Binding):**
  - Implemented `start_process`, `interact_with_process`, `read_process_output`, `force_terminate`, `list_sessions`, `list_processes` (`ownedByZain` default + Core-mediated `process.list_system` with `tasklist.exe`/`ps` when `includeSystem: true`), `kill_process` (ownership-scoped to caller's Zain-owned active PIDs + `process.signal`), `get_config`, and fixed refusal on `set_config_value`.
  - Added optional `shell` forwarding in `packages/contracts/src/terminal.ts` and `apps/server/src/terminal/Manager.ts`, plus `apps/server/src/terminal/shellResolve.ts` (blocking CWD binary planting on Windows and rejecting non-interactive shells) and shared `apps/server/src/terminal/outputPaging.ts` (`50 MB` global / `10 MB` session caps, negative tail offset paging).
  - Enforced secret redaction (`redactTerminalInputForProposal`) on `terminal.input` and `process.spawn` proposal metadata, and added `initial_terminal_input` scope enforcement in `crates/core/src/policy.rs` plus `core-mediated` open-dispatch verification in `CoreSeamMediation.ts` and `Manager.ts` (so `start_process` with non-empty command validates a single Core grant cleanly across `outside-mcp` + locked WebAuthn `T3` while enforcing `terminal.input` `Blocked`/`Ask` rules).
  - Recorded `executionContextCoverage: "UNKNOWN"` via `coreBridge.recordExecutionContext` for DeskGate PTY sessions (`H-03`, `17 §2`).

- **`H-05` (Acceptance, Negative/Mutation Controls, and Performance Qualification):**
  - Qualified positive suite (`DG-P01..P05`, `DG-P08`, `/mcp` surface, process tree teardown, buffer eviction caps, shell resolution) and negative/mutation suite (`DG-N01..N11`, `DG-N13..N16`, `OPID-02`) in `apps/server/src/security/Wave2C14DeskGateQualification.test.ts` and `packages/deskgate/src/deskgate.unit.test.ts`.

---

## 2. Deterministic Verification Results (Post-Final-Edit Run `task-27682`)

All checks exited with code `0` after the final code edit:

- **Rust Core tests (`cargo test -p zain-core -- fs_gate policy effect_engine reconcile_contracts h08_fs_gate`):**
  - `zain_core` lib unit tests: `19 passed; 0 failed` (`35 filtered out`)
  - `c20_recovery_harness`: `1 passed; 0 failed` (`4 filtered out`)
  - `c26_reconcile_contracts`: `1 passed; 0 failed`
  - `h08_fs_gate`: `1 passed; 0 failed` (`1 filtered out`)
  - `k04_k08_review_core`: `1 passed; 0 failed` (`1 filtered out`)
  - Release binary rebuilt (`cargo build --release -p zain-core`).
- **Static & Governance Boundaries:**
  - `corepack pnpm run check:deskgate-imports`: `DG-N10 DeskGate import gate PASS: scanned=13 violations=0`
  - `corepack pnpm run check:process-host-imports`: `PH-07 process/host import gate PASS: scanned=3090 allowlisted=28 violations=0`
  - `corepack pnpm run r1:claims:check`: `R1 bounded-claims check PASS: generated doc matches R1_QUALIFICATION_MANIFEST.`
  - Typechecks (`tsc --noEmit` on `@thehalfmoon/deskgate`, `@thehalfmoon/contracts`, `zain`): `0 errors`
  - `corepack pnpm run lint`: `0 errors`
  - `corepack pnpm run knip:check`: `exit 0`
- **Unit & Qualification Suites:**
  - `corepack pnpm --filter @thehalfmoon/deskgate test`: `1 passed (1)` file, `6 passed (6)` tests
  - Server Vitest (`FsGate.test.ts`, `McpHttpServer.test.ts`, `McpToolAccess.test.ts`, `AgentContextBudget.test.ts`, `Manager.test.ts`, `Wave2C14DeskGateQualification.test.ts`): `6 passed (6)` files, `182 passed (182)` tests.

---

## 3. Latency Benchmark Results (`DG_BENCHMARK_METRICS` vs `R18 §6`)

Measured on Windows (`win32`) in `Wave2C14DeskGateQualification.test.ts` (`task-27682`):

| Benchmark                                    | Measured p50 (ms) | Measured p95 (ms) | R18 §6 Target            | Status |
| -------------------------------------------- | ----------------: | ----------------: | ------------------------ | ------ |
| `DG-B1` (adapter overhead)                   |              0.06 |              0.32 | p95 <= 5 ms              | PASS   |
| `DG-B2` (`list_directory` 200 entries)       |              3.20 |              4.33 | p95 <= 25 ms             | PASS   |
| `DG-B3` (`read_file` 1 MB)                   |             33.94 |             50.54 | p95 <= 60 ms             | PASS   |
| `DG-B4` (`start_process` first byte)         |             75.36 |             97.33 | p95 <= 250 ms (Win)      | PASS   |
| `DG-B5` (`interact_with_process` round-trip) |             17.46 |             34.29 | p95 <= 100 ms            | PASS   |
| `DG-B9` (`edit_block` 10 KB)                 |             27.68 |             39.82 | p95 <= 300 ms            | PASS   |
| Process tree termination (`force_terminate`) |            261.30 |            268.72 | Graceful kill <= 1500 ms | PASS   |

_(Also covered in unit/qualification assertions: `DG-B6` `start_process` timeout cap <= 50,000 ms and `DG-B7` output buffer eviction caps 50 MB total / 10 MB per-session.)_
