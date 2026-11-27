# IRP-1 Engineering Review — CoreBridge Regression Fix & TypeScript Ratchet

```text
DATE     = 2026-11-27
BRANCH   = build/first-working
SCOPE    = apps/server/src/coreBridge/* + scripts/tsc-ratchet.mjs + tsc-baseline-apps-server.json + knip.jsonc
CYCLES   = 3 (Cycle 1 CHANGES_REQUESTED -> Cycle 2 CHANGES_REQUESTED -> Cycle 3 PASS)
VERDICT  = PASS ([MUST-FIX]: None)
```

Panel: `deterministic-rules=ocr-v1.14.4(delegate preview+rule); correctness=research(b48c2c5c-99f4-49a1-ab08-c9ed1d5baefe); parsimony=research(b48c2c5c-99f4-49a1-ab08-c9ed1d5baefe); product=research(b48c2c5c-99f4-49a1-ab08-c9ed1d5baefe); security=research(b48c2c5c-99f4-49a1-ab08-c9ed1d5baefe)`

Data-path disclosure: OCR CLI = local deterministic file selection/rules; review inference = host-agent subagent model (remote provider), applied to public-repository content only; no secrets in diff (scan run).

---

## 1. Scope Reviewed

- **CoreBridge & Hook Fixes (`apps/server/src/coreBridge/`):**
  - Replaced missing `effect@4.1.2` `Effect.catchAll` calls with `Effect.catch` / `Effect.catchIf` in `codexCoreMediation.ts` and `recordAcpFsWriteThroughCore.ts`, restored `HostProcess` context forwarding via `Effect.context` / `Effect.runPromiseWith`, and ensured `Effect.ensuring(Effect.promise(() => client.close()))` awaits async child exit.
  - Serialized `CoreBridgeSession.stop()` with `#stopPromise` + synchronous-settlement guard, awaited child exit (`3_000ms` graceful + `SIGKILL` + `1_000ms`), converted `EffectSpikeClient.close()` to idempotent `async close(): Promise<void>` (with upfront `#queue` rejection, `open()` initial `ping` failure cleanup, and `stdin` `EPIPE` listeners across `CoreBridgeSession.ts`, `EffectSpikeClient.ts`, and `CoreBridge.ts`), and updated test cleanups (`EffectSpikeClient.test.ts`, `mediateEffect.test.ts`, `coreMediationGate.test.ts`).
  - Fixed all strict TS/Effect diagnostics across `src/coreBridge/*` (`44 -> 0` errors; cascading `CodexAdapterV2.ts` `15 -> 0` and `AntigravityClientFiles.ts` `3 -> 0`).
  - Added `@effect/vitest` (`it.live`) unit tests in `coreMediationHooks.test.ts` (`6` tests) and concurrent `stop()` / restart race checks in `CoreBridgeSession.test.ts`.
- **TypeScript Ratchet (`scripts/tsc-ratchet.mjs`, `docs/zain-master-plan/work/tsc-baseline-apps-server.json`, `knip.jsonc`):**
  - Enforces non-regression against the remaining `60` ratcheted `apps/server` TS errors across `15` non-`coreBridge` files.

---

## 2. Review Cycle Findings & Dispositions

### Cycle 1 (`CHANGES_REQUESTED`)

| ID      | Severity     | Location                                                                                     | Summary & Disposition                                                                                                                                                                                                                                                                                     |
| ------- | ------------ | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1-MF1  | `[MUST-FIX]` | `CoreBridgeSession.ts:81-110,74-78`                                                          | Concurrent `stop()` / `start()`-catch calls bypassed exit await because `#child`/`#childExitPromise` were nulled and `#state` reset before awaiting exit -> **FIXED** in Cycle 2/3 (`#stopPromise` + `finally` cleanup).                                                                                  |
| C1-MF2  | `[MUST-FIX]` | `coreMediationHooks.test.ts`, `scripts/tsc-ratchet.mjs`, `recordCodexApprovalThroughCore.ts` | `vp lint` failed on `no-global-process-runtime` & `no-manual-effect-runtime-in-tests`; `vp fmt --check` failed on `recordCodexApprovalThroughCore.ts:30-31` -> **FIXED** in Cycle 2 (`@effect/vitest` `it.live`, `HostProcess.Platform.defaultValue()`, `oxlint-disable` on `tsc-ratchet.mjs`, `vp fmt`). |
| C1-MF3  | `[MUST-FIX]` | `scripts/tsc-ratchet.mjs:35-36`                                                              | `--baseline` silently defaulted to `DEFAULT_BASELINE_PATH` on missing value -> **FIXED** in Cycle 2 (threw error on missing or `--*` flag values for both `--baseline` and `--from-file`, normalized with `NodePath.resolve`).                                                                            |
| C1-ADV1 | `[ADVISORY]` | `CoreBridgeSession.ts`, `EffectSpikeClient.ts`                                               | (a) Clear `exitFallbackTimer` & always await exit in `CoreBridgeSession.ts` -> **FIXED** Cycle 2. (b) Drain `#queue` up front in `EffectSpikeClient.close()` -> **FIXED** Cycle 2. (c) Extract shared child-termination helper -> **DEFERRED** (`BASELINE §3 #4`).                                        |
| C1-ADV2 | `[ADVISORY]` | `EffectSpikeClient.ts:201`, `CoreBridge.ts:150-167`, `stdin`                                 | (a) Close client on `open()` `ping` failure -> **FIXED** Cycle 2. (b) Attach `stdin` `EPIPE` error listeners -> **FIXED** Cycle 2. (c) Make `probeCoreHealth` await child exit -> **DEFERRED** (`BASELINE §3 #4`).                                                                                        |
| C1-ADV3 | `[ADVISORY]` | `scripts/tsc-ratchet.mjs:112-150`                                                            | Fail on unparseable `error TS\d+` even under `--from-file` + use `Object.hasOwn` -> **FIXED** Cycle 2.                                                                                                                                                                                                    |
| C1-ADV4 | `[ADVISORY]` | `recordAcpFsWriteThroughCore.ts:86-89`                                                       | Pre-existing wrapper converts `performWrite` failures into `CoreBridgeError("malformed_response")` when Core is active -> **DEFERRED** (`BASELINE §3 #4`).                                                                                                                                                |
| C1-ADV5 | `[ADVISORY]` | `coreMediationHooks.test.ts`                                                                 | Live Core tests skip when `zain-core.exe` absent; add mock-binary failure tests -> **DEFERRED** (`BASELINE §3 #4`).                                                                                                                                                                                       |

