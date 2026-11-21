# Z-21 — Session / workspace restore + crash-recovery (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **IN_PROGRESS** (inventory + reopen-after-unclean-exit sketch; GATE-REC-01 / full GATE-J13 not met)

## Contract (read)

`11-TASK-CONTRACTS.md` § Z-21 · UX J13 · gates `GATE-REC-01`, `GATE-J13`.

Acceptance (R0): after relaunch, projects / threads / worktrees / pending supervised prompts are re-shown **or** the in-flight turn is marked interrupted; only the in-flight turn is lost; checkpoint store consistent (`git fsck` on hidden refs).

## Inventory — donor recovery already in tree

Prefer proving this over rewriting.

| Area                     | Path                                                                                                                                                                                                                                       | Role                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup recovery         | `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts`                                                                                                                                                                       | `recover` → `reconcile("startup")` on server boot; terminalizes nonterminal runs; drains process-bound outbox                                        |
| Process-loss outbox      | `apps/server/src/orchestration-v2/EffectOutbox.ts`                                                                                                                                                                                         | `reconcileAfterProcessLoss`: cancel `PROCESS_BOUND_EFFECT_TYPES`; requeue `REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS` (incl. `checkpoint.capture`) |
| Restart continuation     | `apps/server/src/orchestration-v2/RestartContinuation.ts` + `RestartBackgroundNote.ts`                                                                                                                                                     | Optional continue-after-update path (`continueThreadsAfterServerUpdate`)                                                                             |
| Startup wiring           | `apps/server/src/serverRuntimeStartup.ts`                                                                                                                                                                                                  | Imports recovery service; shutdown finalizer calls `prepareForShutdown` + `reconcile("shutdown")`                                                    |
| Durable shell state      | `~/.zain-ide/userdata/statev2.sqlite` (`ZAIN_HOME`)                                                                                                                                                                                        | `projection_projects`, `projection_threads`, orchestration_v2 projections / events / outbox                                                          |
| Desktop home             | `apps/desktop/src/app/DesktopStatePaths.ts`, `DesktopConfig.ts`                                                                                                                                                                            | `ZAIN_HOME` → `userdata/` (or `dev/`)                                                                                                                |
| Journey fixture          | `scripts/fixtures/desktop-launch/statev2.sqlite` + `scripts/journeys/lib/fixture-db.ts`                                                                                                                                                    | Seeds project `launch-check-project` + threads `Release launch check` / `Second thread`                                                              |
| Unit / integration tests | `ProviderRuntimeRecoveryService.test.ts`, `.regression.test.ts`, `RestartContinuation.test.ts`, `ProjectionRecovery.test.ts`, `testkit/OrchestratorReplayRecovery.integration.test.ts`, `FoundationPersistence.test.ts` (outbox reconcile) | Donor process-loss + restart behavior                                                                                                                |

### Status vocabulary note (honest)

Architecture text says “marks the in-flight turn interrupted.” Donor recovery writes run/turn status **`cancelled`** with detail _“Cancelled because the server restarted…”_. UI maps both `cancelled` and `interrupted` to **Stopped** (`V2LifecycleRow`). Contract language “interrupted” is UX-intent; wire status is `cancelled` unless a later increment remaps it.

### Naming collision

| Script                                       | Owns                                                              |
| -------------------------------------------- | ----------------------------------------------------------------- |
| `scripts/journeys/j13-resume-interrupted.ts` | **UX J13 / GATE-J13 / Z-21** (this task)                          |
| `scripts/journeys/j13-external-editor.ts`    | Z-13 external-editor installed path (misnumbered vs registry J13) |

## Increment 1 deliverables

1. Inventory (this file).
2. Harness helper `killInstalledAppUnclean` in `scripts/journeys/lib/harness.ts` (`taskkill /F /T` on Windows).
3. Journey sketch `scripts/journeys/j13-resume-interrupted.ts`: launch → see project+thread → unclean kill → relaunch same `ZAIN_HOME` → project+thread still present + DB assert.
4. Contract / backlog status → `IN_PROGRESS`.

### How to run

```powershell
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\run1

# DB-only smoke (no Electron):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts --skip-ui `
  --artifacts-dir D:\zain-build\journey-j13\db-only
```

Focused donor unit check (no rewrite):

```powershell
cd D:\Zain-Dev\apps\server
vp test run src/orchestration-v2/ProviderRuntimeRecoveryService.test.ts -t "cancels a stale waiting"
```

## Verified this increment

| Check                                                            | Result                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Donor recovery services + outbox reconcile present               | Yes (inventory)                                                                      |
| Unit: `ProviderRuntimeRecoveryService` “cancels a stale waiting” | **PASS** (1 passed / 13 skipped, `vp test run`, ~45s)                                |
| Fixture projects/threads persist in `statev2.sqlite`             | Yes (fixture inspect + journey DB assert)                                            |
| Unclean kill + UI reopen on installed build                      | **PASS** `J13_PASSED_INCREMENT1` — `D:\zain-build\journey-j13\run5\j13-results.json` |
| Mid-turn kill → turn marked cancelled/interrupted                | **Gap** — not exercised                                                              |
| Supervised pending prompts re-shown                              | **Gap**                                                                              |
| Worktrees re-shown in UI                                         | **Gap** (fixture `worktree_path` null)                                               |
| Checkpoint `git fsck` after kill mid-capture                     | **Gap**                                                                              |
| GATE-REC-01 / GATE-J13                                           | Still **NOT_MET**                                                                    |

### run5 results (installed `Zain.exe`)

```text
JOURNEY_STATUS=J13_PASSED_INCREMENT1
fixtureSeed=PASS launch=PASS projectThreadVisible=PASS uncleanKill=PASS
dbPersistence=PASS relaunch=PASS restoreProjectThread=PASS
```

Kill method used: `taskkill /F /PID <electron>` (no graceful `app.close`), then `taskkill /F /IM Zain.exe` to reap backend orphans. Note: `taskkill /T` while Playwright still holds the app aborted the harness (exit 13) on this host — documented limitation for later fault-injection hardening.

## Next increments (small)

1. Mid-turn fault: `--replay` + kill during assistant stream; assert run terminalized (`cancelled`) and thread re-openable / re-sendable.
2. Kill during `checkpoint.capture`; assert outbox requeue + `git fsck` on checkpoint refs.
3. Supervised / pending user-input preservation (recovery already keeps some async questions — cover with journey).
4. Three consecutive installed runs for GATE-J13.
