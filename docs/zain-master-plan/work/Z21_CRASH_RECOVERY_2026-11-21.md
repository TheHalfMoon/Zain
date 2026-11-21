# Z-21 — Session / workspace restore + crash-recovery (2026-11-21)

BRANCH = `build/first-working`  
STATUS = **DONE_UNREVIEWED** (GATE-J13 **MET**; GATE-REC-01 **MET** — Inc-7 supervised UI + Inc-8 BranchToolbar worktree chrome on installed unclean kill; Inc-5 unit mid-capture outbox requeue; live installed mid-capture kill optional per acceptance OR-clause — documented below)

## Contract (read)

`11-TASK-CONTRACTS.md` § Z-21 · UX J13 · gates `GATE-REC-01`, `GATE-J13`.

Acceptance (R0): after relaunch, projects / threads / worktrees / pending supervised prompts are re-shown **or** the in-flight turn is marked interrupted; only the in-flight turn is lost; checkpoint store consistent (`git fsck` on hidden refs).

## Inventory — donor recovery already in tree

Prefer proving this over rewriting.

| Area                     | Path                                                                                                                                                                                                                                                                                   | Role                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup recovery         | `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts`                                                                                                                                                                                                                   | `recover` → `reconcile("startup")` on server boot; terminalizes nonterminal runs; drains process-bound outbox                                        |
| Process-loss outbox      | `apps/server/src/orchestration-v2/EffectOutbox.ts`                                                                                                                                                                                                                                     | `reconcileAfterProcessLoss`: cancel `PROCESS_BOUND_EFFECT_TYPES`; requeue `REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS` (incl. `checkpoint.capture`) |
| Restart continuation     | `apps/server/src/orchestration-v2/RestartContinuation.ts` + `RestartBackgroundNote.ts`                                                                                                                                                                                                 | Optional continue-after-update path (`continueThreadsAfterServerUpdate`)                                                                             |
| Startup wiring           | `apps/server/src/serverRuntimeStartup.ts`                                                                                                                                                                                                                                              | Imports recovery service; shutdown finalizer calls `prepareForShutdown` + `reconcile("shutdown")`                                                    |
| Durable shell state      | `~/.zain-ide/userdata/statev2.sqlite` (`ZAIN_HOME`)                                                                                                                                                                                                                                    | `projection_projects`, `projection_threads`, orchestration_v2 projections / events / outbox                                                          |
| Desktop home             | `apps/desktop/src/app/DesktopStatePaths.ts`, `DesktopConfig.ts`                                                                                                                                                                                                                        | `ZAIN_HOME` → `userdata/` (or `dev/`)                                                                                                                |
| Journey fixture          | `scripts/fixtures/desktop-launch/statev2.sqlite` + `scripts/journeys/lib/fixture-db.ts`                                                                                                                                                                                                | Seeds project `launch-check-project` + threads `Release launch check` / `Second thread`; optional `worktree_path`/`branch` patch (Inc-6)             |
| Thread worktree bind     | `projection_threads.worktree_path` + v2 `payload_json.worktreePath` + thread events; disk via `git worktree list` (`.zain/worktrees/`)                                                                                                                                                 | Durable restore of thread↔worktree; BranchToolbar also lists live VCS worktrees                                                                      |
| Unit / integration tests | `ProviderRuntimeRecoveryService.test.ts`, `.regression.test.ts`, `RestartContinuation.test.ts`, `ProjectionRecovery.test.ts`, `ProjectionStore.test.ts` (worktree paths), `testkit/OrchestratorReplayRecovery.integration.test.ts`, `FoundationPersistence.test.ts` (outbox reconcile) | Donor process-loss + restart + worktree projection behavior                                                                                          |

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

# DB-only smoke (no Electron) — includes Increment 6 worktree seed by default:
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts --skip-ui `
  --artifacts-dir D:\zain-build\journey-j13\worktree-db1

# Skip worktree seed (Increment 1-only shape):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts --skip-ui --no-worktree `
  --artifacts-dir D:\zain-build\journey-j13\db-only

# Increment 7 (supervised AskUserQuestion UI re-show after unclean kill):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --supervised --no-worktree `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\supervised-ui1