### Cycle 2 (`CHANGES_REQUESTED`)

| ID      | Severity     | Location                      | Summary & Disposition                                                                                                                                                                                                                                                                                                                                                     |
| ------- | ------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C2-MF1  | `[MUST-FIX]` | `CoreBridgeSession.ts:88-130` | Calling `stop()` when `#child === null` or `#childExitPromise === null` hit zero `await`s inside the async IIFE, running `finally { this.#stopPromise = null; }` synchronously before `this.#stopPromise = promise` poisoned the instance permanently -> **FIXED** in Cycle 3 (`settledSynchronously` flag + regression assertions in `CoreBridgeSession.test.ts:80-99`). |
| C2-ADV1 | `[ADVISORY]` | `CoreBridgeSession.ts:67-84`  | Use `while (this.#stopPromise !== null)` in `start()` and remove redundant `finally { this.#state = "stopped"; }` in `start()`'s `catch` -> **FIXED** in Cycle 3.                                                                                                                                                                                                         |
| C2-ADV2 | `[ADVISORY]` | `scripts/tsc-ratchet.mjs:122` | Strip ANSI escapes before checking `/\berror TS\d+/` on `--from-file` -> **DEFERRED** (`BASELINE §3 #4`, minor).                                                                                                                                                                                                                                                          |

### Cycle 3 (`PASS`)

- **Verdict**: `PASS` (`[MUST-FIX]: None`, `[ADVISORY]: None`).
- Verified `settledSynchronously` guard prevents `#stopPromise` poisoning, `while (this.#stopPromise !== null)` serializes concurrent `start()`/`stop()`, and new `CoreBridgeSession.test.ts` test covers `stop()`-while-stopped -> `start()` -> `Promise.all([stop(), stop()])` -> `start()` -> `stop()` -> `rmSync(dataRoot)`.

---

## 3. Residual Risk Judgment (Windows Host ACP Symlink Gap)

During caller verification (`pnpm exec vp test run src/provider/acp --maxWorkers=1`), `164/167` tests passed while `3` tests failed during fixture setup with `PlatformError: PermissionDenied: FileSystem.symlink` (`Error: EPERM`) because the host Windows account lacks `SeCreateSymbolicLinkPrivilege` / Developer Mode:

- `src/provider/acp/AntigravityChildWork.test.ts:207, 242` (`2` tests)
- `src/provider/acp/AntigravityTurnOutcome.test.ts:189` (`1` test)

**Reviewer Assessment:**

- **For this diff (IRP-1):** **Low / acceptable residual risk** for committing to `build/first-working` because zero files under `src/provider/acp/` were edited, the `EPERM` happens in `fs.symlink` test-fixture creation before production containment logic runs, `AntigravityClientFiles.ts` symlink containment is untouched, and all `164` runnable ACP tests passed.
- **For release / GATE qualification:** **Blocking (must NOT be waived)** — these `3` symlink-escape tests (`NOT_RUN on this host (symlink privilege)`) must be made Windows-capability-aware or verified on Linux/macOS CI / Developer-Mode Windows before GATE sign-off (`BASELINE §3 #2`).

---

## 4. Final Verification Snapshot (Post Cycle 3 Final Edits)

- `pnpm exec vp fmt --check` (all 19 touched/added code, test, script, and config files): **PASS** (`exit 0`)
- `pnpm exec vp lint --report-unused-disable-directives`: **PASS** (`exit 0`)
- `pnpm exec vp test run src/coreBridge --maxWorkers=1`: **PASS** (`Test Files 10 passed (10)`, `Tests 28 passed (28)`, `Duration 6.70s`)
- `pnpm exec vp test run src/orchestration-v2/Adapters/CodexAdapterV2.test.ts --maxWorkers=1`: **PASS** (`141 passed (141)`, `82.24s`; `codexCoreMediation.ts` unchanged functionally afterward, formatting-only in `recordCodexApprovalThroughCore.ts`)
- `pnpm --filter zain typecheck` + `node scripts/tsc-ratchet.mjs --from-file D:\zain-build\tmp\tsc-after.txt`: **PASS** (`COREBRIDGE_ERRORS=0`, `60` ratcheted errors across `15` non-`coreBridge` files, `exit 0`; missing `--baseline` fails `1`, unparseable `--from-file` fails `2`)
- `pnpm exec vp run knip:check` + `knip --workspace scripts`: **PASS** (`tsc-ratchet.mjs` registered in `knip.jsonc`, `0` issues for `tsc-ratchet.mjs`)
