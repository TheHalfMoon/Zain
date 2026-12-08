# ZAIN-NATIVE-ENGINE-QUALIFICATION — Phase 13 Qualification & Bounded Release Signoff

**Date:** 2026-12-08  
**Branch:** `build/first-working`  
**Verified Engineering & CI Baseline Commit:** `c2061d6b1b22e7ef4dd653310dc65fb56960a04a` (`c2061d6b`)  
**Pre-Integration Architecture Baseline (`Wave J-0`):** `ec3fd019`  
**Status:** **QUALIFIED FOR BETA OPT-IN RELEASE (`Waves J-0..J-6 COMPLETE`)**

---

## 1. Bounded Rollout Scope

- **Activation Surface:** Opt-in preview toggled explicitly under **Settings -> Labs -> Native Engine (Beta)** (`apps/web/src/components/settings/LabsSettingsPanel.tsx`) and inspected in **Native Engine Inspector** (`apps/web/src/components/settings/NativeEngineInspector.tsx`, backed by `WS_METHODS.nativeEngineInspect` in `apps/server/src/ws.ts`).
- **Default Production Safety Posture:** Existing TypeScript/Effect provider pipelines (`Claude`, `Codex`, `Antigravity`, `OpenCode`, `Gemini CLI`, `Cursor`, `Pi`, `Kiro`, ACP) remain completely intact with zero mandatory runtime cutover.
- **Process Model:** On activation, `NativeEngineService` launches standalone pure-Rust `zain-engine` via `ProcessHost.spawnContained` (`clearEnv: true`, non-secret runtime env allowlist, `--stdin-watchdog`, `--auth-token-stdin` token delivery over stdin).
- **Zero-Network Invariant:** `crates/engine/*` holds state, compaction, search, risk scoring, swarm DAG scheduling, TODO policy, and advisory model fallback only; **all outbound HTTP/LLM calls remain in the Node host `ModelGateway` and all OS mutations route through `zain-core` / `ProcessHost` / `DeskGate`**.

---

## 2. Trust Boundary Attestation

1. **Zero Network & Process Spawning Inside `crates/engine/zain-engine/src`:** Verified by `.github/workflows/native-engine-matrix.yml` TCB/confinement guards across all 3 OSes (`reqwest`, `hyper`, `std::net`, `tokio::net`, `std::process::Command`, `tokio::process::Command`, `portable_pty` forbidden in `zain-engine/src`).
2. **Local IPC Access Control (`crates/engine/zain-transport`):**
   - **Windows:** Explicit Win32 Owner DACL `D:P(A;;GA;;;{user_sid})(A;;GA;;;SY)` applied via `CreateNamedPipeW` security attributes in `Listener::bind`, `Listener::accept`, and `Stream::pair`, combined with `.reject_remote_clients(true)`.
   - **Unix (macOS / Linux):** `0600` owner-only socket file permissions under private temp/runtime paths + `umask` / traversal checks.
   - **Protocol Framing & Auth:** Constant-time `--auth-token-stdin` `hello` handshake, idle unauthenticated timeout close, `DEFAULT_MAX_FRAME_BYTES` frame cap enforcement, and fail-closed non-object NDJSON frame rejection in `packages/native-engine-client/src/client.ts`.
3. **Mediation & Command Safety:**
   - **Fail-Closed Fencing & Approval:** Every host-mediated tool dispatch validates `fencing_epoch`, enforces `L-03` worker eligibility and worktree confinement, gates catastrophic commands (`advisoryRisk.is_absolute_deny === true || advisoryRisk.level === "catastrophic"`) before `deskGate.startProcess`, and requires Core approval barriers before promotion.
   - **One-Shot Verification Wrapper Hardening:** `hasUnquotedShellBreakout` in `apps/server/src/nativeEngine/NativeEngineService.ts` rejects `\0`/`\r`/`\n` unconditionally, respects shell-specific quoting (treating `'` as literal rather than a quote delimiter under `cmd.exe`), and blocks unbalanced quotes, `cmd.exe` `)` breakouts, and POSIX `}`/`#` escapes before `ProcessHost`.
4. **Boundary Import Static Gates (Verified `0` Violations):**
   - `node scripts/check-process-host-imports.mjs`: `PH-07 process/host import gate PASS: scanned=3107 allowlisted=28 violations=0`
   - `node scripts/check-deskgate-imports.mjs`: `DG-N10 DeskGate import gate PASS: scanned=14 violations=0`

---

## 3. Verified Implementation Summary (`Waves J-0..J-6`)