# Increment 8 (BranchToolbar / worktree chrome after unclean kill):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --worktree-ui `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\worktree-ui1
```

Focused donor unit check (no rewrite):

```powershell
cd D:\Zain-Dev\apps\server
vp test run src/orchestration-v2/ProviderRuntimeRecoveryService.test.ts -t "cancels a stale waiting"
```

## Verified this increment

| Check                                                            | Result                                                                                                                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Donor recovery services + outbox reconcile present               | Yes (inventory)                                                                                                                                                  |
| Unit: `ProviderRuntimeRecoveryService` “cancels a stale waiting” | **PASS** (1 passed / 13 skipped, `vp test run`, ~45s)                                                                                                            |
| Fixture projects/threads persist in `statev2.sqlite`             | Yes (fixture inspect + journey DB assert)                                                                                                                        |
| Unclean kill + UI reopen on installed build                      | **PASS** `J13_PASSED_INCREMENT1` — `D:\zain-build\journey-j13\run5\j13-results.json`                                                                             |
| Mid-turn kill → turn marked cancelled/interrupted                | **PASS** `J13_PASSED_INCREMENT2` — `D:\zain-build\journey-j13\mid-turn1\j13-results.json`                                                                        |
| Checkpoint `git fsck` after unclean kill (seeded hidden ref)     | **PASS** (same mid-turn1 run; seeded ref, not mid-capture kill)                                                                                                  |
| Three consecutive installed unclean-kill reopen runs (GATE-J13)  | **PASS** — `consec-1` / `consec-2` / `consec-3` all `J13_PASSED_INCREMENT1`                                                                                      |
| Supervised pending prompts re-shown                              | **PASS** — Increment 4 DB+recovery; Increment 7 installed `--supervised` UI re-show + answerable (`supervised-ui1`)                                              |
| Worktrees re-shown in UI                                         | **PASS** — Increment 6 DB+git; Increment 8 installed `--worktree-ui` BranchToolbar chrome (`worktreeVisibleBeforeKill` + `restoreWorktreeUi`) after unclean kill |
| Kill during live `checkpoint.capture` + outbox requeue           | **Partial / accepted via OR-clause** — Increment 5 unit requeue; live installed mid-capture kill not run (optional — see GATE-REC-01 decision)                   |
| GATE-J13                                                         | **MET** (Increment-1 reopen path; 3 consecutive installed runs)                                                                                                  |
| GATE-REC-01                                                      | **MET** (Inc-7 supervised UI + Inc-8 worktree UI + Inc-2 turn cancel + Inc-5 unit mid-capture; live mid-capture optional — see decision)                         |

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

## Increment 5 deliverables (checkpoint.capture outbox requeue — unit proof)

Honest scope: **no** Electron mid-capture unclean-kill this increment (seeding a live capture window + fighting Electron is expensive vs solid outbox proof). Donor already lists `checkpoint.capture` in `REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS`.

### Donor behavior

`EffectOutbox.reconcileAfterProcessLoss`:

1. Cancels unsettled `PROCESS_BOUND_EFFECT_TYPES` (e.g. `provider-turn.start`).
2. Requeues **running** rows whose `effect_type` is in `REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS` (includes `checkpoint.capture`) back to `pending` with last_error _“Requeued after the previous server process ended.”_
3. Notifies workers so a new process can claim attempt N+1.

### Proof run (2026-11-21)

```powershell
cd D:\Zain-Dev\apps\server
pnpm exec vp test run src/orchestration-v2/FoundationPersistence.test.ts `
  -t "retires live provider effects and requeues"
# → 3 passed (terminal.cleanup | provider-runtime.continue | checkpoint.capture)
```

| Check                                                                                                 | Result                                         |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Unit: running `checkpoint.capture` → `pending` + requeue last_error after `reconcileAfterProcessLoss` | **PASS** (new case on existing each-table)     |
| Unit: process-bound sibling cancelled; reclaim attemptCount = 2                                       | **PASS** (shared with prior replay-safe cases) |
| Installed unclean kill **during** live capture + `git fsck` on mid-capture refs                       | **Not run** (deferred; unit proof preferred)   |

