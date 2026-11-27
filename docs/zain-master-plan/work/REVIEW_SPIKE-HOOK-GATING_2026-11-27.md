# IRP-1 Engineering Review — Step A1 `C-01` Spike-Hook Gating (`ADR-Z01`)

```text
DATE     = 2026-11-27
BRANCH   = build/first-working
SCOPE    = apps/server/src/coreBridge/{codexCoreMediation.ts,coreMediationHooks.test.ts} + apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts
CYCLES   = 2 (Cycle 1 CHANGES_REQUESTED -> Cycle 2 PASS)
VERDICT  = PASS ([MUST-FIX]: None)
```

Panel: `deterministic-rules=ocr-v1.14.4(delegate preview+rule); correctness=research(663999ce-2f66-4f95-b56b-bbf1a5da9b2a); parsimony=research(663999ce-2f66-4f95-b56b-bbf1a5da9b2a); product=research(663999ce-2f66-4f95-b56b-bbf1a5da9b2a); security=research(663999ce-2f66-4f95-b56b-bbf1a5da9b2a)`

Data-path disclosure: OCR CLI = local deterministic file selection/rules; review inference = host-agent subagent model (remote provider), applied to public-repository content only; no secrets in diff (scan run).

---

## 1. Change Summary (`ADR-Z01` / Option A Disposition)

Following `docs/zain-master-plan/work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md` (`CRITICAL-2`, `CRITICAL-3`) and Planner Option A (`ADR-Z01`), live R1 spike hooks were gated off by default in R0b product paths while keeping `C-01` library, `--effect-spike` RPC, and unit-test evidence intact:

- `apps/server/src/coreBridge/codexCoreMediation.ts`: `afterCodexApprovalDecision` checks `HostProcess.Environment` up front and returns immediately with zero spawns and zero Core calls unless `ZAIN_CORE_MEDIATION_SPIKE === "1"` or `ZAIN_REQUIRE_CORE_MEDIATION === "1"`. Existing soft-skip / `Effect.die` fail-closed semantics remain unchanged when opted in.
- `apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts`: Removed `writeTextFile` entry from `clientFileSystem` (and unused `writeAntigravityClientTextFile` import), restoring alignment with `AntigravityAcpSupport.ts:132` (`writeTextFile: false`) and leaving client writes with the agent's diff tools until `C-08`. Kept `writeAntigravityClientTextFile` (`AntigravityClientFiles.ts:116`) and `recordAcpFsWriteThroughCore` in place for `C-01` / `C-08`.
- `apps/server/src/coreBridge/coreMediationHooks.test.ts`: Retained `ZAIN_CORE_MEDIATION_SPIKE="1"` / `ZAIN_REQUIRE_CORE_MEDIATION="1"` tests and added unconditional dummy-binary + live-binary default-off assertions plus a live `ZAIN_CORE_MEDIATION_SPIKE="1"` opt-in test.

---

## 2. Review Cycle Findings & Dispositions

### Cycle 1 (`CHANGES_REQUESTED`)

| ID         | Severity     | Location                                  | Summary & Disposition                                                                                                                                                                                                                                                                                                            |
| ---------- | ------------ | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1-C1-MF1  | `[MUST-FIX]` | `coreMediationHooks.test.ts:34-60,96-166` | Existing soft-skip test omitted `ZAIN_CORE_MEDIATION_SPIKE: "1"` (making it a default-off no-op rather than testing soft-skip), and `ZAIN_CORE_MEDIATION_SPIKE="1"` had zero test coverage -> **FIXED** in Cycle 2 (`ZAIN_CORE_MEDIATION_SPIKE: "1"` added to Test 1 + live `ZAIN_CORE_MEDIATION_SPIKE="1"` receipt test added). |
| A1-C1-ADV1 | `[ADVISORY]` | `coreMediationHooks.test.ts:132-166`      | Default-off test skipped silently when `debugCorePath` was absent and only checked `effect_receipts.jsonl` -> **FIXED** in Cycle 2 (added unconditional dummy regular file `ZAIN_CORE_PATH` check verifying `receiptsRoot` is never created, plus live `debugCorePath` check when present).                                      |
| A1-C1-ADV2 | `[ADVISORY]` | `codexCoreMediation.ts:8,10,30`           | JSDoc cited `work/...` instead of repo-root path and omitted `ZAIN_REQUIRE_CORE_MEDIATION=1`; `Effect.catch` re-yielded `HostProcess.Environment` as `environment` -> JSDoc **FIXED** in Cycle 2; redundant `L31` `HostProcess.Environment` yield retained intentionally per planner scope boundary (harmless).                  |
| A1-C1-ADV3 | `[ADVISORY]` | `AntigravityClientFiles.ts:116`           | Retaining `writeAntigravityClientTextFile` exported with zero remaining callers leaves a `knip:exports` unused-export finding (`knip:check` passes cleanly because it runs `--include files,dependencies`). **INTENTIONALLY RETAINED** as `C-01` / `C-08` evidence per Planner Option A.                                         |

### Cycle 2 (`PASS`)

- **Verdict**: `PASS` (`[MUST-FIX]: None`, `[ADVISORY]: None` new).
- Confirmed all 3 modified files (`codexCoreMediation.ts`, `AntigravityAdapterV2.ts`, `coreMediationHooks.test.ts`) pass OCR quality/security checks and `ps-review` bars.

---

## 3. Post-Fix Verification Snapshot

- `pnpm exec vp fmt --check` & `pnpm exec vp lint --report-unused-disable-directives`: **PASS** (`exit 0`)
- `pnpm exec vp test run src/coreBridge --maxWorkers=1`: **PASS** (`Test Files 10 passed (10)`, `Tests 30 passed (30)`, `19.10s`)
- `pnpm exec vp test run src/orchestration-v2/Adapters/AntigravityAdapterV2.test.ts --maxWorkers=1`: `12 passed | 2 failed (14)` (`36.44s`) — **`L339` (`assert.isUndefined(writeTextFile)`) and `L334-377` PASSED**; remaining 2 failures are unprivileged Windows host `fileSystem.symlink` `EPERM` at `L379` (`NOT_RUN on this host`) and pre-existing `L548`.
- `pnpm exec vp test run src/orchestration-v2/Adapters/CodexAdapterV2.test.ts --maxWorkers=1`: **PASS** (`Test Files 1 passed (1)`, `Tests 141 passed (141)`, `103.05s`)
- `pnpm --filter zain typecheck` + `node scripts/tsc-ratchet.mjs --from-file D:\zain-build\tmp\tsc-after.txt`: **PASS** (`COREBRIDGE_ERRORS=0`, `60` ratcheted errors across `15` files, `exit 0`).
