# ZAIN-JCODE-SOURCE-AUDIT — `1jehuang/jcode` Phase 1 Reverse-Engineering Audit

**Date:** 2026-12-07
**Zain Baseline Commit:** `ec3fd019` (`build/first-working`, post Wave 2C-15)
**Donor Source:** `https://github.com/1jehuang/jcode`
**Pinned Donor Commit:** `ac93e870127dbe67ce4583a62c7759156e264656` (`2026-12-07T09:08:41Z`, Cargo workspace `1.5.0`, tag `v1.4.0`)
**Archive Verification:** `D:\zain-build\donors\jcode-ac93e870127d.tar.gz` (`185,992,108` bytes, SHA-256 `c04ff22f820fea3d2733637fea00bee374b5b1dd31efec4c24ffcc7a95a27773`)
**License:** MIT (`Copyright (c) 2025 Jeremy Huang`), verbatim preserved at [`LICENSE`](file:///D:/Zain-Dev/third_party/jcode/LICENSE)

---

## 1. Executive Summary

Automated reverse-engineering of `D:\zain-build\donors\jcode` (`Cargo.toml`, all member `Cargo.toml` manifests, `Cargo.lock`, `.cargo/config.toml`, `LICENSE`, and all Rust source files) establishes:

- **Workspace scale:** `97` Cargo workspace members, `2,559` `.rs` files, `1,038,825` non-blank LOC, `14,096` `#[test]` functions, and `1,015` packages in `Cargo.lock` (`edition = "2024"`, root version `1.5.0`).
- **Two-part split monolith at the core:** `jcode-base` (`411` files, `171,474` LOC, `2,462` tests) + `jcode-app-core` (`528` files, `200,456` LOC, `2,375` tests) re-export `pub use jcode_base::*` and account for `371,930` LOC (`35.8%` of total LOC). Including transitive internal crates, the full `P0` closure expands to `59` crates (`62` crates with `P0+P1` SDK/server additions).
- **Large redundant TUI & vendor footprint:** `jcode-tui` (`686` files, `290,075` LOC, `3,911` tests) plus `jcode-tui-*` helper crates and vendored `ratatui-core` (`20,342` LOC) / `ratatui-widgets` (`25,929` LOC) already duplicate Zain's Electron 44 + React 19 + Monaco `0.57` UI stack.
- **High-value decoupled leaf & domain crates:** Approximately `15–17` small domain crates (`~15k–33.5k` LOC depending on Tier A vs full Tier A+B) contain self-contained state machines, protocol framing, deterministic compaction, blast-radius shell risk classification, swarm DAG contracts, fuzzy matching, and cross-platform IPC without pulling `jcode-base` or `jcode-app-core`.

---

## 2. Structural & Dependency Audit Findings

### 2.1 `Cargo.toml` / Edition / Lint Compatibility vs `D:\Zain-Dev`

- **Rust Edition Match:** Both `D:\Zain-Dev` (`crates/core`, `crates/contracts`, `native/resource-monitor`) and `jcode` target `edition = "2024"`.
- **Workspace Lints Clash (`[workspace.lints]`):** Every audited Jcode crate declares `[lints] workspace = true` inheriting `[workspace.lints]` from `jcode/Cargo.toml` (`unsafe_op_in_unsafe_fn = "deny"`, `clippy::undocumented_unsafe_blocks = "deny"`). `D:\Zain-Dev\Cargo.toml` currently has no `[workspace.lints]` section and must define `[workspace.lints]` before importing any crate keeping `[lints] workspace = true`.
- **Exact `rusqlite` SQLite Native Link Conflict (Blocker if `jcode-base` or `jcode-harness-api-server` is linked):** `D:\Zain-Dev\crates\core\Cargo.toml` pins `rusqlite = { version = "=0.43.0", features = ["bundled"] }`, whereas `jcode-base` and `jcode-harness-api-server` declare `rusqlite = { version = "0.41", features = ["bundled", "fallible_uint"] }`. Cargo forbids two `links = "sqlite3"` major/minor versions in a single dependency graph.
- **Locked Zain Core Dependency Pins:** `crates/contracts` / `crates/core` pin `serde = "=1.0.229"`, `serde_json = "=1.0.151"`, `sha2 = "=0.10.9"`, `getrandom = "=0.4.3"`, and contain zero `tokio`, `reqwest`, `rustls`, `windows-sys`, `libc`, `rand`, or `thiserror`.
- **Build Host Disk & Memory Ceiling:** `D:\` has `3.478 GB` free disk (`D:\Zain-Dev`), and `zain-core` itself guards a `5 GB` free reserve in `crates/core/src/fs_gate.rs`. Upstream `.cargo/config.toml` notes `jcode-base` peaks at `~1.6 GiB` RSS per rustc unit and uses a POSIX `rustc-wrapper = "scripts/rustc-parallel-frontend"` that Windows builds must disable.

### 2.2 Platform & Windows 11 x64 Portability Audit (Zero-WSL Target)

- **`jcode-app-core` + `jcode-base`:** `293` `cfg_unix`, `103` `std_os_unix`, `106` `libc_nix_termios`, and `24` `unix_stream_listener` hits combined.
- **`jcode-harness-api-server`:** Gated under `[target.'cfg(unix)'.dependencies]` in root `jcode/Cargo.toml`; `single_instance_lock` (`flock`) and `run_bridge_stdio` (`UnixStream::pair()`) are `#[cfg(unix)]`-only, and all 5 integration test modules are gated `#[cfg(all(test, unix))]`. Also contains an undocumented `unsafe extern "system" { fn MoveFileExW(...) }` in `translate/credentials.rs` (`clippy::undocumented_unsafe_blocks = "deny"` failure).
- **`jcode-harness-api` (`3,505` LOC, `50` tests):** `edit_stats.rs` calls `std::fs::rename(tmp, path)` over existing files (fails on Windows with `ERROR_ALREADY_EXISTS`), and `harness_api_tests/capability_coverage.rs` asserts relative `../jcode-tui/src` exists.
- **`jcode-storage` (`1,562` LOC, `21` tests):** Stubs `process_is_running` under `cfg(not(unix))` to `pid != 0`, breaking `session_counts_counts_live_and_streaming_only` (`dead = 999_999`) on Windows, and uses non-replacing `std::fs::rename` in `session_lease.rs`.
- **`jcode-command-risk` (`2,634` LOC, `85` tests):** Depends only on `jcode-env` (`0` heavy crates), but its `dirs_home()` reads only `HOME`, `is_temp_path()` checks only POSIX `/tmp`/`/var/tmp`/`/private/tmp`, `paths.rs` protects only POSIX roots (`/etc`, `/usr`, `/home`), and `lib.rs` misses Windows shells/verbs (`cmd`, `powershell`, `pwsh`, `Remove-Item`, `rd`, `del`, `format`, `diskpart`, `C:\Windows`).
- **`jcode-transport` (`1,027` LOC, `18` tests):** Already implements dual Unix UDS + Windows Named Pipe (`\\.\pipe\...`) framing; sync overlapped client helper currently pulls `jcode-sys` (`unsafe` FFI).
- **`jcode-sdk` & `sdk/typescript`:** Rust SDK `launch.rs` reads `HOME` only, disables `CLI_SERVES_API_BRIDGE` on non-Unix, leaves Windows `stop_instance_daemon` as a no-op, uses Unix `symlink_file` (`ERROR_PRIVILEGE_NOT_HELD` on standard Windows), and passes `/dev/null` to OpenSSH; TypeScript `launch.ts` polls `fs.existsSync(socketPath)` which always times out on Windows Named Pipes.

### 2.3 Security, Telemetry & External Supply-Chain Audit

- **External Telemetry Violation (`jcode-telemetry-core`, `8,067` LOC):** Hardcodes egress to `https://telemetry.jcode.sh/v1/event`, `https://telemetry.jcode.sh/v2/usage`, and `https://telemetry.jcode.sh/v1/transcript`, plus OAuth email upload. **Must be rejected permanently** under Zain's local-first, zero-unrequested-egress policy.
- **Unconditional External Git / Vendored Dependencies in Monolith:** `jcode-app-core` pulls `agentgrep` via an external GitHub git revision, and root `Cargo.toml` patches `ratatui-core`/`ratatui-widgets` to `vendor/ratatui-jcode/`. Neither is touched by the lean leaf foundation crates.
- **Unsandboxed Execution & Policy Model:** `jcode-command-risk` notes Jcode executes `bash` unsandboxed by default, and `docs/SAFETY_SYSTEM.md` omits an unconditional "always denied" floor — incompatible with Zain `ADR-007` and `crates/core/src/policy.rs` (`deny-overrides` mandatory critical scopes).
- **Hardcoded Endpoints / Branding:** `https://api.jcode.sh/v1` (`jcode-sdk` `cloud` feature), `https://jcode.sh` diagnostic links, `@1jehuang/jcode-*` npm package names, `github.com/1jehuang/jcode` self-updater URLs (`jcode-update-core`), and `JCODE_*` environment variables must be excluded or rebranded to Zain.

### 2.4 Exact Namespace & Path Collisions with `D:\Zain-Dev`

1. `jcode-core` -> **`zain-core` COLLISION:** `D:\Zain-Dev\crates\core\Cargo.toml` already owns `name = "zain-core"`. Resolution: reject `jcode-core` monolith shim; extract only needed helpers into `crates/engine/zain-os-util` or keep pure domain crates independent.
2. `jcode` bin -> **`zain` COLLISION:** `D:\Zain-Dev\apps\server\package.json` owns `"name": "zain"` and `"bin": {"zain": ...}`. Resolution: do not emit a competing `zain` Rust CLI binary; host daemon/bridge as `zain-engine` / `zain-harness-bridge`.
3. `jcode-provider-core` -> **semantic shadow with `@thehalfmoon/provider-core` (`packages/provider-core`):** rename Rust crate cleanly to `zain-provider-core` (or `zain-runtime-provider-core`) under `crates/engine/`.
4. `jcode-protocol` -> **semantic shadow with `zain-contracts` (`crates/contracts`, `@thehalfmoon/contracts`):** keep Zain's existing `zain-contracts` as canonical host/Core contract and name harness protocol types `zain-harness-api` (`crates/engine/`).
5. `sdk/typescript` (`@1jehuang/jcode-sdk`) -> rebrand workspace package to `@thehalfmoon/harness-sdk` (or `@thehalfmoon/native-engine-client`).
6. State directories -> route all Zain state through `zain-core::project::platform_data_root` / Server `--data-root` rather than introducing `~/.jcode` or `~/.zain` splits.

---

## 3. Complete Audited Crate Summary (Key Subsystems)

| Subsystem Group                  | Representative Crates                                                                                                                                                                                                                                                                                                                                                   |     Files | Non-Blank LOC | `#[test]` fns | Disposition Basis                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | ------------: | ------------: | ---------------------------------------------------------------------------------------------------------------- |
| Split Agent Monolith             | `jcode-app-core`, `jcode-base`, `jcode` binary                                                                                                                                                                                                                                                                                                                          |     1,084 |       430,886 |         5,440 | Competes directly with `zain-core` + `apps/server`; pulls SQLite clash, telemetry, AWS/ML bloat                  |
| Terminal UI & Visuals            | `jcode-tui`, `jcode-tui-*`, `vendor/ratatui-jcode/*`, `jcode-terminal-*`, `jcode-render-core`, `jcode-voice`, `jcode-companion`                                                                                                                                                                                                                                         |       853 |       389,144 |         5,097 | Competes with Zain Electron 44 + React 19 + Monaco `0.57` UI                                                     |
| Provider Runtimes & Cloud SaaS   | `18` `jcode-provider-*` crates (incl. `bedrock`, `doctor`, `*-runtime`), `jcode-serverless*`, `jcode-telemetry-core`, `jcode-notify-email`, `jcode-embedding`, `jcode-pdf`, `jcode-update-core`                                                                                                                                                                         |       246 |       109,592 |         1,665 | Duplicates Zain `packages/provider-*` & `apps/server`; injects AWS SDK, telemetry, `tract` ONNX, PDF/email bloat |
| Pure Leaf Contracts & Algorithms | `jcode-agent-runtime`, `jcode-plan`, `jcode-swarm-core`, `jcode-compaction-core`, `jcode-command-risk`, `jcode-message-types`, `jcode-session-types`, `jcode-task-types`, `jcode-tool-types`, `jcode-tool-core`, `jcode-fuzzy`, `jcode-usage-types`, `jcode-schema-dialect`, `jcode-provider-metadata`, `jcode-memory-types`, `jcode-config-types`, `jcode-todo-policy` |        91 |        29,631 |           540 | **Primary Transplant Pool** — zero `jcode-base`/`jcode-app-core` deps                                            |
| IPC, Harness & Decoupled Bridge  | `jcode-transport`, `jcode-harness-api`, `jcode-provider-core` (stripped of `jcode-logging`/`jcode-env`), `jcode-codemode` (opt-in)                                                                                                                                                                                                                                      |        51 |        17,992 |           317 | **Selective Adapted Pool** — requires dep decoupling & Windows pipe/safety hardening                             |
| **Total Audited Workspace**      | **97 Cargo workspace members**                                                                                                                                                                                                                                                                                                                                          | **2,559** | **1,038,825** |    **14,096** | —                                                                                                                |
