# ZAIN-DEPENDENCY-CLOSURE — Cargo Workspace, Feature & Portability Closure

**Date:** 2026-12-07
**Zain Workspace:** `D:\Zain-Dev\Cargo.toml` (`crates/contracts`, `crates/core`, `native/resource-monitor`)
**Free Disk on `D:\`:** `3.478 GB` (Target incremental Rust budget for Wave J-1: `< 450 MB` debug-stripped, zero duplicate C libraries)

---

## 1. Transitive Closure Verification (Tier A + Wave J-1 Core Closure)

| Target Crate (`crates/engine/*`) | Internal Workspace Deps Only                                    | Third-Party Crates Used                                                                                                                          | Eliminated Upstream Edges (Why)                                                                                                                                          |
| -------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `zain-message-types`             | —                                                               | `serde` (`=1.0.229`), `serde_json` (`=1.0.151`), `chrono`                                                                                        | None (clean upstream leaf)                                                                                                                                               |
| `zain-tool-types`                | —                                                               | `serde_json` (`=1.0.151`)                                                                                                                        | None (clean upstream leaf)                                                                                                                                               |
| `zain-tool-core`                 | `zain-agent-runtime`, `zain-message-types`, `zain-tool-types`   | `anyhow`, `async-trait`, `serde_json`, `tokio` (minimal `sync`/`rt` features only — NEVER linked by `zain-core`!)                                | None                                                                                                                                                                     |
| `zain-agent-runtime`             | —                                                               | `thiserror`, `tokio` (`sync` only — or feature-gate `tokio` so pure types need zero runtime)                                                     | Isolate `tokio` away from `zain-core`                                                                                                                                    |
| `zain-plan`                      | —                                                               | `serde` (`=1.0.229`)                                                                                                                             | Zero bloat (0 runtime deps)                                                                                                                                              |
| `zain-swarm`                     | `zain-plan`                                                     | `serde` (`=1.0.229`)                                                                                                                             | Scrub `"jcode"` message string                                                                                                                                           |
| `zain-compaction`                | `zain-message-types`                                            | `serde_json` (`=1.0.151`)                                                                                                                        | Add non-evictable `CoreEffect` anchor support                                                                                                                            |
| `zain-fuzzy`                     | —                                                               | **0 external dependencies**                                                                                                                      | Pure `std`                                                                                                                                                               |
| `zain-session-types`             | `zain-message-types`                                            | `chrono`, `memchr`, `serde`                                                                                                                      | Clean                                                                                                                                                                    |
| `zain-task-types`                | —                                                               | `chrono`, `serde`, `serde_json`                                                                                                                  | Clean                                                                                                                                                                    |
| `zain-memory-types`              | —                                                               | `chrono`, `rand`, `serde`, `serde_json`                                                                                                          | Clean                                                                                                                                                                    |
| `zain-usage-types`               | —                                                               | `serde`, `serde_json`                                                                                                                            | Clean                                                                                                                                                                    |
| `zain-schema-dialect`            | —                                                               | `serde`, `serde_json`                                                                                                                            | **Cut `jcode-env`** (pass explicit dialect config)                                                                                                                       |
| `zain-provider-metadata`         | —                                                               | `url`                                                                                                                                            | Strip static default model opinions (`ADR-Z02`)                                                                                                                          |
| `zain-command-risk`              | — (or optional adapter in `zain-core`)                          | **0 external dependencies**                                                                                                                      | **Cut `jcode-env`** -> inject `RiskContext { home_dir, temp_dir }`; usable directly inside zero-`tokio` `zain-core` AND `zain-engine`!                                   |
| `zain-transport`                 | —                                                               | `tokio` (`net`, `io-util`), `sha2` (`=0.10.9`), `hex`                                                                                            | **Cut `jcode-sys`** sync overlapped FFI by using `tokio::net::windows::named_pipe` + `UnixStream` + audited ACL helper                                                   |
| `zain-harness-api`               | `zain-session-types`, `zain-usage-types`                        | `serde`, `serde_json`                                                                                                                            | **Cut `jcode-todo-policy` (for J-1), `jcode-applet-types`, `jcode-side-panel-types`, `jcode-env`**; fix `MoveFileExW` atomic rename; drop `../jcode-tui/src` test assert |
| `zain-provider-core`             | `zain-message-types`, `zain-schema-dialect`, `zain-usage-types` | `anyhow`, `async-trait`, `bytes`, `flate2`, `futures`, `rand`, `serde`, `serde_json`, `sha2`, `tokio` (gate `reqwest`/`zstd` if Gateway-proxied) | **Cut `jcode-logging`** (prevents `jcode-core` + `jcode-storage` pull!) & **cut `jcode-env`**                                                                            |

---

## 2. Hard Dependency Version Pinning & Conflict Resolution

| Crate               | `D:\Zain-Dev` Current Lock           | `jcode` Upstream Pin                                     | Resolution for Unified `D:\Zain-Dev\Cargo.lock`                                                                                                         |
| ------------------- | ------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rusqlite`          | `=0.43.0` (`bundled`, `crates/core`) | `0.41` (`bundled`, `fallible_uint`)                      | **DO NOT** import `rusqlite 0.41`. Only `crates/core` owns SQLite in Rust (or future engine DB crates must match `=0.43.0`).                            |
| `serde`             | `=1.0.229`                           | `"1"`                                                    | Unify cleanly on `=1.0.229`.                                                                                                                            |
| `serde_json`        | `=1.0.151`                           | `"1"`                                                    | Unify cleanly on `=1.0.151`.                                                                                                                            |
| `sha2`              | `=0.10.9`                            | `"0.10"`                                                 | Unify cleanly on `=0.10.9`.                                                                                                                             |
| `getrandom`         | `=0.4.3`                             | `"0.2"`/`"0.3"` transitively                             | Monitor lockfile diff during Wave J-1 `cargo update` checks so `crates/core` keeps `=0.4.3`.                                                            |
| `libc`              | Not used in `crates/core`            | Unconditional in `jcode-core`, `jcode-sdk`, `jcode-base` | Never unconditional in `crates/engine/*`; if needed, strictly `[target.'cfg(unix)'.dependencies]`.                                                      |
| `[workspace.lints]` | Missing in root `Cargo.toml`         | Defined in `jcode/Cargo.toml:666-671`                    | Add `[workspace.lints]` (`unsafe_op_in_unsafe_fn = "deny"`, `clippy.undocumented_unsafe_blocks = "deny"`) to root `D:\Zain-Dev\Cargo.toml` in Wave J-1. |

---

## 3. Critical Hard Constraint: `zain-core` Isolation Boundary

Verify after every wave via `cargo tree -p zain-core`:

- `zain-core` dependency graph MUST remain:
  - **0 `tokio`** crates
  - **0 `reqwest` / `rustls` / `tokio-tungstenite`** HTTP/TLS crates
  - **0 `jcode-telemetry-core` / `jcode-base` / `jcode-app-core`**
  - **1 SQLite** (`rusqlite =0.43.0`)
  - **`#![forbid(unsafe_code)]`** preserved on `crates/core/src/{main,cli,project,host_cli}.rs` and `crates/contracts/src/lib.rs`.
- **Bonus Clean Bridge (`zain-command-risk` + `zain-fuzzy` + `zain-plan` + `zain-compaction`):** Because `zain-command-risk` (once `jcode-env` is removed) has **zero external crates**, it can execute synchronously inside `zain-core::policy` OR `zain-engine` with zero async runtime contamination.

---

## 4. Forbidden Transitively Banned Crates (CI Denylist)

The following crates must NEVER appear in `D:\Zain-Dev\Cargo.lock` or any `cargo tree` output without an explicit founder ADR amendment:

- `jcode-app-core`, `jcode-base`, `jcode-telemetry-core`, `jcode-update-core`, `jcode-tui*`, `jcode-voice`, `jcode-companion`
- `agentgrep`, `tract-hir`, `tract-onnx`, `tokenizers`, `aws-sdk-bedrock*`, `aws-config`, `pdf-extract`, `lettre`, `imap`, `mail-parser`
- `rusqlite` version `!= 0.43.0`
