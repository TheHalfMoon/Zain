# ZAIN-JCODE-SOURCE-ADMISSION — Official Legal & Technical Source Admission Record

**Date:** 2026-12-07
**Zain Target Branch:** `build/first-working` (`ec3fd019`)
**Admitted Upstream Source:** `1jehuang/jcode` (`https://github.com/1jehuang/jcode`)

---

## 1. Source Admission Statement

Under the **ZAIN — Native Agent Engine, Jcode Acquisition & Engineering Master Directive**, the founder expressly authorized copying, adapting, integrating, and renaming source code from `https://github.com/1jehuang/jcode` into Zain, subject to upstream copyright, license, and provenance compliance.

This document formally admits the **audited lean pure-Rust domain foundation subset** of `1jehuang/jcode` at immutable pinned commit `ac93e870127dbe67ce4583a62c7759156e264656` (`2026-12-07T09:08:41Z`, Cargo version `1.5.0`, tag `v1.4.0`) and **rejects** monolithic runtime, TUI, provider-runtime, telemetry, and non-IDE consumer crates.

---

## 2. Provenance & License Verification

| Field                              | Verified Value                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| Upstream URL                       | `https://github.com/1jehuang/jcode`                                                      |
| Pinned Commit SHA                  | `ac93e870127dbe67ce4583a62c7759156e264656`                                               |
| Commit Date                        | `2026-12-07T09:08:41Z`                                                                   |
| Archive Path                       | `D:\zain-build\donors\jcode-ac93e870127d.tar.gz`                                         |
| Archive Size (bytes)               | `185,992,108`                                                                            |
| Archive SHA-256                    | `c04ff22f820fea3d2733637fea00bee374b5b1dd31efec4c24ffcc7a95a27773`                       |
| Upstream License                   | `MIT License`                                                                            |
| Copyright Holder                   | `Copyright (c) 2025 Jeremy Huang`                                                        |
| Zain Verbatim Notice File          | [`third_party/jcode/LICENSE`](file:///D:/Zain-Dev/third_party/jcode/LICENSE)             |
| Zain Provenance File               | [`third_party/jcode/PROVENANCE.md`](file:///D:/Zain-Dev/third_party/jcode/PROVENANCE.md) |
| Zain Project License Compatibility | Zain (`apps/server/package.json`) is `MIT` — 100% compatible                             |

---

## 3. Hard Admission Gates (Applied Before Any Crate Enters `D:\Zain-Dev`)

1. **Zero Telemetry Exfiltration Gate:** No crate importing `jcode-telemetry-core` or containing outbound HTTP endpoints (`telemetry.jcode.sh`, `api.jcode.sh`, `jcode.sh`) may enter the workspace.
2. **Trusted Core Invariant Gate (`ADR-007`):** `crates/core` (`zain-core`) MUST remain `#![forbid(unsafe_code)]` at crate CLI/entry level, zero-`tokio`, zero-HTTP, and sole Policy Decision Point + Ledger + `FsGate` + `ProcessHost`.
3. **Single Authority Gate (`ADR-004`):** `apps/server` (`orchestration-v2` + `statev2.sqlite`) and `crates/core` (`LedgerStore`) remain the single durable sources of truth. Competing session/mission SQLite stores (`jcode-storage` / `jcode-base`) are forbidden.
4. **Provider Neutrality & Local-First Gate (`ADR-Z02`, `ADR-006`):** Hardcoded upstream model defaults, silent cloud fallbacks, and local ONNX embedding pipelines (`jcode-embedding`) are stripped/rejected. Zain Model Gateway data-class routing (`Z-11`) and `rg` + `web-tree-sitter` + FTS5 local index (`Z-28`) remain authoritative.
5. **Rebranding & Provenance Gate:** Every admitted crate uses `crates/engine/zain-*` package naming, `ZAIN_ENGINE_*` / `ZAIN_HARNESS_*` environment variables, and retains MIT attribution in `third_party/jcode/` plus crate headers. Product-facing `jcode` identifiers are scrubbed and verified by CI check.
6. **Hardware & Disk Safety Gate (`3.478 GB` free `D:\`):** Admitted closures must keep incremental Cargo build overhead `< 600 MB`, introduce no duplicate `links = "sqlite3"` version (`rusqlite` stays `=0.43.0`), and require zero undocumented `unsafe` blocks on Windows 11 x64.

---

## 4. Authorized Admission Scope

- **Wave J-1 (`Phase 3`):** Pure leaf & zero-bloat mid-tier domain crates (`zain-message-types`, `zain-tool-types`, `zain-tool-core`, `zain-agent-runtime`, `zain-plan`, `zain-swarm`, `zain-compaction`, `zain-command-risk`, `zain-fuzzy`, `zain-session-types`, `zain-task-types`, `zain-memory-types`, `zain-usage-types`, `zain-schema-dialect`, `zain-provider-metadata`, `zain-transport`, `zain-harness-api`, `zain-provider-core`) adapted cleanly under `crates/engine/` with all Windows fixes applied.
- **Wave J-2+ (`Phase 4–9`):** `zain-engine` headless multi-session engine + `@thehalfmoon/native-engine-client` TS bridge wired through `CoreBridgeService` -> `FsGate`/`ProcessHost`/`DeskGateHost`, `zain-todo-policy`, and opt-in `zain-codemode` (feature-gated, Core-mediated).
- **Explicitly Excluded:** `jcode` root binary, `jcode-app-core`, `jcode-base`, `jcode-tui*`, `jcode-telemetry-core`, `jcode-update-core`, `jcode-selfdev-types`, `jcode-voice`, `jcode-companion`, `jcode-embedding`, `jcode-pdf`, `jcode-notify-email`, `jcode-provider-*-runtime`, `jcode-harness-api-server` (reimplemented Windows-first in `zain-engine`), `jcode-core`, `jcode-storage`, and `jcode-sdk` (`cloud`/`unix`-broken shell launcher).
