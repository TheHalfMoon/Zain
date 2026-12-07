# ZAIN-NATIVE-ENGINE-ARCHITECTURE — Phase 2 Google EGM Architecture Qualification

**Date:** 2026-12-07
**Zain Baseline Commit:** `ec3fd019` (`build/first-working`)
**Upstream Reference:** `1jehuang/jcode` (`ac93e870127dbe67ce4583a62c7759156e264656`, MIT)
**Architecture Status:** **QUALIFIED BY 4-PERSONA GOOGLE EGM PANEL** (`egm-design` `3d1983d0`, `egm-zoom-out` `6177d121`, `egm-codebase-details` `8dc78478`, `egm-implementation-readiness` `065766a8`)

---

## 1. Core Architectural Decision

Zain adopts the composite **Option 2 + Option 6 + Option 7 Architecture** over its existing Trusted Computing Base (`crates/core` `zain-core` + `apps/server` `CoreBridgeService` / `DeskGateHost` / `orchestration-v2`):

1. **Option 2 (Core Spine):** Transplant only the lean, pure-Rust domain foundation crates from `1jehuang/jcode` (~15–17 crates, `~15k–33.5k` LOC — a **96.8% LOC reduction** from Jcode's `1,038,825` LOC workspace) renamed under `crates/engine/zain-*`.
2. **Option 6 (Control Plane & Multi-Agent Orchestration):** Port Jcode's deterministic interrupt signals (`InterruptSignal` / `SoftInterruptQueue`), bounded swarm DAGs (`VersionedPlan` / `SwarmTaskProgress`), context compaction (`zain-compaction`), fuzzy matching (`zain-fuzzy`), and Windows-hardened blast-radius shell risk classifier (`zain-command-risk`) into Zain's control plane while keeping Zain's existing `provider-opencode`, `provider-pi`, `provider-acp`, `effect-codex-app-server`, and data-class Model Gateway intact.
3. **Option 7 (Gated Replacement):** Retire redundant ad-hoc TypeScript helpers (e.g., heuristic compaction, naive string risk checks, ad-hoc fuzzy pickers) **only after** golden-vector tests prove strict superiority on Windows 11 x64 + POSIX.

---

## 2. Adversarial 7-Option EGM Evaluation Matrix (`egm-design`)

Scores: `1` = Catastrophic / Blocker, `5` = Optimal.

| Option                                              | Perf | Mem | Start | Maint | X-Plat | Sec/Core | Disk(3.5G) | Recov | Test | Cost | Ext | NoDup | **Avg** | Verdict                                                       |
| --------------------------------------------------- | ---: | --: | ----: | ----: | -----: | -------: | ---------: | ----: | ---: | ---: | --: | ----: | ------: | ------------------------------------------------------------- |
| **1. Full 97-crate transplant**                     |    3 |   1 |     1 |     1 |      1 |        1 |          1 |     1 |    1 |    1 |   2 |     1 | **1.3** | **BLOCKER** (ENOSPC on 3.48 GB `D:\`, telemetry, 1M LOC dup)  |
| **2. Selective pure-Rust P0/P1 crates**             |    5 |   5 |     5 |     4 |      4 |        5 |          4 |     5 |    5 |    4 |   5 |     4 | **4.6** | **ADOPT (Core spine)**                                        |
| **3. Jcode native sidecar process**                 |    4 |   2 |     2 |     2 |      1 |        1 |          1 |     2 |    2 |    3 |   2 |     1 | **1.9** | **REJECT** (unmediated tools, Windows breaks, split-brain)    |
| **4. Direct in-process Jcode runtime**              |    4 |   2 |     2 |     1 |      1 |        1 |          1 |     2 |    2 |    1 |   2 |     1 | **1.7** | **REJECT** (contaminates `#![forbid(unsafe_code)]` TCB)       |
| **5. Shared runtime + TS bindings (`harness-api`)** |    4 |   3 |     3 |     3 |      2 |        2 |          2 |     3 |    3 |    3 |   4 |     2 | **2.8** | **REJECT AS-IS** (`unix`-gated daemon; rebuild Windows-first) |
| **6. Zain providers + Jcode orchestration**         |    4 |   4 |     4 |     4 |      5 |        5 |          5 |     5 |    4 |    4 |   5 |     4 | **4.4** | **ADOPT (Control plane)**                                     |
| **7. Replace redundant components**                 |    4 |   4 |     4 |     5 |      4 |        5 |          5 |     4 |    4 |    3 |   4 |     5 | **4.3** | **ADOPT (Gated by parity tests)**                             |

---

## 3. Target System Topology & Trust Boundary

```text
+-----------------------------------------------------------------------+
| Zain Desktop (Electron 44) & Web (React 19 + Monaco 0.57)            |
+----------------------------------+------------------------------------+
                                   | Typed RPC / WS
+----------------------------------v------------------------------------+
| Zain Server (Node 24 / Effect) — PEP & Durable State (`statev2`)      |
| - orchestration-v2, Model Gateway (Z-11), Code Index (Z-28 + FTS5)    |
| - Providers: Codex AppServer, ACP, OpenCode, Pi, + Native Engine Hub  |
| - NativeEngineService (@thehalfmoon/native-engine-client)             |
+-------------+------------------------------------+--------------------+
              | NDJSON (Win Named Pipe / UDS)      | Effect Proposals
              | (zain-transport + bearer token)    | (CoreBridgeService)
+-------------v-------------------+   +------------v--------------------+
| crates/engine/* (`zain-engine`) |   | crates/core (`zain-core`) — TCB |
| - zain-agent-runtime / plan     |   | - PolicyEngine (deny-overrides) |
| - zain-swarm / compaction       |   | - LedgerStore (SQLite =0.43.0)  |
| - zain-command-risk (advisory)  |   | - FsGate (kernel handle confin.)|
| - ZERO direct OS fs/shell exec! |   | - ProcessHost (Win Job Object)  |
+---------------------------------+   +---------------------------------+
```

### Mandatory Mediation Invariants

1. **Zero Unmediated Tool Execution:** `zain-engine` NEVER calls `std::process::Command` or direct destructive FS syscalls. Every tool invocation emits a `ToolEffectRequest` through `NativeEngineService` -> `CoreBridgeService.proposeEffect` -> `dispatchEffect` -> `FsGate` / `ProcessHost` / `DeskGateHost` -> `reportEffect` with `fencing_epoch` validation.
2. **`zain-command-risk` Is Advisory/Escalatory Only:** Risk scoring feeds `crates/core/src/policy.rs` as an input signal (`Safe`..`Catastrophic`) and **never** downgrades `zain-core` unconditional `MANDATORY_CRITICAL_SCOPES` deny/ask rules.
3. **Single SQLite Dependency Line:** `crates/core` owns `rusqlite = "=0.43.0"`. Imported engine crates either use zero SQLite or align strictly on `=0.43.0`; durable session/outbox state remains in `apps/server` (`statev2.sqlite`) and `crates/core` (`LedgerStore`).

---

## 4. Top 5 Catastrophic Failure Modes & Hard Mitigations

| #   | Severity    | Failure Mode                                                            | Hard Mitigation Verified by EGM                                                                                                                                                                                                                                     |
| --- | ----------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Blocker** | **Build Disk (`ENOSPC`) / OOM on `3.478 GB` free `D:\`**                | Reject `jcode-base`/`jcode-app-core`/`aws-sdk`/`tract`/`rquickjs` default builds; enforce `CARGO_TARGET_DIR=D:\zain-build\cargo-target`, `CARGO_PROFILE_DEV_DEBUG=0`, `CARGO_INCREMENTAL=0`, and `< 600 MB` incremental `target/` delta.                            |
| 2   | **Blocker** | **Unmediated Execution Bypass (`FsGate`/`ProcessHost`/`PolicyEngine`)** | Forbid direct FS/shell execution inside `crates/engine/*`; enforce `ZAIN_REQUIRE_CORE_MEDIATION=1` and fencing epoch abort checks (`ADR-007`).                                                                                                                      |
| 3   | **Blocker** | **Windows Silent Safety Blindness in `jcode-command-risk`**             | Port `paths.rs` & `lib.rs` to normalize `\`, read `USERPROFILE`/`%TEMP%`, protect `C:\Windows`/`C:\Users`/`%APPDATA%`, and classify PowerShell/CMD destructive verbs (`Remove-Item`, `rd /s /q`, `del`, `format`, `diskpart`, `-EncodedCommand`) before any wiring. |
| 4   | **Blocker** | **Silent External Telemetry (`telemetry.jcode.sh`)**                    | Hard-ban `jcode-telemetry-core`, `reqwest` default telemetry, and upstream URLs via automated `cargo tree` / grep CI gates across `crates/**`.                                                                                                                      |
| 5   | **Major**   | **Split-Brain State & Windows Named Pipe Auth / Parity**                | Bind `zain-engine` pipes with owner-only DACL + `PIPE_REJECT_REMOTE_CLIENTS` + per-launch bearer token; pin identical Rust/TS `\\.\pipe\<stem>-<sha256[0..16]>` golden vectors; probe sockets via `net.createConnection` rather than `fs.existsSync`.               |

---

## 5. Phased Execution Blueprint (Waves J-0 to J-6)

- **Wave J-0 (Current — Completed & Publishing):** Close Wave 2C-15 (`H-04` DeskGate Search + `dgB3` framing optimization -> `ec3fd019`), publish `THIRD_PARTY/jcode/{LICENSE,PROVENANCE.md}` and Phase 1–2 canonical engineering docs, establish `ZAIN-PERFORMANCE-BASELINE.md`.
- **Wave J-1 (`Phase 3`):** Transplant lean Rust foundation crates under `crates/engine/zain-*` cleanly on native Windows x64 (`edition = "2024"`, root `[workspace.lints]`, Windows-hardened `zain-command-risk`, zero-`jcode-sys` async `zain-transport` + UDS/Named Pipe framing, stripped `zain-harness-api` + `zain-provider-core`). Gate: `< 450 MB` compile delta, `zain-fuzzy` `< 15 ms` p99 (100k paths), `zain-command-risk` `< 200 us` p99.
- **Wave J-2 (`Phase 4`):** Build headless `crates/engine/zain-engine` (Windows-first multi-session daemon) + `packages/native-engine-client` + `NativeEngineService.ts` wired through `CoreBridgeService` -> `FsGate`/`ProcessHost`/`DeskGateHost` (`ZAIN_REQUIRE_CORE_MEDIATION=1`).
- **Wave J-3 (`Phase 5–6`):** Wire `zain-provider-core` failover/routing into Zain Model Gateway (`packages/provider-core`) + bounded swarm coordinator/worker/reviewer scheduler (`zain-swarm` + `git_topology` + `verifyRoleIndependence`); stress-test `1..100` concurrent sessions (`< 6 MB` marginal RSS/session).
- **Wave J-4 (`Phase 7`):** Wire `zain-compaction` (preserving open `CoreEffect` anchors, `< 25 ms` at 128k tokens) + `zain-memory-types` into Server SQLite Brain FTS5 (`< 10 ms` p95 at 50k memories) + Z-28/H-04 search integration.
- **Wave J-5 (`Phase 8–9`):** Transplant `zain-todo-policy` + controlled Core-gated autonomous loop (`openPlanSession` -> worktree -> `ProcessHost` verify -> `CoreApprovalSubmit`) + Desktop/Web Native Engine toggle, Swarm DAG board, and Context inspector.
- **Wave J-6 (`Phase 10–13`):** Cross-platform CI (`windows-latest`, `macos-latest`, `ubuntu-latest`), comparative pre/post benchmarks (`1..100` sessions), Alibaba `open-code-review` (`ocr`) + `ps-review` panel (`0` Blocker/Major findings), and final `ZAIN-NATIVE-ENGINE-QUALIFICATION.md`.
