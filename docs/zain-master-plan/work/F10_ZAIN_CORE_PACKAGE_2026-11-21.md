# F-10 — package `zain-core` next to `server.asar` (2026-11-21)

```text
TASK     = F-10
STATUS   = DONE_UNREVIEWED
BRANCH   = build/first-working
NSIS     = SHA256 31DE10554CAF948A6DAD7EB971B5BC089662EA94CE4DF4B6156D4C563F28C248
```

## Catalog acceptance

| Criterion                             | Status                                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Rename Core binary `zain-core`        | **MET** — `crates/core/Cargo.toml` `[[bin]] name = "zain-core"`                                                                      |
| Package next to `server.asar`         | **MET** — smoke-install `resources/zain-core/zain-core.exe` + `resources/server.asar` (NSIS validate 43 files)                       |
| One `zain` CLI (Server) + `zain-core` | **MET** for packaging — Server CLI remains the product CLI; Core protocol process ships beside sidecar                               |
| S2 tests green                        | **MET** for crate suite — `cargo test -p zain-core --release --target x86_64-pc-windows-msvc` (http_proxy 11, state_v1 12, doc 1) ok |

## Packaged prove (2026-11-22)

| Check              | Result                                                                         |
| ------------------ | ------------------------------------------------------------------------------ |
| Stage log          | `Reusing cached zain-core` + `Staged zain-core.exe under resources/zain-core`  |
| Payload validation | Pass (43 files, 12 sidecar natives)                                            |
| Silent install     | `NSIS_EXIT=0` → `D:\zain-build\smoke-install`                                  |
| Core path          | `D:\zain-build\smoke-install\resources\zain-core\zain-core.exe` (457728 bytes) |
| Server path        | `D:\zain-build\smoke-install\resources\server.asar` present                    |
| Publisher          | CompanyName `The Half Moon`                                                    |

## What landed (code)

- `scripts/build-desktop-artifact.ts`: `stageZainCore`, `zainCoreExecutableName`, Windows payload reason `zain-core-missing`.
- `DESKTOP_EXTRA_RESOURCES` → `zain-core/`.
- Reuse: `ZAIN_DESKTOP_REUSE_ZAIN_CORE=1`; target dir via `CARGO_TARGET_DIR` / `ZAIN_CARGO_TARGET_DIR`.

## Residuals (do not reopen packaging)

1. **CoreBridge / live Server spawn of `zain-core`** — C-06; ABSENT.
2. **Provider S2 approval mediation under Core** — C-09; F-13 ABSENT at hosts.
3. Catalog phrase “move S2 commands under it” interpreted as Core protocol bin ownership (done) — **not** provider-approval S2 productization.

## Non-claims

- No SEC-02/03 product mediation.
- C-01 product GO still needs remaining C-00 FGs (ConPTY / WebAuthn / fs-gate / proxy) despite F-13 + F-10 packaging MET.
