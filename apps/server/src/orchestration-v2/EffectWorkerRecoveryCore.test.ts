import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  NodeId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import {
  OrchestrationEventStore,
  layer as orchestrationEventStoreLayer,
} from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";

function resolveTestCoreBinary(): string | undefined {
  const candidates = [
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
  ];
  return candidates.find((candidate) => NodeFS.existsSync(candidate));
}

function makeCoreLayer(tmpRoot: string, corePath: string) {
  const hostEnv: Record<string, string | undefined> = {
    ...process.env,
    ZAIN_CORE_PATH: corePath,
    ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
  };
  return CoreBridgeService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, hostEnv),
        Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
        Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
      ),
    ),
  );
}

function buildS4Stack(input: {
  readonly bridgeLayer: Layer.Layer<CoreBridgeService>;
  readonly executor: EffectWorker.OrchestrationEffectExecutorV2Shape;
  readonly bypass?: EffectOutbox.S4bBypassFlags | undefined;
  readonly workerId?: string | undefined;
}) {
  const database = SqlitePersistence.layerMemory;
  const rawEvents = orchestrationEventStoreLayer.pipe(Layer.provide(database));
  const eventStore = EventStore.layer.pipe(
    Layer.provideMerge(rawEvents),
    Layer.provideMerge(database),
  );
  const projectionStore = ProjectionStore.layer.pipe(Layer.provideMerge(database));
  const outbox = EffectOutbox.makeLayer(input.bypass).pipe(
    Layer.provideMerge(database),
    Layer.provideMerge(input.bridgeLayer),
  );
  const sink = EventSink.layer.pipe(
    Layer.provideMerge(database),
    Layer.provideMerge(eventStore),
    Layer.provideMerge(projectionStore),
    Layer.provideMerge(outbox),
  );
  const worker = EffectWorker.layerWithOptions({
    workerId: input.workerId ?? "s4-test-worker",
  }).pipe(
    Layer.provide(outbox),
    Layer.provide(Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, input.executor)),
    Layer.provideMerge(input.bridgeLayer),
    Layer.provideMerge(rawEvents),
  );
  return Layer.mergeAll(
    database,
    rawEvents,
    eventStore,
    projectionStore,
    outbox,
    sink,
    worker,
    input.bridgeLayer,
  );
}

function makeMulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRecoveryProjection(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly now: DateTime.Utc;
}): OrchestrationV2ThreadProjection {
  const instanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.threadId}`);
  const sessionId = ProviderSessionId.make(`session:${input.threadId}`);
  const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
  return {
    thread: {
      id: input.threadId,
      projectId: input.projectId,
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: input.runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: input.now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: input.threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: `native:${input.threadId}`, strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make(`turn:${input.runId}`),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [
      {
        id: NodeId.make(`node:${input.runId}`),
        threadId: input.threadId,
        runId: input.runId,
        status: "running",
      },
    ],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

it.live(
  "C-10 / S4: mediates EffectWorker propose/dispatch/execute/succeed/APPLIED/zain.run-receipts and enforces I4 lease ownership",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-10 S4 test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s4-happy-"));
      try {
        // Part A: Happy path with real Core + SQLite + zain.run-receipts.
        let executedCount = 0;
        const layerHappy = buildS4Stack({
          bridgeLayer: makeCoreLayer(tmpRoot, corePath),
          workerId: "worker-s4-happy",
          executor: {
            execute: () =>
              Effect.sync(() => {
                executedCount += 1;
              }),
          },
        });
        yield* Effect.gen(function* () {
          const bridge = yield* CoreBridgeService;
          const sink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const rawEvents = yield* OrchestrationEventStore;
          const commandId = CommandId.make("command:s4-happy");
          const threadId = ThreadId.make("thread:s4-happy");

          yield* bridge.ensureStartupReady;
          yield* sink.writeWithEffects({
            commandId,
            events: [],
            effects: [
              {
                id: "effect:s4-happy",
                commandId,
                threadId,
                request: {
                  type: "checkpoint.capture",
                  runId: RunId.make("run:s4-happy"),
                  scopeId: CheckpointScopeId.make("scope:s4-happy"),
                },
              },
            ],
          });

          expect(yield* worker.runOnce).toBe(true);
          expect(yield* worker.runOnce).toBe(false);
          expect(executedCount).toBe(1);

          const stored = yield* outbox.get("effect:s4-happy");
          expect(Option.isSome(stored)).toBe(true);
          if (Option.isSome(stored)) {
            expect(stored.value.status).toBe("succeeded");
          }

          expect((yield* bridge.openDispatches(undefined)).length).toBe(0);
          expect((yield* bridge.verifyLedger).valid).toBe(true);

          const links = yield* rawEvents.listRunReceiptLinks({ streamId: threadId });
          expect(links.length).toBe(1);
          expect(links[0]?.effectId).toBe("effect:s4-happy");
          expect(links[0]?.outcome).toBe("APPLIED");
          expect(links[0]?.status).toBe("LINKED");
        }).pipe(Effect.provide(layerHappy));

        // Part B: I4 stale lease prevents APPLIED report when another worker steals the lease mid-execution.
        const tmpStale = NodePath.join(tmpRoot, "stale");
        const database = SqlitePersistence.layerMemory;
        const bridgeLayerB = makeCoreLayer(tmpStale, corePath);
        const rawEventsB = orchestrationEventStoreLayer.pipe(Layer.provide(database));
        const eventStoreB = EventStore.layer.pipe(
          Layer.provideMerge(rawEventsB),
          Layer.provideMerge(database),
        );
        const projectionStoreB = ProjectionStore.layer.pipe(Layer.provideMerge(database));
        const outboxB = EffectOutbox.layer.pipe(
          Layer.provideMerge(database),
          Layer.provideMerge(bridgeLayerB),
        );
        const sinkB = EventSink.layer.pipe(
          Layer.provideMerge(database),
          Layer.provideMerge(eventStoreB),
          Layer.provideMerge(projectionStoreB),
          Layer.provideMerge(outboxB),
        );
        yield* Effect.gen(function* () {
          const bridge = yield* CoreBridgeService;
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          const rawEvents = yield* OrchestrationEventStore;
          const now = yield* DateTime.now;
          const commandId = CommandId.make("command:s4-stale");
          const threadId = ThreadId.make("thread:s4-stale");

          yield* bridge.ensureStartupReady;
          yield* sink.writeWithEffects({
            commandId,
            events: [],
            effects: [
              {
                id: "effect:s4-stale",
                commandId,
                threadId,
                request: {
                  type: "checkpoint.capture",
                  runId: RunId.make("run:s4-stale"),
                  scopeId: CheckpointScopeId.make("scope:s4-stale"),
                },
              },
            ],
          });

          const stealingExecutor: EffectWorker.OrchestrationEffectExecutorV2Shape = {
            execute: (eff) =>
              sql`
                UPDATE orchestration_v2_effect_outbox
                SET lease_owner = 'stealer-worker'
                WHERE effect_id = ${eff.id}
              `.pipe(Effect.asVoid, Effect.orDie),
          };
          const workerLayer = EffectWorker.layerWithOptions({ workerId: "worker-victim" }).pipe(
            Layer.provide(outboxB),
            Layer.provide(
              Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, stealingExecutor),
            ),
            Layer.provideMerge(bridgeLayerB),
            Layer.provideMerge(rawEventsB),
          );
          const runExit = yield* Effect.exit(
            Effect.gen(function* () {
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              return yield* worker.runOnce;
            }).pipe(Effect.provide(workerLayer)),
          );
          expect(Exit.isFailure(runExit)).toBe(true);
          expect((yield* bridge.openDispatches(undefined)).length).toBe(0);
          expect((yield* rawEvents.listRunReceiptLinks({ streamId: threadId })).length).toBe(0);
          const exported = yield* bridge.exportLedgerJsonl(undefined);
          expect(exported.jsonl).not.toContain('"outcome":"APPLIED"');
          expect(exported.jsonl).toContain('"outcome":"UNKNOWN"');
          void now;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              database,
              rawEventsB,
              eventStoreB,
              projectionStoreB,
              outboxB,
              sinkB,
              bridgeLayerB,
            ),
          ),
        );
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);

it.live(
  "C-10 / W9 & mutation control: Core process_loss barrier precedes continuation enqueue and transitions unsettled effects to unknown_outcome",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-10 W9 test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s4b-w9-"));
      try {
        const runScenario = (bypass?: EffectOutbox.S4bBypassFlags) =>
          Effect.gen(function* () {
            const subDir = NodePath.join(
              tmpRoot,
              bypass?.skipCoreReconcileBeforeRecovery ? "mutant" : "enforced",
            );
            const bridgeLayer = makeCoreLayer(subDir, corePath);
            const database = SqlitePersistence.layerMemory;
            const rawEvents = orchestrationEventStoreLayer.pipe(Layer.provide(database));
            const outboxLayer = EffectOutbox.makeLayer(bypass).pipe(
              Layer.provideMerge(database),
              Layer.provideMerge(bridgeLayer),
            );
            const threadId = ThreadId.make("thread:w9");
            const projectId = ProjectId.make("project:w9");
            const runId = RunId.make("run:w9");
            const commandId = CommandId.make("command:w9");
            const effectId = "effect:turn:w9";
            let enqueuedContinueCount = 0;

            return yield* Effect.gen(function* () {
              const bridge = yield* CoreBridgeService;
              const outbox = yield* EffectOutbox.EffectOutboxV2;
              const sql = yield* SqlClient.SqlClient;
              const now = yield* DateTime.now;

              yield* bridge.ensureStartupReady;
              const prop = yield* bridge.proposeEffect({
                projectId: "zain-orchestration-outbox",
                logicalOperationId: `s4-effect:${EffectOutbox.encodeCoreOutboxToken(effectId)}:attempt-1`,
                effectClass: "api.keyed",
                exactTarget: `thread:${EffectOutbox.encodeCoreOutboxToken(threadId)}:${EffectOutbox.encodeCoreOutboxToken(effectId)}`,
                inputDigest: "9".repeat(64),
                principalId: "prior-crashed-worker",
                missionId: threadId,
                explicitDecision: "ALLOW",
              });
              yield* bridge.dispatchEffect({
                projectId: "zain-orchestration-outbox",
                grantId: prop.grantId,
                executionIdentity: "prior-crashed-worker:1",
              });

              yield* outbox.enqueue([
                {
                  id: effectId,
                  commandId,
                  threadId,
                  request: { type: "provider-turn.start", runId },
                },
              ]);
              yield* sql`
                UPDATE orchestration_v2_effect_outbox
                SET status = 'running', lease_owner = 'prior-crashed-worker'
                WHERE effect_id = ${effectId}
              `;

              const projection = makeRecoveryProjection({ threadId, projectId, runId, now });
              const recoveryLayer = ProviderRuntimeRecoveryService.makeLayer(bypass).pipe(
                Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
                Layer.provide(
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getRecoveryThreadIds: () => Effect.succeed([threadId]),
                    getRuntimeRecoveryProjection: () => Effect.succeed(projection),
                  }),
                ),
                Layer.provide(
                  Layer.mock(EventSink.EventSinkV2)({
                    commitCommand: (input) => {
                      enqueuedContinueCount += input.effects.filter(
                        (e) => e.request.type === "provider-runtime.continue",
                      ).length;
                      return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
                    },
                  }),
                ),
                Layer.provide(IdAllocator.layer),
                Layer.provideMerge(outboxLayer),
                Layer.provideMerge(bridgeLayer),
                Layer.provideMerge(rawEvents),
              );

              yield* Effect.gen(function* () {
                const recovery =
                  yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
                yield* recovery.recover;
              }).pipe(Effect.provide(recoveryLayer));

              const postRow = yield* outbox.get(effectId);
              const postOpen = yield* bridge.openDispatches(undefined);
              return {
                enqueuedContinueCount,
                postStatus: Option.isSome(postRow) ? postRow.value.status : null,
                openDispatchesRemaining: postOpen.length,
              };
            }).pipe(Effect.provide(Layer.mergeAll(database, rawEvents, outboxLayer, bridgeLayer)));
          });

        const enforced = yield* runScenario(undefined);
        expect(enforced.openDispatchesRemaining).toBe(0);
        expect(enforced.postStatus).toBe("unknown_outcome");
        expect(enforced.enqueuedContinueCount).toBe(0);

        // W9 mutation control: skipping Core process_loss barrier leaks premature continuation & fails open-dispatch drain.
        const mutant = yield* runScenario({ skipCoreReconcileBeforeRecovery: true });
        expect(mutant.openDispatchesRemaining).toBeGreaterThan(0);
        expect(mutant.enqueuedContinueCount).toBe(1);
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);

it.live(
  "C-10 / B6: 100-run R1.1-R1.7 randomized crash-point sweep preserves I1-I6 within <2000ms recovery latency",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-10 B6 100-run sweep.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-b6-sweep-"));
      try {
        const rand = makeMulberry32(0x2b2a2026);
        const crashClasses = ["R1.1", "R1.2", "R1.3", "R1.4", "R1.5", "R1.6", "R1.7"] as const;
        let maxRecoveryMs = 0;

        // Share a single Core process per 25 iterations (with process-loss restarts every 25 runs) for realistic speed + multi-epoch coverage.
        for (let batch = 0; batch < 4; batch += 1) {
          const batchDir = NodePath.join(tmpRoot, `batch-${batch}`);
          const bridgeLayer = makeCoreLayer(batchDir, corePath);
          const database = SqlitePersistence.layerMemory;
          const rawEvents = orchestrationEventStoreLayer.pipe(Layer.provide(database));
          const eventStore = EventStore.layer.pipe(
            Layer.provideMerge(rawEvents),
            Layer.provideMerge(database),
          );
          const projectionStore = ProjectionStore.layer.pipe(Layer.provideMerge(database));
          const outboxLayer = EffectOutbox.layer.pipe(
            Layer.provideMerge(database),
            Layer.provideMerge(bridgeLayer),
          );
          const sinkLayer = EventSink.layer.pipe(
            Layer.provideMerge(database),
            Layer.provideMerge(eventStore),
            Layer.provideMerge(projectionStore),
            Layer.provideMerge(outboxLayer),
          );
          const recoveryLayer = ProviderRuntimeRecoveryService.layer.pipe(
            Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
            Layer.provide(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getRecoveryThreadIds: () => Effect.succeed([]),
                getRuntimeRecoveryProjection: () => Effect.die("unused"),
              }),
            ),
            Layer.provideMerge(sinkLayer),
            Layer.provide(IdAllocator.layer),
            Layer.provideMerge(outboxLayer),
            Layer.provideMerge(bridgeLayer),
            Layer.provideMerge(rawEvents),
          );

          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const raw = yield* OrchestrationEventStore;
            const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
            const sql = yield* SqlClient.SqlClient;
            yield* bridge.ensureStartupReady;

            for (let step = 0; step < 25; step += 1) {
              const iter = batch * 25 + step;
              const crashKind =
                crashClasses[(iter + Math.floor(rand() * crashClasses.length)) % 7]!;
              const effectId = `effect:b6:${iter}`;
              const commandId = CommandId.make(`cmd:b6:${iter}`);
              const threadId = ThreadId.make(`thread:b6:${iter}`);
              const isSafe = crashKind === "R1.1" || crashKind === "R1.2" ? rand() > 0.5 : false;
              let execCount = 0;

              yield* outbox.enqueue([
                {
                  id: effectId,
                  commandId,
                  threadId,
                  request: isSafe
                    ? { type: "thread-title.generate", kind: { type: "regenerate" } }
                    : {
                        type: "provider-thread.rollback",
                        providerThreadId: ProviderThreadId.make(`pt:${iter}`),
                        checkpointId: CheckpointId.make(`cp:${iter}`),
                        scopeId: CheckpointScopeId.make(`sc:${iter}`),
                      },
                },
              ]);
              yield* sql`
                UPDATE orchestration_v2_effect_outbox
                SET status = 'running', attempt_count = 1, lease_owner = 'crashed-worker'
                WHERE effect_id = ${effectId}
              `;

              const projectId = "zain-orchestration-outbox";
              const logicalOperationId = `s4-effect:${EffectOutbox.encodeCoreOutboxToken(effectId)}:attempt-1`;
              const exactTarget = `thread:${EffectOutbox.encodeCoreOutboxToken(threadId)}:${EffectOutbox.encodeCoreOutboxToken(effectId)}`;
              const effectClass = isSafe ? "read.outbox.thread-title.generate" : "git.ref.update";

              if (crashKind !== "R1.1") {
                const prop = yield* bridge.proposeEffect({
                  projectId,
                  logicalOperationId,
                  effectClass,
                  exactTarget,
                  inputDigest: String(iter).padStart(64, "0"),
                  principalId: "crashed-worker",
                  missionId: threadId,
                  explicitDecision: "ALLOW",
                });
                if (crashKind !== "R1.2") {
                  const disp = yield* bridge.dispatchEffect({
                    projectId,
                    grantId: prop.grantId,
                    executionIdentity: `crashed-worker:${iter}`,
                  });
                  if (
                    crashKind === "R1.4" ||
                    crashKind === "R1.5" ||
                    crashKind === "R1.6" ||
                    crashKind === "R1.7"
                  ) {
                    execCount += 1;
                  }
                  if (crashKind === "R1.6" || crashKind === "R1.7") {
                    yield* sql`
                      UPDATE orchestration_v2_effect_outbox
                      SET status = 'succeeded', lease_owner = NULL
                      WHERE effect_id = ${effectId}
                    `;
                  }
                  if (crashKind === "R1.7") {
                    yield* bridge.reportEffect({
                      projectId,
                      dispatchId: disp.dispatchId,
                      outcome: "APPLIED",
                      postconditionDigest: String(iter).padStart(64, "0"),
                    });
                  }
                }
              }

              // Simulate process loss + measure recovery latency.
              const t0 = yield* Clock.currentTimeMillis;
              if (step % 8 === 7) {
                yield* bridge.restartAndReconcile;
              }
              yield* recovery.recover;
              const t1 = yield* Clock.currentTimeMillis;
              maxRecoveryMs = Math.max(maxRecoveryMs, t1 - t0);

              // Re-run safe work once if requeued to confirm replay completes cleanly.
              const workerLayer = EffectWorker.layerWithOptions({ workerId: `rec-${iter}` }).pipe(
                Layer.provide(outboxLayer),
                Layer.provide(
                  Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                    execute: (eff) =>
                      Effect.sync(() => {
                        if (eff.id === effectId) execCount += 1;
                      }),
                  }),
                ),
                Layer.provideMerge(bridgeLayer),
                Layer.provideMerge(rawEvents),
              );
              yield* Effect.gen(function* () {
                const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
                while (yield* worker.runOnce) {
                  // Drain requeued safe work only.
                }
              }).pipe(Effect.provide(workerLayer));

              // Assert invariants I1-I6:
              expect((yield* bridge.openDispatches(undefined)).length).toBe(0);
              if (!isSafe) {
                expect(execCount).toBeLessThanOrEqual(1);
              }
              const row = yield* outbox.get(effectId);
              expect(Option.isSome(row)).toBe(true);
              if (Option.isSome(row) && !isSafe) {
                if (crashKind === "R1.3" || crashKind === "R1.4" || crashKind === "R1.5") {
                  expect(row.value.status).toBe("unknown_outcome");
                } else if (crashKind === "R1.1" || crashKind === "R1.2") {
                  // Pre-dispatch REPLAY_SAFE rows have no Core open dispatch, so recovery requeues once safely.
                  expect(row.value.status).toBe("succeeded");
                  expect(execCount).toBe(1);
                }
              }
              if (crashKind === "R1.7") {
                const orphans = yield* raw.listRunReceiptLinks({ status: "ORPHANED_RECEIPT" });
                expect(
                  orphans.some((entry) => entry.logicalOperationId === logicalOperationId),
                ).toBe(true);
              }
            }

            expect((yield* bridge.verifyLedger).valid).toBe(true);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                database,
                rawEvents,
                eventStore,
                projectionStore,
                outboxLayer,
                sinkLayer,
                recoveryLayer,
                bridgeLayer,
              ),
            ),
          );
        }

        expect(maxRecoveryMs).toBeLessThan(2000);
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);

it.live(
  "P0 #1: optional missing zain-core allows dev boot/worker execution when unrequired, while mid-run Core loss fails closed",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for P0 #1 mid-run Core loss test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s4-p0-"));
      try {
        // Part A: Missing binary with ZAIN_REQUIRE_CORE_MEDIATION unset must boot, recover, and run outbox cleanly.
        const devEnv: Record<string, string | undefined> = { ...process.env };
        delete devEnv.ZAIN_REQUIRE_CORE_MEDIATION;
        devEnv.ZAIN_CORE_PATH = NodePath.join(tmpRoot, "missing-zain-core.exe");
        devEnv.ZAIN_CORE_DATA_ROOT = NodePath.join(tmpRoot, "dev-core-data");

        const missingBridgeLayer = CoreBridgeService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, devEnv),
              Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
              Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
            ),
          ),
        );
        let devExecuted = 0;
        const devDb = SqlitePersistence.layerMemory;
        const devRawEvents = orchestrationEventStoreLayer.pipe(Layer.provide(devDb));
        const devEventStore = EventStore.layer.pipe(
          Layer.provideMerge(devRawEvents),
          Layer.provideMerge(devDb),
        );
        const devProjectionStore = ProjectionStore.layer.pipe(Layer.provideMerge(devDb));
        const devOutbox = EffectOutbox.layer.pipe(
          Layer.provideMerge(devDb),
          Layer.provideMerge(missingBridgeLayer),
        );
        const devSink = EventSink.layer.pipe(
          Layer.provideMerge(devDb),
          Layer.provideMerge(devEventStore),
          Layer.provideMerge(devProjectionStore),
          Layer.provideMerge(devOutbox),
        );
        const devRecovery = ProviderRuntimeRecoveryService.layer.pipe(
          Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([]),
              getRuntimeRecoveryProjection: () => Effect.die("unused"),
            }),
          ),
          Layer.provideMerge(devSink),
          Layer.provide(IdAllocator.layer),
          Layer.provideMerge(devOutbox),
          Layer.provideMerge(missingBridgeLayer),
          Layer.provideMerge(devRawEvents),
        );
        const devWorker = EffectWorker.layerWithOptions({ workerId: "dev-no-core-worker" }).pipe(
          Layer.provide(devOutbox),
          Layer.provide(
            Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
              execute: () =>
                Effect.sync(() => {
                  devExecuted += 1;
                }),
            }),
          ),
          Layer.provideMerge(missingBridgeLayer),
          Layer.provideMerge(devRawEvents),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* CoreBridgeService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:dev-no-core");

          expect(yield* bridge.isAvailable).toBe(false);
          expect(yield* bridge.isMediationEnforced).toBe(false);

          yield* outbox.enqueue([
            {
              id: "effect:dev-process-bound",
              commandId: CommandId.make("cmd:dev-1"),
              threadId,
              request: { type: "provider-turn.start", runId: RunId.make("run:dev-1") },
            },
            {
              id: "effect:dev-capture",
              commandId: CommandId.make("cmd:dev-2"),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: RunId.make("run:dev-2"),
                scopeId: CheckpointScopeId.make("scope:dev-2"),
              },
            },
          ]);

          yield* recovery.recover;
          const processBound = yield* outbox.get("effect:dev-process-bound");
          expect(Option.isSome(processBound) && processBound.value.status).toBe("cancelled");

          expect(yield* worker.runOnce).toBe(true);
          expect(devExecuted).toBe(1);
          const captured = yield* outbox.get("effect:dev-capture");
          expect(Option.isSome(captured) && captured.value.status).toBe("succeeded");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              devDb,
              devRawEvents,
              devEventStore,
              devProjectionStore,
              devOutbox,
              devSink,
              devRecovery,
              devWorker,
              missingBridgeLayer,
            ),
          ),
        );

        // Part B: Once Core started successfully, mid-run crash MUST keep isMediationEnforced=true and fail closed.
        let crashExecuted = 0;
        const crashBridge = makeCoreLayer(NodePath.join(tmpRoot, "crash"), corePath);
        const crashDb = SqlitePersistence.layerMemory;
        const crashRawEvents = orchestrationEventStoreLayer.pipe(Layer.provide(crashDb));
        const crashEventStore = EventStore.layer.pipe(
          Layer.provideMerge(crashRawEvents),
          Layer.provideMerge(crashDb),
        );
        const crashProjectionStore = ProjectionStore.layer.pipe(Layer.provideMerge(crashDb));
        const crashOutbox = EffectOutbox.layer.pipe(
          Layer.provideMerge(crashDb),
          Layer.provideMerge(crashBridge),
        );
        const crashSink = EventSink.layer.pipe(
          Layer.provideMerge(crashDb),
          Layer.provideMerge(crashEventStore),
          Layer.provideMerge(crashProjectionStore),
          Layer.provideMerge(crashOutbox),
        );
        const crashRecovery = ProviderRuntimeRecoveryService.layer.pipe(
          Layer.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: () => Effect.succeed([]),
              getRuntimeRecoveryProjection: () => Effect.die("unused"),
            }),
          ),
          Layer.provideMerge(crashSink),
          Layer.provide(IdAllocator.layer),
          Layer.provideMerge(crashOutbox),
          Layer.provideMerge(crashBridge),
          Layer.provideMerge(crashRawEvents),
        );
        const crashWorker = EffectWorker.layerWithOptions({ workerId: "mid-crash-worker" }).pipe(
          Layer.provide(crashOutbox),
          Layer.provide(
            Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
              execute: () =>
                Effect.sync(() => {
                  crashExecuted += 1;
                }),
            }),
          ),
          Layer.provideMerge(crashBridge),
          Layer.provideMerge(crashRawEvents),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* CoreBridgeService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* bridge.ensureStartupReady;
          expect(yield* bridge.isAvailable).toBe(true);
          expect(yield* bridge.isMediationEnforced).toBe(true);

          yield* bridge.killChildForTesting;
          const recoveryExit = yield* Effect.exit(recovery.recover);
          expect(Exit.isFailure(recoveryExit)).toBe(true);
          expect(yield* bridge.isAvailable).toBe(false);
          expect(yield* bridge.isMediationEnforced).toBe(true);

          yield* outbox.enqueue([
            {
              id: "effect:after-core-crash",
              commandId: CommandId.make("cmd:after-crash"),
              threadId: ThreadId.make("thread:after-crash"),
              request: {
                type: "checkpoint.capture",
                runId: RunId.make("run:after-crash"),
                scopeId: CheckpointScopeId.make("scope:after-crash"),
              },
            },
          ]);
          yield* worker.runOnce;
          expect(crashExecuted).toBe(0);
          const postCrashRow = yield* outbox.get("effect:after-core-crash");
          expect(Option.isSome(postCrashRow) && postCrashRow.value.status).not.toBe("succeeded");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              crashDb,
              crashRawEvents,
              crashEventStore,
              crashProjectionStore,
              crashOutbox,
              crashSink,
              crashRecovery,
              crashWorker,
              crashBridge,
            ),
          ),
        );
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);