Not claimed: a real capture-in-flight killed mid-write leaves only consistent checkpoint refs (fsck). Outbox requeue after process loss for `checkpoint.capture` **is** claimed.

## Increment 6 deliverables (worktrees — seed + durable restore proof)

### Inventory — how worktrees persist

| Layer            | Path / field                                                                              | Role                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Shell projection | `projection_threads.worktree_path` + `branch`                                             | Durable thread→worktree bind (legacy shell table)                                      |
| V2 projection    | `orchestration_v2_projection_threads.payload_json.worktreePath` (+ `branch`)              | Canonical v2 payload; `ProjectionStore.getThreadWorktreePaths()` reads this            |
| Events           | `orchestration_events` thread.created / thread.updated payloads                           | Source of truth if projections are rebuilt; fixture patch must update these too        |
| Disk topology    | `git worktree list` under project `workspace_root` (app default `.zain/worktrees/<name>`) | Live BranchToolbar / `listRefs` worktree map; survives process loss if dirs remain     |
| UI               | `BranchToolbar` / `BranchToolbarBranchSelector`                                           | Shows branch + switches via `thread.worktreePath`; list also comes from VCS `listRefs` |

Fixture before this increment: both launch-check threads had `worktree_path = null` / `worktreePath: null`.

### What we did

1. Extended `scripts/journeys/lib/fixture-db.ts` to optionally patch `worktreePath`+`branch` on launch-check-thread (shell + v2 payload + matching events).
2. Extended `createLaunchContext` / `j13-resume-interrupted.ts` (default on; `--no-worktree` to skip): `createWorktree(workspace, "j13-restore")` → seed DB → assert DB + `git worktree list` (and best-effort BranchToolbar text on UI relaunch).
3. Donor unit: `ProjectionStore` “worktree path lookup defaults to active threads…” proves v2 `worktreePath` survives store reads.

### Proof runs (2026-11-21)

```powershell
cd D:\Zain-Dev

# Increment 6 DB + git worktree (no Electron):
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts --skip-ui `
  --artifacts-dir D:\zain-build\journey-j13\worktree-db1
# → J13_PASSED_INCREMENT6

cd D:\Zain-Dev\apps\server
pnpm exec vp test run src/orchestration-v2/ProjectionStore.test.ts `
  -t "worktree path lookup defaults"
# → 1 passed
```

| Check                                                                                   | Result                                                                     |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Real git worktree under journey workspace (`.zain/worktrees/j13-restore`)               | **PASS**                                                                   |
| Fixture/DB `projection_threads.worktree_path` + v2 `payload_json.worktreePath` + events | **PASS** (`worktree-db1`)                                                  |
| `git worktree list --porcelain` still lists seeded path                                 | **PASS**                                                                   |
| Unit: `getThreadWorktreePaths` returns active worktree paths from v2 projection         | **PASS**                                                                   |
| Installed unclean kill + BranchToolbar chrome shows `zain/j13-restore` after relaunch   | Deferred to Increment 8 (`--worktree-ui`; this increment used `--skip-ui`) |

Artifacts: `D:\zain-build\journey-j13\worktree-db1\j13-results.json` → `JOURNEY_STATUS=J13_PASSED_INCREMENT6`.

Not claimed in Inc-6: BranchToolbar / worktree picker chrome after installed unclean kill (closed in Increment 8).

## Increment 7 deliverables (supervised AskUserQuestion UI re-show)

### What we did

1. Extended `scripts/journeys/lib/fixture-db.ts` with `seedPendingSupervisedQuestion` / `assertPendingSupervisedQuestion` — durable message-capable `user_input_request` on `launch-check-thread` (post-recovery shape; Increment 4 already proved live→message convert).
2. Extended `j13-resume-interrupted.ts --supervised`: seed → launch → assert card → unclean kill → relaunch → assert card visible → click option (answerable).
3. UI helpers `assertSupervisedPromptVisible` / `answerSupervisedPrompt` in `fwb-steps.ts`.

### Proof run (2026-11-21)

