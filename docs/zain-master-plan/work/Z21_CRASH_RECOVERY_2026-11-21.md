# Z-21 — Session / workspace restore + crash-recovery (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **DONE_UNREVIEWED** (GATE-J13 Increment-1 reopen met: 3 consecutive installed unclean-kill passes; GATE-REC-01 still **NOT_MET** — Increment 4 proved supervised **DB+recovery** preserve/answer path; UI re-show journey, worktrees UI, mid-capture kill remain)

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

## Increment 2 deliverables

1. `--mid-turn` mode on `j13-resume-interrupted.ts`: replay Showcase → kill during early assistant/plan stream → relaunch → assert run `cancelled` + thread/composer re-openable.
2. Seed `refs/zain/checkpoints/z21-j13-fixture/ordinal/0` in fixture workspace; `git fsck --no-dangling --connectivity-only` + `cat-file` after unclean kill.
3. Helper `startReplayShowcaseUntilEarly` / `assertComposerReady` in `scripts/journeys/lib/fwb-steps.ts`.

### How to run

```powershell
cd D:\Zain-Dev

# Increment 1 (reopen after unclean kill):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\run1

# Increment 2 (mid-turn + checkpoint fsck):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --mid-turn `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\mid-turn1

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

| Check                                                            | Result                                                                                                                                                             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Donor recovery services + outbox reconcile present               | Yes (inventory)                                                                                                                                                    |
| Unit: `ProviderRuntimeRecoveryService` “cancels a stale waiting” | **PASS** (1 passed / 13 skipped, `vp test run`, ~45s)                                                                                                              |
| Fixture projects/threads persist in `statev2.sqlite`             | Yes (fixture inspect + journey DB assert)                                                                                                                          |
| Unclean kill + UI reopen on installed build                      | **PASS** `J13_PASSED_INCREMENT1` — `D:\zain-build\journey-j13\run5\j13-results.json`                                                                               |
| Mid-turn kill → turn marked cancelled/interrupted                | **PASS** `J13_PASSED_INCREMENT2` — `D:\zain-build\journey-j13\mid-turn1\j13-results.json`                                                                          |
| Checkpoint `git fsck` after unclean kill (seeded hidden ref)     | **PASS** (same mid-turn1 run; seeded ref, not mid-capture kill)                                                                                                    |
| Three consecutive installed unclean-kill reopen runs (GATE-J13)  | **PASS** — `consec-1` / `consec-2` / `consec-3` all `J13_PASSED_INCREMENT1`                                                                                        |
| Supervised pending prompts re-shown                              | **Partial** — Increment 4: recovery unit + runtimeLayer prove cards stay pending/answerable after reconcile; **Electron UI re-show after unclean kill still open** |
| Worktrees re-shown in UI                                         | **Gap** (fixture `worktree_path` null)                                                                                                                             |
| Kill during live `checkpoint.capture` + outbox requeue           | **Gap** (fsck only covers seeded refs after kill, not capture-in-flight)                                                                                           |
| GATE-J13                                                         | **MET** (Increment-1 reopen path; 3 consecutive installed runs)                                                                                                    |
| GATE-REC-01                                                      | Still **NOT_MET** (UI supervised re-show / worktrees / mid-capture gaps)                                                                                           |

### run5 results (Increment 1 — installed `Zain.exe`)

```text
JOURNEY_STATUS=J13_PASSED_INCREMENT1
fixtureSeed=PASS launch=PASS projectThreadVisible=PASS uncleanKill=PASS
dbPersistence=PASS relaunch=PASS restoreProjectThread=PASS
```

Kill method used: `taskkill /F /PID <electron>` (no graceful `app.close`), then `taskkill /F /IM Zain.exe` to reap backend orphans. Note: `taskkill /T` while Playwright still holds the app aborted the harness (exit 13) on this host — documented limitation for later fault-injection hardening.

### mid-turn1 results (Increment 2 — installed `Zain.exe`)

```text
JOURNEY_STATUS=J13_PASSED_INCREMENT2
fixtureSeed=PASS checkpointSeed=PASS launch=PASS projectThreadVisible=PASS
midTurnStream=PASS uncleanKill=PASS checkpointFsck=PASS dbPersistence=PASS
runTerminalized=PASS relaunch=PASS restoreProjectThread=PASS threadReopenable=PASS
```

Observed runs after relaunch (DB read post-exit):

| run_id                                     | status    | notes                                     |
| ------------------------------------------ | --------- | ----------------------------------------- |
| `run:thread:launch-check-thread:ordinal:1` | cancelled | Mid-turn stream killed; startup recovery  |
| `run:thread:launch-check-thread:ordinal:2` | completed | Appeared after relaunch (all-terminal OK) |

