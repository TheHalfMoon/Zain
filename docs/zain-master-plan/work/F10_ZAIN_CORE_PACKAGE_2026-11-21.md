# F-10 — package `zain-core` next to `server.asar` (2026-11-21)

```text
TASK     = F-10
STATUS   = IN_PROGRESS (Inc 1 packaging wire)
BRANCH   = build/first-working
```

## Catalog acceptance

| Criterion                             | Inc 1 status                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| Rename Core binary `zain-core`        | **DONE** earlier — `crates/core/Cargo.toml` `[[bin]] name = "zain-core"`         |
| Package next to `server.asar`         | **WIRED** — `stageZainCore` + `DESKTOP_EXTRA_RESOURCES` → `resources/zain-core/` |
| One `zain` CLI (Server) + `zain-core` | CLI already Server; Core binary staged beside sidecar                            |
| S2 tests green                        | Deferred — no S2-under-core move this increment; existing Rust suite separate    |

## What landed

- `scripts/build-desktop-artifact.ts`: `stageZainCore`, `zainCoreExecutableName`, Windows payload validation reason `zain-core-missing`.
- Stages `zain-core(.exe)` under `apps/desktop/prod-resources/zain-core` → electron-builder `extraResources` `zain-core/`.
- Cargo target: `CARGO_TARGET_DIR` / `ZAIN_CARGO_TARGET_DIR` (founder: `D:\zain-build\cargo-target`) else repo `target/`.
- Reuse flag: `ZAIN_DESKTOP_REUSE_ZAIN_CORE=1`.
- Unit fixture + missing-binary assertion in `scripts/build-desktop-artifact.test.ts`.

## Local release binary (pre-NSIS)

```
cargo build --locked --release --manifest-path crates/core/Cargo.toml --bin zain-core --target x86_64-pc-windows-msvc
# → D:\zain-build\cargo-target\x86_64-pc-windows-msvc\release\zain-core.exe (when CARGO_TARGET_DIR set)
```

## Still open for F-10 DONE

1. NSIS rebuild that ships `resources/zain-core/zain-core.exe` beside `server.asar` (prove on smoke-install).
2. Honest disposition of “move S2 commands under it” — product CoreBridge / C-06 still ABSENT; do not claim S2 mediation.
3. Det: existing Rust suite green on the packaging commit — **Inc1 evidence:** `cargo test -p zain-core --release --target x86_64-pc-windows-msvc` → lib+tests **ok** (http_proxy 11, state_v1 12, doc 1).

## Non-claims

- No CoreBridge spawn from Desktop/Server yet.
- No SEC-02/03 product mediation.
- Does not unblock C-01 product GO alone (still needs C-00 + F-13).
