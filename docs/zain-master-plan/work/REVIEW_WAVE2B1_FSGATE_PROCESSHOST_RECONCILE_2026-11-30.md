# IRP-1 Independent Review Record — Wave 2B-1 (`P2-B`, `H-08`, `C-25`, `C-26`, `C-01..C-06`)

- **Date:** 2026-11-30
- **Reviewer Agent:** `3daabf38-d542-4671-90c2-ec3a07c9a77a` (`research`, read-only sandbox)
- **Workspace / Branch:** `D:\Zain-Dev` / `build/first-working` (atop `c32cc18fe407b7ce8743f3af3bb9528e2d77ba27`)
- **Round 1 Verdict:** `FAIL` (`0 P0`, `9 P1`, `7 P2`)
- **Round 2 Verdict:** **`PASS_WITH_ADVISORIES`** (`0 P0`, `0 P1`, `9 P2`)

## 1. Authoritative Scope Rulings Verified

1. **`Y-01` Deferred to Wave 2B-2:** `Y-01` (`apps/server/src/mcp/McpHttpServer.ts` `preview_*` tools, `zain-task-backlog.csv` row 119, depends on `C-05, C-12`) remains `NOT_STARTED`. Wave 2B-1 claims no `Y-01` completion and no default-on `S1–S8` seam enforcement (`server.ts` registers only `ProcessHost.layer` and `FsGate.layer` in DI).
2. **Backlog Promotion Policy (`C-01..C-06`, `C-25`, `C-26`, `H-08` -> `DONE`):** Valid per `11-TASK-CONTRACTS.md §2.1` and `tools/zmp.py:45` (`DONE_STATUSES = {"DONE", "DONE_UNREVIEWED"}`), matching `F-02`/`F-05`/`F-10`/`F-11` atop `Q-05 = DONE_UNREVIEWED`, while `GATE-R0A-EXIT` and `GATE-R1-EXIT` remain `NOT_MET`.

## 2. Round 1 P1 & Targeted P2 Remediations Verified

| Finding                                | Resolution Summary & Anchors                                                                                                                                                                                                                                                                                                                                         |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P1 #1 (`C-26`)**                     | Removed legacy `reconcile_effects("observation")` boolean bypass (`crates/core/src/effect_engine.rs`); added `is_opaque_never_class` (`crates/core/src/reconcile_contracts.rs`) so `report_effect` rejects `APPLIED`/`NOT_APPLIED` for opaque classes; updated `c04_c05_effects_and_policy.rs` + added fail-closed `c26_reconcile_contracts.rs` tests.               |
| **P1 #2 (`C-26` / `REC-05`)**          | Added `skip_merge_sha_pin_check` mutation control (`reconcile_contracts.rs`) and end-to-end mismatched head SHA `git.pr.merge` fail-closed test (`c26_reconcile_contracts.rs`).                                                                                                                                                                                      |
| **P1 #3 (`H-08` / `FSG-08`)**          | Enforced `replace_existing = initial_preimage.is_some()` + pre-replace `share_access = 0` target ID lock + post-replace `file_id == staged.file_id` recheck (`fs_gate.rs`); added 35-iteration concurrent `mklink /J` junction-swap stress test (`h08_fs_gate.rs`).                                                                                                  |
| **P1 #4 (`H-08` / `FSG-07`)**          | Evaluated `stat_leaf_under` unconditionally on rename destination even when `replace_existing=true` (`fs_gate.rs`), backed by `rename_within_root(..., true)` junction rejection test (`h08_fs_gate.rs`).                                                                                                                                                            |
| **P1 #5 (`H-08` / `FSG-07`)**          | Made `interpret_case_sensitive_query` fail closed on unexpected `NTSTATUS`; added deterministic `LONGAL~1.TXT` + `skip_name_check` mutation control + case-sensitive query unit checks (`fs_gate.rs`) and `h08_fs_gate.rs` integration checks.                                                                                                                       |
| **P1 #6 (`C-25` / `PH-01`)**           | Moved `wait` onto worker threads holding `ProcessWaitHandle` (`Arc<OwnedHandle>`), implemented `unsafe impl Send for PseudoConsoleGuard`, added `--parent-pid` `spawn_parent_death_watchdog` (`process_host.rs`, `host_cli.rs`, `main.rs`, `ProcessHost.ts`), and added concurrent `wait`+`terminate` & `--parent-pid` tests (`c25_process_host.rs`).                |
| **P1 #7 (`C-25` / `PH-02/04`)**        | Restricted `attest_quiescence_impl` PID skipping strictly to `ERROR_INVALID_PARAMETER (87)`; `ERROR_ACCESS_DENIED` and `query_creation_time` errors fail closed as `Running` (`process_host.rs`).                                                                                                                                                                    |
| **P1 #8 (`C-25` / `PH-05`)**           | Added tokenized `tokenize_command_words` scanning in `classify_escape_risk` (`process_host.rs`) catching shell-wrapped `wmic`/`schtasks`/`sc`, tested in `c25_process_host.rs` and `ProcessHost.test.ts` (`cmd.exe /c "wmic process call create calc"`).                                                                                                             |
| **P1 #9 (`PH-01` / `ProcessHost.ts`)** | Added ConPTY + `ping.exe` grandchild abrupt-kill `KILL_ON_JOB_CLOSE` test (`c25_process_host.rs`); updated `ProcessHost.ts` `stop()` (`#stopped = true`, immediate `#failAll`, non-respawn guard, typed `Effect.fail` decoders) + `ProcessHost.test.ts` `stop()` cancellation test.                                                                                  |
| **P2 #1, #2, #5, #6**                  | Resolved `/??/` (`\??\`) & `/??/unc/` normalization (`policy.rs`); UTF-8 `.get(..)` bounds + `size_of::<RawHandle>()` offsets (`fs_gate.rs`); case-insensitive env deduplication & dead helper cleanup (`process_host.rs`); `16 MiB` `stream_buffer_overflow` (`host_cli.rs`), `StringDecoder("utf8")` (`ProcessHost.ts`), and typed `decodeObjectId` (`FsGate.ts`). |