Early stream signal used: plan text `Add a clamp helper` (before edit-permission pause). Composer re-focus after relaunch succeeded. Checkpoint ref `refs/zain/checkpoints/z21-j13-fixture/ordinal/0` survived unclean kill; `git fsck --no-dangling --connectivity-only` clean.

### Three consecutive Increment-1 runs (GATE-J13 — 2026-11-21)

Executable: `D:\zain-build\smoke-install\Zain.exe`. Mode: default (NOT `--mid-turn`). Stray `Zain.exe` killed between runs; one Electron at a time.

| Slot     | Artifacts dir                        | JOURNEY_STATUS          |
| -------- | ------------------------------------ | ----------------------- |
| consec-1 | `D:\zain-build\journey-j13\consec-1` | `J13_PASSED_INCREMENT1` |
| consec-2 | `D:\zain-build\journey-j13\consec-2` | `J13_PASSED_INCREMENT1` |
| consec-3 | `D:\zain-build\journey-j13\consec-3` | `J13_PASSED_INCREMENT1` |

```text
consec-1: JOURNEY_STATUS=J13_PASSED_INCREMENT1
consec-2: JOURNEY_STATUS=J13_PASSED_INCREMENT1
consec-3: JOURNEY_STATUS=J13_PASSED_INCREMENT1
```

Shared step mask (all three): `fixtureSeed/checkpointSeed/launch/projectThreadVisible/uncleanKill/checkpointFsck/dbPersistence/relaunch/restoreProjectThread=PASS`; mid-turn steps `SKIP`.

## Increment 4 deliverables (supervised prompts — DB+recovery proof)

Honest scope: **no new Electron `--supervised` journey** this increment (j13 UI unclean-kill is heavy/flaky for prompt seeding). Prefer proving donor recovery already in tree.

### Donor behavior (research)

`ProviderRuntimeRecoveryService.reconcileProjection`:

1. Pending `runtimeRequests` with `kind === "user_input"`, `responseCapability.type === "live"`, and a matching `user_input_request` turn item with non-empty question text are **reconstructable**.
2. Reconcile rewrites those requests to `responseCapability: { type: "message" }` (lost live provider callback cannot resume; a new user message can answer).
3. Nodes / turn items for those requests are excluded from process-loss cancel (`messageRequestNodeIds`), so cards stay **waiting/pending**.
4. The in-flight run is still terminalized (`cancelled`). Approvals / empty-text / provider-native subagent questions expire or cancel.

Already-message-capable async questions need no write (`preserves async questions across startup and shutdown`).

### Proof runs (2026-11-21)

```powershell
cd D:\Zain-Dev\apps\server

# Unit: live AskUserQuestion → message + cards not cancelled
vp test run src/orchestration-v2/ProviderRuntimeRecoveryService.test.ts `
  -t "converts reconstructable live user_input|preserves async questions"
# → 2 passed

# Integration: reconcile keeps cards pending + answerable after startup/shutdown
vp test run src/orchestration-v2/runtimeLayer.test.ts `
  -t "recovers only reconstructable user questions|answers an async question after its provider exits"
# → 3 passed
```

| Check                                                                                                                       | Result                           |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Unit: convert live `user_input` → `message`; do not cancel question node/item                                               | **PASS** (new focused test)      |
| Unit: already-`message` async question needs no process-loss write                                                          | **PASS**                         |
| Integration: reconstructable questions stay pending on startup/shutdown reconcile; answerable via `runtime-request.respond` | **PASS** (2× each + answer-once) |

Not claimed: installed UI still shows the AskUserQuestion / supervised card after unclean kill + relaunch.

## Remaining GATE-REC-01 gaps (honest)

1. Supervised / pending user-input prompts **re-shown in installed UI** after unclean kill (DB+recovery path proven in Increment 4; Electron journey still open — optional `j13 --supervised`).
2. Worktrees re-shown in UI (fixture has null `worktree_path`).
3. Kill **during** `checkpoint.capture` (outbox requeue path) — current fsck only proves seeded hidden refs survive unclean kill.
4. Wire status remains `cancelled` (not literal `interrupted`).

GATE-J13 (3 consecutive installed unclean-kill reopen) is **MET**. GATE-REC-01 remains **NOT_MET** until gaps 1–3 close (or gap 1 is accepted as recovery-only with an explicit contract note).

## Next increments (small)

1. Kill during `checkpoint.capture`; assert outbox requeue + `git fsck` on checkpoint refs created mid-capture.
2. Optional: `j13-resume-interrupted.ts --supervised` seeds pending `user_input_request` in statev2, unclean-kills, relaunches, asserts prompt visible/answerable in UI.
3. Worktree fixture + UI restore assert.