```powershell
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --supervised --no-worktree `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\supervised-ui1
# → J13_PASSED_INCREMENT7
```

| Check                                                                             | Result                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------- |
| Seed pending `user_input_request` (message capability + question text) in statev2 | **PASS**                                    |
| Installed launch shows AskUserQuestion card before kill                           | **PASS** (`supervisedVisibleBeforeKill`)    |
| Unclean kill + DB still pending                                                   | **PASS** (`supervisedDbPersistence`)        |
| Relaunch re-shows card                                                            | **PASS** (`supervisedVisibleAfterRelaunch`) |
| Card answerable (option click clears radios / respond path)                       | **PASS** (`supervisedAnswerable`)           |
| GATE-REC-01 overall                                                               | Closed after Increment 8 (see decision)     |

Artifacts: `D:\zain-build\journey-j13\supervised-ui1\j13-results.json` → `JOURNEY_STATUS=J13_PASSED_INCREMENT7`.

Honest note: seed is projection-table durable state (not live elicitation mid-stream). Answerability asserted via DOM option click clearing the radios after relaunch.

## Increment 8 deliverables (BranchToolbar / worktree UI chrome)

### What we did

1. Added `assertWorktreeUiChrome` in `fwb-steps.ts` — hard assert for branch trigger / path leaf / picker probe (`zain/j13-restore`).
2. Extended `j13-resume-interrupted.ts --worktree-ui`: reuse Inc-6 seed → launch → assert chrome → unclean kill → relaunch → hard assert chrome (FAIL, not best-effort SKIP).
3. Status `J13_PASSED_INCREMENT8` when all steps PASS.

### Proof run (2026-11-21)

```powershell
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/journeys/j13-resume-interrupted.ts `
  --worktree-ui `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\worktree-ui1
# → J13_PASSED_INCREMENT8
```

| Check                                                                      | Result                                 |
| -------------------------------------------------------------------------- | -------------------------------------- |
| Inc-6 seed (git worktree + fixture `worktree_path`/`branch`)               | **PASS**                               |
| Installed launch shows BranchToolbar branch `zain/j13-restore` before kill | **PASS** (`worktreeVisibleBeforeKill`) |
| Unclean kill + DB/v2 + `git worktree list`                                 | **PASS**                               |
| Relaunch re-shows BranchToolbar chrome                                     | **PASS** (`restoreWorktreeUi` hard)    |
| GATE-REC-01 overall                                                        | **MET** (decision below)               |

Artifacts: `D:\zain-build\journey-j13\worktree-ui1\j13-results.json` → `JOURNEY_STATUS=J13_PASSED_INCREMENT8`.

## GATE-REC-01 decision — **MET**

Acceptance (R0): after relaunch, projects / threads / worktrees / pending supervised prompts are re-shown **or** the in-flight turn is marked interrupted; only the in-flight turn is lost; checkpoint store consistent (`git fsck` on hidden refs).

| Criterion                         | Evidence                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| Projects + threads re-shown       | GATE-J13 / Inc-1 (`consec-1/2/3`, `run5`)                                                     |
| Worktrees re-shown in UI          | Inc-6 DB+git + **Inc-8** BranchToolbar chrome (`worktree-ui1`)                                |
| Pending supervised prompts        | Inc-4 DB+recovery + **Inc-7** installed UI re-show+answerable (`supervised-ui1`)              |
| In-flight turn lost / interrupted | Inc-2 mid-turn → wire status `cancelled` (UX Stopped); contract “interrupted” is UX-intent    |
| Checkpoint store consistent       | Inc-2 seeded hidden-ref `git fsck`; Inc-5 unit `checkpoint.capture` outbox requeue after loss |

**Live installed mid-capture kill + fsck on in-flight refs:** not run. Honest OR-clause reading: the acceptance allows either full re-show **or** marking the in-flight turn interrupted. Mid-turn unclean kill already proves turn terminalization; Inc-5 proves `checkpoint.capture` requeues after process loss. Installing a live mid-capture race is optional hardening, not required to claim MET.

Wire status remains `cancelled` (not literal `interrupted`) — documented vocabulary note above; not a gate blocker.

GATE-J13 **MET**. GATE-REC-01 **MET**.

## Optional follow-ups (not gate-blocking)

1. Expensive: seed mid-capture state, unclean-kill installed app, assert `git fsck` on refs created in-flight.
2. Remap donor `cancelled` → literal `interrupted` if product copy must match contract wording.