| Wave / Phase              | Scope                                                                                                                                                                   | Commit           | Key Verification Results                                                                                                                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Wave J-0` (Phases 0–1)   | Baseline lock, `zain-harness-api`, `zain-engine` design & EGM panel                                                                                                     | `ec3fd019`       | `ZAIN-PERFORMANCE-BASELINE.md` + `ZAIN-NATIVE-ENGINE-ARCHITECTURE.md`; `corepack pnpm run r1:claims:check` PASS                                                                                                                                                                                |
| `Wave J-1` (Phases 2–3)   | First 10 standalone pure-Rust crates (`zain-transport`, `zain-command-risk`, `zain-fuzzy`, etc.)                                                                        | `Waves J-1..J-2` | `zain-command-risk` (`88/88`), `zain-transport` (`9/9`), `zain-fuzzy`, zero TCB bloat, IRP-1 PASS                                                                                                                                                                                              |
| `Wave J-2` (Phase 4)      | `zain-engine` IPC daemon, `@thehalfmoon/native-engine-client`, Core mediation & `WaveJ2NativeEngineMediation.test.ts`                                                   | —                | `WaveJ2NativeEngineMediation.test.ts` `1/1` (`cold_start_p50_ms=225.01`, `pipe_p50_ms=0.250`, `pipe_p95_ms=1.343`), IRP-1 PASS (`8380d964`)                                                                                                                                                    |
| `Wave J-3` (Phases 5–6)   | `zain-provider-core` failover, `zain-swarm` DAG scheduler & `Z-11`/`POL-03` integration                                                                                 | `b97b7cfc`       | `WaveJ3ProviderSwarm.test.ts` (`2/2`, `ws_1..100=4.98..5.24 MB`, `0.0026 MB/session`), IRP-1 Round 2 PASS (`854f373a`)                                                                                                                                                                         |
| `Wave J-4` (Phase 7)      | `zain-compaction`, `zain-brain` SQLite FTS5 store, `zain-search` / `zain-session-types` & `H-04` search                                                                 | `d9e53630`       | `WaveJ4ContextBrainSearch.test.ts` (`1/1`, `compaction_128k_ms=7.41`, `fts5_p50=1.490 ms`, `fts5_p95=3.376 ms`), IRP-1 Round 2 PASS (`fd440a70`)                                                                                                                                               |
| `Wave J-5` (Phases 8–9)   | `zain-todo-policy`, `NativeEngineAutonomousLoop`, Core approval barrier & `NativeEngineInspector`                                                                       | `22b28e7b`       | `zain-todo-policy` (`117/117`), `zain-provider-core` (`205/205`, 2 ignored), `zain-session-types` (`14/14` + `1/1`), `zain-engine` (`23/23`), `WaveJ5AutonomyAndInspector.test.ts` (`1/1`), `NativeEngineInspector.logic.test.ts` (`3/3`, `0` dropped frames), IRP-1 Round 2 PASS (`d4ce4242`) |
| `Wave J-6` (Phases 10–13) | Comparative benchmarks, Multi-OS CI (`windows-latest`, `macos-latest`, `ubuntu-latest`), Alibaba `ocr` + 5-judge `ps-review` panel & Delta audit, qualification signoff | `c2061d6b`       | 6/6 Multi-OS CI `success` (Run `47959052068`), Delta `ps-review` `PASS` (`0 P0, 0 P1, 0 P2, 0 P3` — `8512efcc`), `ZAIN-BENCHMARK-COMPARISON.md` published                                                                                                                                      |

---

## 4. Multi-OS CI Verification (`c2061d6b`)

- **Workflow:** `.github/workflows/native-engine-matrix.yml`
- **Passing Run ID:** `47959052068` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068`) — **`6/6 success`**
  - `rust-engine-matrix (windows-latest)`: `success` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068/job/147116349231`)
  - `rust-engine-matrix (macos-latest)`: `success` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068/job/147116349679`)
  - `rust-engine-matrix (ubuntu-latest)`: `success` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068/job/147116349784`)
  - `ts-client-and-gates (windows-latest)`: `success` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068/job/147116349637`)
  - `ts-client-and-gates (macos-latest)`: `success` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068/job/147116349795`)
  - `ts-client-and-gates (ubuntu-latest)`: `success` (`https://github.com/TheHalfMoon/Zain/actions/runs/47959052068/job/147116349590`)