## 3. Non-Blocking P2 Advisories Tracked for Follow-On Waves

1. `C-26` (`reconcile_contracts.rs` / `effect_engine.rs`): extend `report_effect` opaque refusal from `"opaque_never"` to unrecognized `"unknown_opaque"` custom classes.
2. `H-08` (`fs_gate.rs:953-1007`): existing-file replacement unlocks `share_access=0` right before `FileRenameInformation`; additionally re-open destination `leaf` under `parent_raw` after rename for extra handle confirmation.
3. `H-08` (`h08_fs_gate.rs:134,156`): live 8.3 & `fsutil setCaseSensitiveInfo` checks skip conditionally on unprivileged/8.3-disabled hosts (deterministic unit coverage + mutation control remain green in `fs_gate.rs`).
4. `C-25` (`ProcessHost.ts`, `process_host.rs:964-989`): `--process-host` daemon relies on `--parent-pid` watchdog + `stdin` EOF rather than an OS outer Job Object; bind parent creation time when passing `--parent-pid`.
5. `C-25` (`process_host.rs:928-946`): `attest_quiescence_impl` fails closed (`Running`) on `ERROR_ACCESS_DENIED` rather than retrying `PROCESS_QUERY_LIMITED_INFORMATION` alone to verify `creation_time`.
6. `C-25` (`process_host.rs:80-134`): lexical `classify_escape_risk` does not decode caret/env/`-EncodedCommand` obfuscation (already accepted R1 residual risk per `17 §3`).
7. `H-08` R3 Unix parity (`fs_gate.rs:1227-1569`): Linux x86_64 `O_*`/`ELOOP` constants and missing post-rename `file_id` recheck deferred to R3 (`19 §3`).
8. `C-25` R3 Unix parity (`process_host.rs:994-1129`): cgroup v2 + `pidfd` / macOS `UnsupportedPlatform` deferred to R3 (`17 §3`).
9. `PH-07` (`processHostImportGate.ts` & Wave 2B-2): regex import scanner misses `getBuiltinModule`/`createRequire`, and 27 non-`ProcessHost` allowlisted files + `S1–S8` seams / `Y-01` await Wave 2B-2 (`C-07..C-13`, `Y-01`).

## 4. Verification Ledger (Post-Final Edit)

- **Rust:** `cargo test --locked -j 2 -p zain-contracts -p zain-core` -> `38` + `268` = `306 passed, 0 failed, 0 ignored` (`0` warnings in Zain crates; both orchestrator and `3daabf38` observed identical `306/306`); `cargo build --locked -j 2` (`debug`, `--release`, `--target x86_64-pc-windows-msvc --release`) exited `0`.
- **TS & Static Gates:** `pnpm run lint` (`0` errors), `node scripts/tsc-ratchet.mjs` (`0/0`), `vp run typecheck` (`29/29`), `pnpm run knip:check` (exit `0`), `node scripts/check-process-host-imports.mjs` (`scanned=3000 allowlisted=28 violations=0`), `node scripts/check-zain-product-identity.mjs` (`PASS`, `entries=15`).
- **Vitest (`--maxWorkers=1`):** `apps/server` (`ProcessHost.test.ts`, `FsGate.test.ts`, `src/coreBridge`, `AntigravityClientFiles.test.ts`) = `14` files, `45` tests passed; `scripts/lib/processHostImportGate.test.ts` = `1` file, `3` tests passed (observed by both orchestrator and `3daabf38`).
- **Secret / Process Check:** `z03_scan` across modified/untracked files & diff = `0` real secrets/PII; `0` stray `zain-core.exe` processes.

## 5. Build Learning

`Build Learning:` Separate Rust-level deterministic unit mutation controls (`LONGAL~1.TXT`, `skip_name_check`, `interpret_case_sensitive_query` status matrix) from host-capability-dependent OS setup checks (`8.3` SFN creation, `fsutil`) so every R1 security invariant has non-skipping regression coverage even on non-elevated Windows volumes.
