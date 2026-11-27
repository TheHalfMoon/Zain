# F-10 — package `zain-core` next to `server.asar` (2026-11-21)

```text
TASK     = F-10
STATUS   = DONE_UNREVIEWED
BRANCH   = build/first-working
NSIS     = SHA256 31DE10554CAF948A6DAD7EB971B5BC089662EA94CE4DF4B6156D4C563F28C248
```

## Catalog acceptance

| Criterion                             | Status                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rename Core binary `zain-core`        | **MET** — `crates/core/Cargo.toml` `[[bin]] name = "zain-core"`                                                                                        |
| Package next to `server.asar`         | **MET** — smoke-install `resources/zain-core/zain-core.exe` + `resources/server.asar` (NSIS validate 43 files)                                         |
| One `zain` CLI (Server) + `zain-core` | **MET** for packaging — Server CLI remains the product CLI; Core protocol process ships beside sidecar                                                 |
| S2 tests green                        | **MET** for crate suite — `cargo test -p zain-core --release --target x86_64-pc-windows-msvc` (security_sensitive_config_v1 11, state_v1 12, doc 1) ok |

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

## 2026-11-27 addendum

- **Doc citation correction (row 4 above):** Corrected nonexistent `http_proxy 11` test citation to `security_sensitive_config_v1 11` (`crates/core/tests/security_sensitive_config_v1.rs`).
- **Routed residuals (outside `F-10` packaging scope):**
  - `C-06`: `apps/desktop/src/backend/DesktopBackendConfiguration.ts:84-114,483-545` does not forward `ZAIN_CORE_PATH` / `ZAIN_RESOURCES_PATH` (nor `ZAIN_*` Core env vars to WSL), and `resolveZainCorePath.ts:44` does not fall back to `process.resourcesPath` (`undefined` under `ELECTRON_RUN_AS_NODE=1`).
  - `F-18`: `crates/core/Cargo.toml:14-16` still defines legacy `[[bin]] name = "zain"` (`src/bin/zain.rs`, `1,081` LOC S2 CLI), colliding conceptually with `apps/server/package.json:10-12` (`"bin": { "zain": "./dist/bin.mjs" }`). `F-10`'s `stageZainCore` (`scripts/build-desktop-artifact.ts:2501-2502`) builds `--bin zain-core` only and `resources/zain-core/` ships only `zain-core.exe`.
- **Recorded packaging follow-ups (`F-10` IRP-1 advisories):**
  1. `DESKTOP_FILE_EXCLUSIONS` (`scripts/build-desktop-artifact.ts:1007-1026,3946-3947`) omits `!apps/desktop/prod-resources/zain-core` / `!apps/desktop/prod-resources/zain-core/**/*`, causing a duplicate `zain-core` copy inside `app.asar`.
  2. Preflight flag asymmetry (`L1962-2085`): `preflight*DesktopBuild` gates Rust/MSVC checks solely on `ZAIN_DESKTOP_REUSE_RESOURCE_MONITOR`, ignoring `ZAIN_DESKTOP_REUSE_ZAIN_CORE`.
  3. `validateWindowsPackagedPayload` (`L3539-3546`) checks `isFile` only (0-byte/text placeholder passes staging and fails later at `CoreBridge:spawn_failed`); `validateMacPackagedPayload` & `smoke-desktop-app.ts` / `verify-windows-desktop-artifact.ts` do not probe `zain-core`, and `scripts/build-desktop-artifact.test.ts` lacks direct `stageZainCore` unit tests.
  4. **Stale smoke binary (`D:\zain-build\smoke-install\resources\zain-core\zain-core.exe`):** NSIS `31DE1055…` (`11/22/2026 06:59`, `457,728` B, SHA-256 `08694F8AEF1D819BE359AC607DD4A4678FAA992B4B97503E829D2E9E93BBBEFA`, `buildId="s1-008-core-process"`) predates `C-02` `--data-root` locking and `fencingEpoch`; rebuild NSIS without `ZAIN_DESKTOP_REUSE_ZAIN_CORE=1` before runtime Core qualification.