Each OS verified workspace Clippy (`-D warnings`), all 20 `crates/engine/*` crates + `zain-core` tests, TCB isolation/zero-telemetry/confinement checks, release `zain-engine` `--help` binary verification, `@thehalfmoon/contracts` & `@thehalfmoon/native-engine-client` tests/typecheck, `apps/server` `tsc --noEmit --singleThreaded`, `check-process-host-imports`, `check-deskgate-imports`, `generate-r1-bounded-claims-doc.ts --check`, and `zmp.py check`.

---

## 5. Comparative Benchmark Summary (`ZAIN-BENCHMARK-COMPARISON.md`)

Full methodology and Wave-by-Wave tables live in [`ZAIN-BENCHMARK-COMPARISON.md`](ZAIN-BENCHMARK-COMPARISON.md):

- **`zain-core.exe` Release Size & TCB Idle Footprint:** `6,134,784` bytes (`5.85 MB`); `--process-host` idle `4.055 MB` WS / `0.668 MB` Private / `55` handles (`+0.135 MB` vs `ec3fd019` baseline).
- **`zain-engine.exe` Final Release Size (`c2061d6b`):** `2,845,696` bytes (`2.71 MB`); `--help` exits `0`.
- **IPC Latency (`@thehalfmoon/native-engine-client` -> Named Pipe):** `1,000` round-trips in `240.84 ms` (`0.193 ms` p50, `0.346 ms` p95, `0.7903 ms` p99).
- **Session Scaling (`0 -> 100` concurrent sessions):** `4.898 -> 5.117 MB` WS (`0.0022 MB/session`), `0.906 -> 1.043 MB` Private, constant **`60 -> 60` handles (`0` handle leaks)**.
- **Compaction & Brain Retrieval:** `128k`-token compaction in `7.41 ms` (`296,789 -> 23,243` tokens, `4` anchors preserved); Brain FTS5 retrieval across `50,001` rows in `1.490 ms` p50 / `3.376 ms` p95; `DG_B8_METRICS` H-04 Core search `271.21 ms` p50 / `296.10 ms` p95 (`<= 1500 ms` target).
- **Web UI Render & Bundle Delta (`apps/web`):** `25` agents x `100` ticks in `124.954 ms` (`max_frame_ms=10.622 < 16.67`, **`dropped_frames=0`**); bundle delta `+20,387 bytes` (`+0.046%`, `< 5%`).

---

## 6. Independent Review Audit Trail

- **Per-Wave IRP-1 Security Audits:** Wave J-1 (`819b0582`), Wave J-2 (`8380d964`), Wave J-3 Round 1/2 (`984ef0fc` -> `854f373a`), Wave J-4 Round 1/2 (`0a27ba63` -> `fd440a70`), Wave J-5 Round 1/2 (`7c55bc10` -> `d4ce4242`) — all resolved to **PASS (`0 P0/P1/P2/P3`)**.
- **Alibaba `ocr` Pre-Pass (`Wave J-6`):** `ocr delegate preview --format json --from ec3fd019 --to HEAD` scoped `149` reviewable files (`54` excluded across `4` rule batches).
- **Full Split 5-Judge `ps-review` Panel (`Wave J-6`):**
  - Rust Correctness Judge (`6e651e09`): `0 P0, 1 P1, 2 P2, 4 P3`
  - TypeScript & CI Correctness Judge (`1da4ab35`): `0 P0, 3 P1, 2 P2, 4 P3`
  - Parsimony Judge (`300316da`): `0 P0, 1 P1, 3 P2, 3 P3`
  - Product Judge (`1335dd58`): `0 P0, 3 P1, 2 P2, 1 P3`
  - Security Judge (`58427bba`): `0 P0, 2 P1, 1 P2, 6 P3`
- **Delta `ps-review` Verification Auditor (`8512efcc-bdfc-49d0-9507-d60cd7278bd3`):** Verified all Phase 12 remediations across `b12021c5`, identified 1 remaining `cmd.exe` single-quote breakout edge case (`P1-1`) plus 2 minor `P3` items, verified their remediation in `c2061d6b`, and issued final verdict **`PASS` (`P0: 0, P1: 0, P2: 0, P3: 0`)**.

---

## 7. MIT Provenance & Zero Legacy Branding Attestation

- Upstream MIT provenance notices (`LICENSE` / `THIRD_PARTY_NOTICES.md`) are preserved across transplanted Rust crates.
- `git grep -i "jcode" -- crates/engine/` returns `0` matches, continuously enforced across all 3 OSes in `.github/workflows/native-engine-matrix.yml` (`grep -rniE 'telemetry\.jcode\.sh|1jehuang|jcode' crates/engine`).
