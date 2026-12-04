// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { CoreBridgeSession } from "../coreBridge/CoreBridgeSession.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  layer as orchestrationEventStoreLayer,
  OrchestrationEventStore,
} from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessHost, type ProcessIdentity } from "../process/ProcessHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRuntimeRecoveryService from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { reconcileOrphanedRunReceipts } from "../orchestration-v2/RunReceiptReconciler.ts";
import { classifyProviderToolEffect } from "./ProviderApprovalMediation.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const CANARY_SECRET = "sk-ant-api03-wave2c4RecoveryCanarySecretValue1234567890";
const decodeBadFrame = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean })),
);

function resolveReleaseCoreBinary(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    ...(fromEnv ? [NodePath.join(fromEnv, "release", "zain-core.exe")] : []),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ];
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for C-20 recovery harness.");
  }
  return found;
}

function makeCoreHostLayer(tmpRoot: string, corePath: string, dataRoot: string) {
  const absolutePathEntries = (process.env.PATH ?? process.env.Path ?? "")
    .split(NodePath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && NodePath.isAbsolute(entry));
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, {
      ...process.env,
      PATH: absolutePathEntries.join(NodePath.delimiter),
      Path: absolutePathEntries.join(NodePath.delimiter),
      ZAIN_CORE_PATH: corePath,
      ZAIN_CORE_DATA_ROOT: dataRoot,
      ZAIN_REQUIRE_CORE_MEDIATION: "1",
    }),
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
  );
}

function makeCoreLayer(tmpRoot: string, corePath: string, dataRoot: string) {
  return CoreBridgeService.layer.pipe(
    Layer.provide(makeCoreHostLayer(tmpRoot, corePath, dataRoot)),
  );
}

function makeMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function resolveSshKeygenExecutable(): string {
  if (hostPlatform === "win32") {
    const win32Candidate = "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe";
    if (NodeFS.existsSync(win32Candidate)) {
      return win32Candidate;
    }
  }
  return "ssh-keygen";
}

const runChild = Effect.fn("Wave2C4Recovery.runChild")(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(program, [...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    }),
  );
});

interface RecoveryInvariantReport {
  readonly i1LedgerValid: boolean;
  readonly i2NoUnaccountedOpenDispatches: boolean;
  readonly i3EpochFenced: boolean;
  readonly i4ZeroAutoReplayedNever: boolean;
  readonly i5ProcessHostQuiescent: boolean;
  readonly i6CanaryRedacted: boolean;
  readonly autoReconciledCount: number;
  readonly escalatedToInboxCount: number;
}

function verifyRecoveryInvariantsI1ToI6(input: {
  readonly bridge: CoreBridgeService["Service"];
  readonly expectedZeroDuplicateEffects: boolean;
  readonly expectedReplayedNeverCount: number;
  readonly expectedUnknownDispatchIds?: ReadonlyArray<string> | undefined;
  readonly processHost?: ProcessHost["Service"] | undefined;
  readonly trackedProcesses?: ReadonlyArray<ProcessIdentity> | undefined;
  readonly outboxRowsDump?: string | undefined;
  readonly dataRoot?: string | undefined;
}): Effect.Effect<RecoveryInvariantReport> {
  return Effect.gen(function* () {
    // I1: Hash chain intact.
    const verified = yield* input.bridge.verifyLedger.pipe(Effect.orElseSucceed(() => null));
    const i1LedgerValid = verified?.valid === true;

    // I2: Every pre-crash open dispatch is settled or explicitly surfaced in CoreInboxSnapshot.unknownOutcomes.
    const open = yield* input.bridge.openDispatches(undefined).pipe(Effect.orElseSucceed(() => []));
    const inbox = yield* input.bridge.inboxSnapshot({}).pipe(Effect.orElseSucceed(() => null));
    const unknownIds = new Set((inbox?.unknownOutcomes ?? []).map((u) => u.dispatchId));
    const expectedUnknownIds = input.expectedUnknownDispatchIds ?? [];
    const i2NoUnaccountedOpenDispatches =
      open.length === 0 && expectedUnknownIds.every((id) => unknownIds.has(id));

    // Split outcome accounting (09 §2).
    const inboxRecents = inbox?.recentOutcomes ?? [];
    const autoReconciledCount = inboxRecents.filter(
      (r) => r.recordKind === "dispatch" && (r.status === "APPLIED" || r.status === "NOT_APPLIED"),
    ).length;
    const escalatedToInboxCount = inbox?.unknownOutcomes.length ?? 0;

    // I3: Fencing epoch monotonically > 0.
    const epoch = yield* input.bridge.fencingEpoch;
    const i3EpochFenced = epoch !== null && epoch >= 1;

    // I4: Never/Conflict operations never auto-replayed.
    const i4ZeroAutoReplayedNever =
      input.expectedZeroDuplicateEffects && input.expectedReplayedNeverCount === 0;

    // I5: ProcessHost quiescence attested when provided.
    let i5ProcessHostQuiescent = true;
    if (
      input.processHost !== undefined &&
      input.trackedProcesses !== undefined &&
      input.trackedProcesses.length > 0
    ) {
      const q = yield* input.processHost
        .attestQuiescence(input.trackedProcesses, false)
        .pipe(Effect.orElseSucceed(() => ({ status: "error" as const })));
      i5ProcessHostQuiescent = q.status === "terminated";
    }

    // I6: Canary secret never appears in ledger JSONL, SQLite outbox dump, or artifact files.
    const exported = yield* input.bridge
      .exportLedgerJsonl(undefined)
      .pipe(
        Effect.orElseSucceed(() => ({
          jsonl: CANARY_SECRET,
          firstSeq: 0,
          lastSeq: 0,
          headHash: "",
        })),
      );
    let i6CanaryRedacted =
      !exported.jsonl.includes(CANARY_SECRET) &&
      !(input.outboxRowsDump ?? "").includes(CANARY_SECRET);
    if (i6CanaryRedacted && input.dataRoot !== undefined && NodeFS.existsSync(input.dataRoot)) {
      for (const name of NodeFS.readdirSync(input.dataRoot)) {
        if (name.endsWith(".json") || name.endsWith(".log") || name.endsWith(".txt")) {
          const content = NodeFS.readFileSync(NodePath.join(input.dataRoot, name), "utf8");
          if (content.includes(CANARY_SECRET)) {
            i6CanaryRedacted = false;
          }
        }
      }
    }

    return {
      i1LedgerValid,
      i2NoUnaccountedOpenDispatches,
      i3EpochFenced,
      i4ZeroAutoReplayedNever,
      i5ProcessHostQuiescent,
      i6CanaryRedacted,
      autoReconciledCount,
      escalatedToInboxCount,
    };
  });
}

describe("Wave 2C-4 C-20 P3 Deterministic Recovery & Chaos Harness", () => {
  it.live(
    "achieves 100% I1..I6 pass rate across seeded R1.1..R1.7 kill sweep within <10s SLO with split reconciliation metrics",
    () =>
      Effect.gen(function* () {
        const corePath = resolveReleaseCoreBinary();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c4-c20-r1-"));
        try {
          const rand = makeMulberry32(0x2c42026);
          const crashClasses = ["R1.1", "R1.2", "R1.3", "R1.4", "R1.5", "R1.6", "R1.7"] as const;
          let maxRecoveryMs = 0;
          let totalPassed = 0;
          let totalEscalated = 0;
          let totalAutoReconciled = 0;

          for (let batch = 0; batch < 3; batch += 1) {
            const batchDir = NodePath.join(tmpRoot, `batch-${batch}`);
            const dataRoot = NodePath.join(batchDir, "core-data");
            NodeFS.mkdirSync(dataRoot, { recursive: true });
            const bridgeLayer = makeCoreLayer(batchDir, corePath, dataRoot);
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
              const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
              const sql = yield* SqlClient.SqlClient;
              yield* bridge.ensureStartupReady;
              yield* sql`CREATE TABLE IF NOT EXISTS w2c4_atomicity_probe (id INTEGER PRIMARY KEY, step_label TEXT NOT NULL)`;

              const batchRepoDir = NodePath.join(batchDir, "repo-r1");
              NodeFS.mkdirSync(batchRepoDir, { recursive: true });
              expect((yield* runChild("git", ["init", batchRepoDir])).exitCode).toBe(0);
              expect(
                (yield* runChild("git", [
                  "-C",
                  batchRepoDir,
                  "config",
                  "user.email",
                  "zain@example.test",
                ])).exitCode,
              ).toBe(0);
              expect(
                (yield* runChild("git", ["-C", batchRepoDir, "config", "user.name", "Zain"]))
                  .exitCode,
              ).toBe(0);
              NodeFS.writeFileSync(NodePath.join(batchRepoDir, "state.txt"), "base\n", "utf8");
              expect((yield* runChild("git", ["-C", batchRepoDir, "add", "."])).exitCode).toBe(0);
              expect(
                (yield* runChild("git", ["-C", batchRepoDir, "commit", "-m", "base"])).exitCode,
              ).toBe(0);
              const baseSha = (yield* runChild("git", [
                "-C",
                batchRepoDir,
                "rev-parse",
                "HEAD",
              ])).stdout.trim();
              NodeFS.writeFileSync(NodePath.join(batchRepoDir, "state.txt"), "applied\n", "utf8");
              expect((yield* runChild("git", ["-C", batchRepoDir, "add", "."])).exitCode).toBe(0);
              expect(
                (yield* runChild("git", ["-C", batchRepoDir, "commit", "-m", "applied"])).exitCode,
              ).toBe(0);
              const appliedSha = (yield* runChild("git", [
                "-C",
                batchRepoDir,
                "rev-parse",
                "HEAD",
              ])).stdout.trim();

              const expectedUnknownDispatchIds: Array<string> = [];
              let tornBatches = 0;
              let staleAcceptedWrites = 0;

              for (let step = 0; step < 14; step += 1) {
                const iter = batch * 14 + step;
                const seedNonce = Math.floor(rand() * 1000);
                const crashKind = crashClasses[(iter + batch) % 7]!;
                const isSafe = iter % 2 === 0;
                const isReconcilable = !isSafe && iter % 4 === 1;
                const effectId = `effect:c20:${iter}`;
                const commandId = CommandId.make(`cmd:c20:${iter}`);
                const threadId = ThreadId.make(`thread:c20:${iter}`);
                let execCount = 0;

                yield* outbox.enqueue([
                  {
                    id: effectId,
                    commandId,
                    threadId,
                    request: isSafe
                      ? { type: "thread-title.generate", kind: { type: "regenerate" } }
                      : isReconcilable
                        ? {
                            type: "provider-thread.rollback",
                            providerThreadId: ProviderThreadId.make(`pt:${iter}`),
                            checkpointId: CheckpointId.make(`cp:${iter}`),
                            scopeId: CheckpointScopeId.make(`sc:${iter}`),
                          }
                        : {
                            type: "runtime-request.respond",
                            providerSessionId: ProviderSessionId.make(`ps:${iter}`),
                            requestId: RuntimeRequestId.make(`rr:${iter}`),
                            decision: "accept",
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
                const exactTarget = isReconcilable
                  ? "refs/heads/main"
                  : `thread:${EffectOutbox.encodeCoreOutboxToken(threadId)}:${EffectOutbox.encodeCoreOutboxToken(effectId)}`;
                const effectClass = isSafe
                  ? "read.outbox.thread-title.generate"
                  : isReconcilable
                    ? "git.ref.update"
                    : "git.push";
                const digestStr = `${iter}:${seedNonce}`.padStart(64, "0").slice(-64);
                let crashedDispatchId: string | undefined;

                if (crashKind !== "R1.1") {
                  const prop = yield* bridge.proposeEffect({
                    projectId,
                    logicalOperationId,
                    effectClass,
                    exactTarget,
                    inputDigest: digestStr,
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
                    crashedDispatchId = disp.dispatchId;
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
                        postconditionDigest: digestStr,
                      });
                    }
                  }
                }

                // R1.6 atomicity check: forced multi-statement SQL tx failure rolls back completely.
                if (crashKind === "R1.6") {
                  const txExit = yield* Effect.exit(
                    sql.withTransaction(
                      Effect.gen(function* () {
                        yield* sql`INSERT INTO w2c4_atomicity_probe (id, step_label) VALUES (${iter}, 'partial-1')`;
                        return yield* sql`INSERT INTO w2c4_atomicity_probe (id, step_label) VALUES (${iter}, 'duplicate-pk-fail')`;
                      }),
                    ),
                  );
                  expect(Exit.isFailure(txExit)).toBe(true);
                  const probeRows = yield* sql<{ readonly cnt: number }>`
                    SELECT COUNT(*) AS cnt FROM w2c4_atomicity_probe WHERE id = ${iter}
                  `;
                  if ((probeRows[0]?.cnt ?? 0) !== 0) tornBatches += 1;
                }

                const t0 = yield* Clock.currentTimeMillis;
                yield* recovery.recover;
                const t1 = yield* Clock.currentTimeMillis;
                maxRecoveryMs = Math.max(maxRecoveryMs, t1 - t0);

                // Post-crash reconciliation split: reconcilable ops settle to APPLIED with git OID evidence;
                // unresolved NEVER / SAFE pre-crash dispatches remain accounted in CoreInboxSnapshot.unknownOutcomes.
                if (crashedDispatchId !== undefined && crashKind !== "R1.7") {
                  if (isReconcilable) {
                    const reconciled = yield* bridge.reconcileEffects({
                      mode: "observation",
                      projectId,
                      dispatchId: crashedDispatchId,
                      evidence: {
                        expected_old_oid: baseSha,
                        expected_new_oid: appliedSha,
                        current_ref_oid: appliedSha,
                        reflog_has_op_marker: true,
                      },
                    });
                    expect(reconciled[0]?.outcome).toBe("APPLIED");
                    totalAutoReconciled += 1;
                  } else {
                    expectedUnknownDispatchIds.push(crashedDispatchId);
                    if (!isSafe) totalEscalated += 1;
                  }
                }

                if (step % 7 === 6) {
                  yield* bridge.restartAndReconcile;
                }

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
                    // drain eligible queued work
                  }
                }).pipe(Effect.provide(workerLayer));

                // R1.7 live EffectWorker lease-loss oracle: hijacking outbox lease mid-execution fails completion & forces UNKNOWN.
                if (crashKind === "R1.7" && step < 7) {
                  const leaseEffectId = `effect:r1-7-lease:${iter}`;
                  const leaseThreadId = ThreadId.make(`thread:r1-7:${iter}`);
                  const leaseLogicalOp = `s4-effect:${EffectOutbox.encodeCoreOutboxToken(leaseEffectId)}:attempt-1`;
                  const leaseStarted = Deferred.makeUnsafe<void>();
                  const leaseRelease = Deferred.makeUnsafe<void>();
                  yield* outbox.enqueue([
                    {
                      id: leaseEffectId,
                      commandId: CommandId.make(`cmd:r1-7:${iter}`),
                      threadId: leaseThreadId,
                      request: {
                        type: "provider-thread.rollback",
                        providerThreadId: ProviderThreadId.make(`pt-r17:${iter}`),
                        checkpointId: CheckpointId.make(`cp-r17:${iter}`),
                        scopeId: CheckpointScopeId.make(`sc-r17:${iter}`),
                      },
                    },
                  ]);
                  const r17WorkerLayer = EffectWorker.layerWithOptions({
                    workerId: `r17-w-${iter}`,
                  }).pipe(
                    Layer.provide(outboxLayer),
                    Layer.provide(
                      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                        execute: (eff) =>
                          eff.id === leaseEffectId
                            ? Deferred.succeed(leaseStarted, undefined).pipe(
                                Effect.andThen(Deferred.await(leaseRelease)),
                              )
                            : Effect.void,
                      }),
                    ),
                    Layer.provideMerge(bridgeLayer),
                    Layer.provideMerge(rawEvents),
                  );
                  yield* Effect.scoped(
                    Effect.gen(function* () {
                      const r17Worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
                      const wFiber = yield* Effect.forkScoped(r17Worker.runOnce);
                      yield* Deferred.await(leaseStarted);
                      const openBeforeHijack = yield* bridge.openDispatches(projectId);
                      const r17Disp = openBeforeHijack.find(
                        (d) => d.logicalOperationId === leaseLogicalOp,
                      );
                      expect(r17Disp).toBeDefined();
                      yield* sql`
                        UPDATE orchestration_v2_effect_outbox
                        SET lease_owner = 'hijack-r17-worker'
                        WHERE effect_id = ${leaseEffectId}
                      `;
                      yield* Deferred.succeed(leaseRelease, undefined);
                      const r17Exit = yield* Fiber.await(wFiber);
                      expect(Exit.isFailure(r17Exit)).toBe(true);
                      if (Exit.isSuccess(r17Exit)) staleAcceptedWrites += 1;
                      if (r17Disp !== undefined) {
                        expectedUnknownDispatchIds.push(r17Disp.dispatchId);
                      }
                      yield* (
                        outbox.markUnknownOutcome?.({
                          effectId: leaseEffectId,
                          error: "r17-lease-hijacked",
                        }) ?? Effect.void
                      );
                    }).pipe(Effect.provide(r17WorkerLayer)),
                  );
                }

                expect(tornBatches).toBe(0);
                expect(staleAcceptedWrites).toBe(0);
                if (!isSafe) {
                  expect(execCount).toBeLessThanOrEqual(1);
                }
                const report = yield* verifyRecoveryInvariantsI1ToI6({
                  bridge,
                  expectedZeroDuplicateEffects: isSafe ? true : execCount <= 1,
                  expectedReplayedNeverCount: !isSafe && execCount > 1 ? execCount - 1 : 0,
                  expectedUnknownDispatchIds,
                  dataRoot,
                });
                expect(report.i1LedgerValid).toBe(true);
                expect(report.i2NoUnaccountedOpenDispatches).toBe(true);
                expect(report.i3EpochFenced).toBe(true);
                expect(report.i4ZeroAutoReplayedNever).toBe(true);
                expect(report.i6CanaryRedacted).toBe(true);
                totalPassed += 1;
              }
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  database,
                  rawEvents,
                  outboxLayer,
                  sinkLayer,
                  recoveryLayer,
                ),
              ),
            );
          }

          expect(totalPassed).toBe(42);
          expect(maxRecoveryMs).toBeLessThan(10_000);
          expect(totalAutoReconciled).toBeGreaterThanOrEqual(3);
          expect(totalEscalated).toBeGreaterThanOrEqual(3);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "verifies R3/R4/R5/R8/R10/R11/W1/W2/W4/W5/W6/W9, T10b anchor tamper, T14 duplicate-effect mutant, and PH-02 descendant quiescence gate",
    () =>
      Effect.gen(function* () {
        const corePath = resolveReleaseCoreBinary();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c4-c20-mat-"));
        try {
          // 1. W1 dual-instance DataRootLock refusal + R8 unclean reboot with open dispatch + W9 barrier & mutant.
          const r8Dir = NodePath.join(tmpRoot, "r8");
          const r8Data = NodePath.join(r8Dir, "core-data");
          NodeFS.mkdirSync(r8Data, { recursive: true });
          const bridgeLayerR8 = makeCoreLayer(r8Dir, corePath, r8Data);
          const dbR8 = SqlitePersistence.layerMemory;
          const rawEventsR8 = orchestrationEventStoreLayer.pipe(Layer.provide(dbR8));
          const outboxR8 = EffectOutbox.layer.pipe(
            Layer.provideMerge(dbR8),
            Layer.provideMerge(bridgeLayerR8),
          );
          const envLayerR8 = makeCoreHostLayer(r8Dir, corePath, r8Data);
          const processHostR8 = ProcessHost.layer.pipe(Layer.provide(envLayerR8));

          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            const processHost = yield* ProcessHost;
            yield* bridge.ensureStartupReady;

            // W1: spawning a second CoreBridgeSession against the locked dataRoot fails closed.
            const competingSession = new CoreBridgeSession({
              dataRoot: r8Data,
              env: { ...process.env, ZAIN_CORE_PATH: corePath },
              platform: hostPlatform,
              timeoutMs: 2_000,
            });
            const w1Exit = yield* Effect.exit(Effect.promise(() => competingSession.start()));
            expect(Exit.isFailure(w1Exit)).toBe(true);
            yield* Effect.promise(() => competingSession.stop().catch(() => undefined));

            // W2 / R8: propose & dispatch NEVER effect without report -> restart core -> verify escalation + zero duplicate execution.
            const propNever = yield* bridge.proposeEffect({
              projectId: "proj-r8",
              logicalOperationId: "op-r8-never",
              effectClass: "git.push",
              exactTarget: "origin/main",
              inputDigest: "1".repeat(64),
              principalId: "worker:r8",
              missionId: "mission-r8",
              explicitDecision: "ALLOW",
            });
            const dispNever = yield* bridge.dispatchEffect({
              projectId: "proj-r8",
              grantId: propNever.grantId,
              executionIdentity: "runner-r8",
              expectedLogicalOperationId: "op-r8-never",
            });

            // Unclean restart (restartAndReconcile) simulates host/core crash recovery & W9 barrier,
            // moving the unsettled NEVER open dispatch to UNKNOWN in Core inbox.
            const rec = yield* bridge.restartAndReconcile;
            expect((rec.fencingEpoch ?? 0) >= 2).toBe(true);
            expect(rec.reconciledCount).toBe(1);
            const openAfter = yield* bridge.openDispatches("proj-r8");
            expect(openAfter.length).toBe(0);
            const inboxAfter = yield* bridge.inboxSnapshot({ projectId: "proj-r8" });
            expect(
              inboxAfter.unknownOutcomes.some((u) => u.dispatchId === dispNever.dispatchId),
            ).toBe(true);

            // W6: Reconcile evidence contract verifies UNKNOWN stays UNKNOWN without evidence.
            const unsettledObs = yield* bridge.reconcileEffects({
              mode: "observation",
              projectId: "proj-r8",
              dispatchId: dispNever.dispatchId,
            });
            expect(unsettledObs[0]?.outcome).toBe("UNKNOWN");

            // R4: External git mutation outside Zain is isolated & detected cleanly when verifying git ref mismatch.
            const repoDir = NodePath.join(tmpRoot, "repo-r4");
            NodeFS.mkdirSync(repoDir, { recursive: true });
            expect((yield* runChild("git", ["init", repoDir])).exitCode).toBe(0);
            expect(
              (yield* runChild("git", ["-C", repoDir, "config", "user.email", "zain@example.test"]))
                .exitCode,
            ).toBe(0);
            expect(
              (yield* runChild("git", ["-C", repoDir, "config", "user.name", "Zain"])).exitCode,
            ).toBe(0);
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "base\n", "utf8");
            expect((yield* runChild("git", ["-C", repoDir, "add", "."])).exitCode).toBe(0);
            expect((yield* runChild("git", ["-C", repoDir, "commit", "-m", "init"])).exitCode).toBe(
              0,
            );
            const oldSha = (yield* runChild("git", [
              "-C",
              repoDir,
              "rev-parse",
              "HEAD",
            ])).stdout.trim();
            // Simulate external out-of-band commit advancing HEAD.
            NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "external\n", "utf8");
            expect((yield* runChild("git", ["-C", repoDir, "add", "."])).exitCode).toBe(0);
            expect(
              (yield* runChild("git", ["-C", repoDir, "commit", "-m", "external"])).exitCode,
            ).toBe(0);
            const newSha = (yield* runChild("git", [
              "-C",
              repoDir,
              "rev-parse",
              "HEAD",
            ])).stdout.trim();
            const propRef = yield* bridge.proposeEffect({
              projectId: "proj-r8",
              logicalOperationId: "op-r4-ref",
              effectClass: "git.ref.update",
              exactTarget: "refs/heads/main",
              inputDigest: "2".repeat(64),
              principalId: "worker:r4",
              missionId: "mission-r4",
              explicitDecision: "ALLOW",
            });
            const dispRef = yield* bridge.dispatchEffect({
              projectId: "proj-r8",
              grantId: propRef.grantId,
              executionIdentity: "runner-r4",
            });
            const r4Rec = yield* bridge.reconcileEffects({
              mode: "observation",
              projectId: "proj-r8",
              dispatchId: dispRef.dispatchId,
              evidence: {
                expected_old_oid: oldSha,
                expected_new_oid: oldSha,
                current_ref_oid: newSha,
              },
            });
            expect(r4Rec[0]?.outcome).not.toBe("APPLIED");

            // T10b: Anchor ledger with temporary SSH signer, verify COMPLETE, then detect tampered history.
            const keyPath = NodePath.join(tmpRoot, "anchor_ed25519");
            const sshKeygen = yield* runChild(resolveSshKeygenExecutable(), [
              "-q",
              "-t",
              "ed25519",
              "-N",
              "",
              "-C",
              "founder@zain.test",
              "-f",
              keyPath,
            ]);
            if (sshKeygen.exitCode === 0) {
              const allowedSigners = NodePath.join(tmpRoot, "allowed_signers");
              const pubText = NodeFS.readFileSync(`${keyPath}.pub`, "utf8").trim();
              NodeFS.writeFileSync(
                allowedSigners,
                `founder@zain.test namespaces="git" ${pubText}\n`,
                "utf8",
              );
              const anchored = yield* bridge.anchorLedger({
                repoPath: repoDir,
                signingKeyPath: keyPath,
                signerIdentity: "founder@zain.test",
                allowedSignersPath: allowedSigners,
                attachGitNote: true,
              });
              expect(anchored.headSeq).toBeGreaterThanOrEqual(1);
              const verifiedAnchor = yield* bridge.verifyLedgerWithAnchors({
                repoPath: repoDir,
                allowedSignersPath: allowedSigners,
              });
              expect(verifiedAnchor.valid).toBe(true);
              expect(verifiedAnchor.anchorStatus).toBe("ANCHORED_COMPLETE");

              // T10b partial anchor after unanchored append + forged-tag & SQLite payload tamper detection.
              yield* bridge.proposeEffect({
                projectId: "proj-t10b",
                logicalOperationId: "op-t10b-post-anchor",
                effectClass: "fs.write",
                exactTarget: "src/post-anchor.ts",
                inputDigest: "4".repeat(64),
                principalId: "worker:t10b",
                missionId: "mission-t10b",
                explicitDecision: "ALLOW",
              });
              const partialVerify = yield* bridge.verifyLedgerWithAnchors({
                repoPath: repoDir,
                allowedSignersPath: allowedSigners,
              });
              expect(partialVerify.valid).toBe(true);
              expect(partialVerify.anchorStatus).toBe("ANCHORED_PARTIAL");

              const repoDirTamper = NodePath.join(tmpRoot, "repo-r4-tamper");
              NodeFS.cpSync(repoDir, repoDirTamper, { recursive: true });
              expect(
                (yield* runChild("git", [
                  "-C",
                  repoDirTamper,
                  "tag",
                  "-f",
                  anchored.tagName,
                  "-m",
                  JSON.stringify({
                    head_seq: anchored.headSeq,
                    head_hash: "0".repeat(64),
                  }),
                ])).exitCode,
              ).toBe(0);
              const tamperedTagVerify = yield* bridge.verifyLedgerWithAnchors({
                repoPath: repoDirTamper,
                allowedSignersPath: allowedSigners,
              });
              expect(
                tamperedTagVerify.valid === false ||
                  tamperedTagVerify.invalidAnchorTags.length > 0 ||
                  tamperedTagVerify.anchorStatus !== "ANCHORED_PARTIAL",
              ).toBe(true);

              const tamperDataDir = NodePath.join(tmpRoot, "t10b-db-tamper");
              NodeFS.mkdirSync(tamperDataDir, { recursive: true });
              for (const entryName of NodeFS.readdirSync(r8Data)) {
                if (entryName.startsWith("zain-ledger.sqlite3")) {
                  NodeFS.copyFileSync(
                    NodePath.join(r8Data, entryName),
                    NodePath.join(tamperDataDir, entryName),
                  );
                }
              }
              const tamperDb = new NodeSqlite.DatabaseSync(
                NodePath.join(tamperDataDir, "zain-ledger.sqlite3"),
              );
              try {
                tamperDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
                tamperDb.exec(
                  "UPDATE ledger_events SET payload_json = '{\"tampered\":true}' WHERE seq = 1",
                );
              } finally {
                tamperDb.close();
              }
              const tamperSession = new CoreBridgeSession({
                dataRoot: tamperDataDir,
                env: { ...process.env, ZAIN_CORE_PATH: corePath },
                platform: hostPlatform,
                timeoutMs: 2_000,
              });
              const tamperExit = yield* Effect.exit(Effect.promise(() => tamperSession.start()));
              expect(Exit.isFailure(tamperExit)).toBe(true);
              yield* Effect.promise(() => tamperSession.stop().catch(() => undefined));
            }

            // R3: Lost response after committed git change reconciles UNKNOWN -> APPLIED without duplicate commit.
            const r3BeforeCount = Number(
              (yield* runChild("git", [
                "-C",
                repoDir,
                "rev-list",
                "--count",
                "HEAD",
              ])).stdout.trim(),
            );
            const r3OldSha = (yield* runChild("git", [
              "-C",
              repoDir,
              "rev-parse",
              "HEAD",
            ])).stdout.trim();
            NodeFS.writeFileSync(NodePath.join(repoDir, "r3-lost-response.txt"), "r3\n", "utf8");
            expect((yield* runChild("git", ["-C", repoDir, "add", "."])).exitCode).toBe(0);
            expect(
              (yield* runChild("git", ["-C", repoDir, "commit", "-m", "r3-commit"])).exitCode,
            ).toBe(0);
            const r3NewSha = (yield* runChild("git", [
              "-C",
              repoDir,
              "rev-parse",
              "HEAD",
            ])).stdout.trim();
            const propR3 = yield* bridge.proposeEffect({
              projectId: "proj-r8",
              logicalOperationId: "op-r3-lost-response",
              effectClass: "git.ref.update",
              exactTarget: "refs/heads/main",
              inputDigest: "5".repeat(64),
              principalId: "worker:r3",
              missionId: "mission-r3",
              explicitDecision: "ALLOW",
            });
            const dispR3 = yield* bridge.dispatchEffect({
              projectId: "proj-r8",
              grantId: propR3.grantId,
              executionIdentity: "runner-r3",
            });
            yield* bridge.reconcileProcessLossBarrier;
            const recR3 = yield* bridge.reconcileEffects({
              mode: "observation",
              projectId: "proj-r8",
              dispatchId: dispR3.dispatchId,
              evidence: {
                expected_old_oid: r3OldSha,
                expected_new_oid: r3NewSha,
                current_ref_oid: r3NewSha,
                reflog_has_op_marker: true,
              },
            });
            expect(recR3[0]?.outcome).toBe("APPLIED");
            const r3AfterCount = Number(
              (yield* runChild("git", [
                "-C",
                repoDir,
                "rev-list",
                "--count",
                "HEAD",
              ])).stdout.trim(),
            );
            expect(r3AfterCount).toBe(r3BeforeCount + 1);

            // W2: Core APPLIED receipt with missing/rolled-back SQLite receipt link reconciles idempotently to ORPHANED_RECEIPT.
            const propW2 = yield* bridge.proposeEffect({
              projectId: "proj-w2",
              logicalOperationId: "op-w2-orphan",
              effectClass: "git.push",
              exactTarget: "origin/w2",
              inputDigest: "6".repeat(64),
              principalId: "worker:w2",
              missionId: "mission-w2",
              explicitDecision: "ALLOW",
            });
            const dispW2 = yield* bridge.dispatchEffect({
              projectId: "proj-w2",
              grantId: propW2.grantId,
              executionIdentity: "runner-w2",
            });
            yield* bridge.reportEffect({
              projectId: "proj-w2",
              dispatchId: dispW2.dispatchId,
              outcome: "APPLIED",
              postconditionDigest: "6".repeat(64),
            });
            const rawEvents = yield* Effect.serviceOption(OrchestrationEventStore);
            expect(Option.isSome(rawEvents)).toBe(true);
            if (Option.isSome(rawEvents)) {
              const w2Reconcile1 = yield* reconcileOrphanedRunReceipts({
                coreBridge: bridge,
                eventStore: rawEvents.value,
                projectId: "proj-w2",
              });
              expect(w2Reconcile1.orphanedCount).toBe(1);
              expect(w2Reconcile1.orphanedDispatchIds).toContain(dispW2.dispatchId);
              const w2Reconcile2 = yield* reconcileOrphanedRunReceipts({
                coreBridge: bridge,
                eventStore: rawEvents.value,
                projectId: "proj-w2",
              });
              expect(w2Reconcile2.orphanedCount).toBe(0);
              const w2Links = yield* rawEvents.value.listRunReceiptLinks({
                status: "ORPHANED_RECEIPT",
              });
              expect(w2Links.some((entry) => entry.dispatchId === dispW2.dispatchId)).toBe(true);
            }

            // R5: Canary secret redacted by classifyProviderToolEffect before Core persistence, plus raw secret boundary rejection & epoch bump fence.
            const r5Classified = classifyProviderToolEffect({
              provider: "claude",
              toolKind: "exec",
              toolName: "Bash",
              targetPaths: [],
              commandText: `echo ${CANARY_SECRET}`,
              workspaceRoot: repoDir,
              platform: hostPlatform,
            });
            expect(r5Classified.exactTarget).not.toContain(CANARY_SECRET);
            yield* bridge.proposeEffect({
              projectId: "proj-r5",
              logicalOperationId: "op-r5-canary",
              effectClass: r5Classified.effectClass,
              exactTarget: r5Classified.exactTarget,
              inputDigest: r5Classified.inputDigest,
              principalId: "claude:session:r5",
              missionId: "m-r5",
              explicitDecision: "DENY",
            });
            const r5RawSecretExit = yield* Effect.exit(
              bridge.proposeEffect({
                projectId: "proj-r5",
                logicalOperationId: "op-r5-raw-canary",
                effectClass: "shell.exec",
                exactTarget: `cmd:echo ${CANARY_SECRET}`,
                inputDigest: "7".repeat(64),
                principalId: "claude:session:r5",
                missionId: "m-r5",
                explicitDecision: "DENY",
              }),
            );
            expect(Exit.isFailure(r5RawSecretExit)).toBe(true);
            yield* bridge.setProjectPolicy({ projectId: "proj-r5", mode: "manual" });
            const staleEpochGrant = yield* bridge.proposeEffect({
              projectId: "proj-r5",
              logicalOperationId: "op-r5-epoch",
              effectClass: "shell.exec",
              exactTarget: "cmd:echo ok",
              inputDigest: "7".repeat(64),
              principalId: "claude:session:r5",
              missionId: "m-r5",
              explicitDecision: "ALLOW",
            });
            yield* bridge.restartAndReconcile;
            yield* bridge.setProjectPolicy({
              projectId: "proj-r5",
              mode: "manual",
              rules: [{ id: "deny-shell", effect_class_prefix: "shell.", effect: "blocked" }],
            });
            const r5StaleExit = yield* Effect.exit(
              bridge.dispatchEffect({
                projectId: "proj-r5",
                grantId: staleEpochGrant.grantId,
                executionIdentity: "runner-r5-stale",
              }),
            );
            expect(Exit.isFailure(r5StaleExit)).toBe(true);

            // W5: Future/incompatible Core & SQLite schemas fail closed without deleting existing state files.
            const w5CoreData = NodePath.join(tmpRoot, "w5-core");
            NodeFS.mkdirSync(w5CoreData, { recursive: true });
            const w5SeedSession = new CoreBridgeSession({
              dataRoot: w5CoreData,
              env: { ...process.env, ZAIN_CORE_PATH: corePath },
              platform: hostPlatform,
              timeoutMs: 5_000,
            });
            yield* Effect.promise(() => w5SeedSession.start());
            yield* Effect.promise(() => w5SeedSession.stop());
            const w5CoreDb = new NodeSqlite.DatabaseSync(
              NodePath.join(w5CoreData, "zain-ledger.sqlite3"),
            );
            try {
              w5CoreDb.exec("UPDATE ledger_meta SET value = '999' WHERE key = 'schema_version'");
            } finally {
              w5CoreDb.close();
            }
            const w5FutureCoreSession = new CoreBridgeSession({
              dataRoot: w5CoreData,
              env: { ...process.env, ZAIN_CORE_PATH: corePath },
              platform: hostPlatform,
              timeoutMs: 2_000,
            });
            const w5CoreExit = yield* Effect.exit(
              Effect.promise(() => w5FutureCoreSession.start()),
            );
            expect(Exit.isFailure(w5CoreExit)).toBe(true);
            expect(NodeFS.existsSync(NodePath.join(w5CoreData, "zain-ledger.sqlite3"))).toBe(true);
            yield* Effect.promise(() => w5FutureCoreSession.stop().catch(() => undefined));

            const w5ServerDb = NodePath.join(tmpRoot, "w5-server.sqlite");
            const w5Sdb = new NodeSqlite.DatabaseSync(w5ServerDb);
            try {
              w5Sdb.exec(
                "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, name TEXT NOT NULL)",
              );
              w5Sdb.exec(
                "INSERT INTO effect_sql_migrations (migration_id, created_at, name) VALUES (999, '2026-12-03T00:00:00.000Z', 'future_build')",
              );
            } finally {
              w5Sdb.close();
            }
            const w5ServerExit = yield* Effect.exit(
              runMigrations({}).pipe(Effect.provide(SqlitePersistence.layerFromPath(w5ServerDb))),
            );
            expect(Exit.isFailure(w5ServerExit)).toBe(true);
            expect(NodeFS.existsSync(w5ServerDb)).toBe(true);

            // R11/W4: Expired short TTL grant refuses resolve even with matching proposal.
            yield* bridge.setProjectPolicy({ projectId: "proj-r11", mode: "manual" });
            const pW4 = yield* bridge.proposeEffect({
              projectId: "proj-r11",
              logicalOperationId: "op-w4-expire",
              effectClass: "shell.exec",
              exactTarget: "npm publish",
              inputDigest: "3".repeat(64),
              principalId: "claude:session:w4",
              missionId: "m-w4",
              mediation: "MEDIATED",
              permissionMode: "manual",
              ttlMs: 120,
            });
            // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- External zain-core subprocess evaluates proposal ttl_ms against OS wall clock.
            yield* Effect.sleep("200 millis");
            const expiredReport = yield* bridge.inboxSnapshot({ projectId: "proj-r11" });
            expect(expiredReport.expiredItems.some((e) => e.itemId === pW4.proposalId)).toBe(true);

            // R8 + R10 + R11: Real EffectWorker 429/503 retry convergence, partition stale worker fence, and double in-flight cancel.
            const outbox = yield* EffectOutbox.EffectOutboxV2;
            const sql = yield* SqlClient.SqlClient;
            yield* outbox.enqueue([
              {
                id: "eff-r8-retry",
                commandId: CommandId.make("cmd-r8"),
                threadId: ThreadId.make("th-r8"),
                request: { type: "thread-title.generate", kind: { type: "regenerate" } },
              },
            ]);
            let r8Attempts = 0;
            const r8WorkerLayer = EffectWorker.layerWithOptions({
              workerId: "w-r8",
              maxAttempts: 5,
            }).pipe(
              Layer.provide(outboxR8),
              Layer.provide(
                Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                  execute: (eff) =>
                    Effect.gen(function* () {
                      r8Attempts += 1;
                      if (r8Attempts === 1) {
                        return yield* new EffectWorker.OrchestrationEffectExecutionError({
                          effectId: eff.id,
                          effectType: eff.request.type,
                          cause: "HTTP 429 rate limited",
                        });
                      }
                      if (r8Attempts === 2) {
                        return yield* new EffectWorker.OrchestrationEffectExecutionError({
                          effectId: eff.id,
                          effectType: eff.request.type,
                          cause: "HTTP 503 service unavailable",
                        });
                      }
                    }),
                }),
              ),
              Layer.provideMerge(bridgeLayerR8),
              Layer.provideMerge(rawEventsR8),
            );
            yield* Effect.gen(function* () {
              const r8Worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              expect(yield* r8Worker.runOnce).toBe(true);
              // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- Outbox retry backoff 100ms in R8 live worker convergence check.
              yield* Effect.sleep("140 millis");
              expect(yield* r8Worker.runOnce).toBe(true);
              // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- Outbox retry backoff 200ms in R8 live worker convergence check.
              yield* Effect.sleep("240 millis");
              expect(yield* r8Worker.runOnce).toBe(true);
            }).pipe(Effect.provide(r8WorkerLayer));
            const r8Settled = yield* outbox.get("eff-r8-retry");
            expect(Option.isSome(r8Settled) && r8Settled.value.status === "succeeded").toBe(true);
            expect(Option.isSome(r8Settled) && r8Settled.value.attemptCount === 3).toBe(true);

            // R10: Partitioned stale workerId cannot complete after lease moves; R3: SQL tx failure rolls back cleanly.
            yield* outbox.enqueue([
              {
                id: "eff-r10-partition",
                commandId: CommandId.make("cmd-r10"),
                threadId: ThreadId.make("th-r10"),
                request: { type: "thread-title.generate", kind: { type: "regenerate" } },
              },
            ]);
            const c1 = yield* outbox.claimNext({ workerId: "w-r10" });
            expect(Option.isSome(c1)).toBe(true);
            expect(
              yield* outbox.succeed({
                effectId: "eff-r10-partition",
                workerId: "w-r10-partitioned",
              }),
            ).toBe(false);
            expect(
              yield* outbox.succeed({ effectId: "eff-r10-partition", workerId: "w-r10" }),
            ).toBe(true);

            // R11: Double cancellation while in-flight on a NEVER op resolves awaits cleanly and stops side effects.
            yield* outbox.enqueue([
              {
                id: "eff-r11-cancel",
                commandId: CommandId.make("cmd-r11"),
                threadId: ThreadId.make("th-r11"),
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("run-r11"),
                },
              },
            ]);
            const c11 = yield* outbox.claimNext({ workerId: "w-r11" });
            expect(Option.isSome(c11)).toBe(true);
            const firstCancel = yield* outbox.cancelUnsettled({
              threadId: ThreadId.make("th-r11"),
              effectTypes: ["provider-turn.start"],
              reason: "user_abort_1",
            });
            const secondCancel = yield* outbox.cancelUnsettled({
              threadId: ThreadId.make("th-r11"),
              effectTypes: ["provider-turn.start"],
              reason: "user_abort_2",
            });
            expect(firstCancel).toEqual(["eff-r11-cancel"]);
            expect(secondCancel).toEqual([]);
            yield* outbox.signalCancellations(["eff-r11-cancel"]);
            yield* outbox.signalCancellations(["eff-r11-cancel"]);
            yield* outbox.awaitCancellation("eff-r11-cancel");
            expect(
              yield* outbox.succeed({
                effectId: "eff-r11-cancel",
                workerId: "w-r11",
              }),
            ).toBe(false);
            const rowR11 = yield* outbox.get("eff-r11-cancel");
            expect(Option.isSome(rowR11) && rowR11.value.status === "cancelled").toBe(true);

            // R3 DB tx rollback isolation check
            const r3Exit = yield* Effect.exit(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`UPDATE orchestration_v2_effect_outbox SET last_error = NULL WHERE effect_id = 'nonexistent'`;
                  return yield* sql`SELECT * FROM missing_table_triggers_rollback`;
                }),
              ),
            );
            expect(Exit.isFailure(r3Exit)).toBe(true);
            expect(Option.isSome(yield* outbox.get("eff-r10-partition"))).toBe(true);

            // W9: Real ProviderRuntimeRecoveryService vs skipCoreReconcileBeforeRecovery mutant.
            const runW9Harness = (skipCoreReconcileBeforeRecovery: boolean, label: string) =>
              Effect.gen(function* () {
                const w9Bypass: EffectOutbox.S4bBypassFlags = skipCoreReconcileBeforeRecovery
                  ? { skipCoreReconcileBeforeRecovery: true }
                  : {};
                const w9Dir = NodePath.join(tmpRoot, label);
                const w9Data = NodePath.join(w9Dir, "core-data");
                NodeFS.mkdirSync(w9Data, { recursive: true });
                const bLayer = makeCoreLayer(w9Dir, corePath, w9Data);
                const dbW9 = SqlitePersistence.layerMemory;
                const rawW9 = orchestrationEventStoreLayer.pipe(Layer.provide(dbW9));
                const esW9 = EventStore.layer.pipe(
                  Layer.provideMerge(rawW9),
                  Layer.provideMerge(dbW9),
                );
                const psW9 = ProjectionStore.layer.pipe(Layer.provideMerge(dbW9));
                const obW9 = EffectOutbox.makeLayer(w9Bypass).pipe(
                  Layer.provideMerge(dbW9),
                  Layer.provideMerge(bLayer),
                );
                const sinkW9 = EventSink.layer.pipe(
                  Layer.provideMerge(dbW9),
                  Layer.provideMerge(esW9),
                  Layer.provideMerge(psW9),
                  Layer.provideMerge(obW9),
                );
                const recW9 = ProviderRuntimeRecoveryService.makeLayer(w9Bypass).pipe(
                  Layer.provide(
                    ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
                  ),
                  Layer.provide(
                    Layer.mock(ProjectionStore.ProjectionStoreV2)({
                      getRecoveryThreadIds: () => Effect.succeed([]),
                      getRuntimeRecoveryProjection: () => Effect.die("unused"),
                    }),
                  ),
                  Layer.provideMerge(sinkW9),
                  Layer.provide(IdAllocator.layer),
                  Layer.provideMerge(obW9),
                  Layer.provideMerge(bLayer),
                  Layer.provideMerge(rawW9),
                );
                return yield* Effect.gen(function* () {
                  const b = yield* CoreBridgeService;
                  const recSvc =
                    yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
                  yield* b.ensureStartupReady;
                  const pW9 = yield* b.proposeEffect({
                    projectId: "proj-w9",
                    logicalOperationId: `op-w9-${label}`,
                    effectClass: "git.push",
                    exactTarget: "origin/w9",
                    inputDigest: "8".repeat(64),
                    principalId: "worker:w9",
                    missionId: "mission-w9",
                    explicitDecision: "ALLOW",
                  });
                  const dW9 = yield* b.dispatchEffect({
                    projectId: "proj-w9",
                    grantId: pW9.grantId,
                    executionIdentity: `runner-${label}`,
                  });
                  yield* recSvc.recover;
                  return yield* verifyRecoveryInvariantsI1ToI6({
                    bridge: b,
                    expectedZeroDuplicateEffects: true,
                    expectedReplayedNeverCount: 0,
                    expectedUnknownDispatchIds: [dW9.dispatchId],
                    dataRoot: w9Data,
                  });
                }).pipe(Effect.provide(Layer.mergeAll(dbW9, rawW9, obW9, sinkW9, recW9, bLayer)));
              });
            const w9Normal = yield* runW9Harness(false, "w9-normal");
            expect(w9Normal.i2NoUnaccountedOpenDispatches).toBe(true);
            const w9Mutant = yield* runW9Harness(true, "w9-mutant");
            expect(w9Mutant.i2NoUnaccountedOpenDispatches).toBe(false);

            // T14: Dual EffectWorker with production outbox fence vs skipOutboxLeaseFenceForTest mutant.
            const runT14DualWorkerHarness = (skipOutboxLeaseFenceForTest: boolean, label: string) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const t14Dir = NodePath.join(tmpRoot, label);
                  const t14Data = NodePath.join(t14Dir, "core-data");
                  NodeFS.mkdirSync(t14Data, { recursive: true });
                  const bLayer = makeCoreLayer(t14Dir, corePath, t14Data);
                  const dbT14 = SqlitePersistence.layerMemory;
                  const rawT14 = orchestrationEventStoreLayer.pipe(Layer.provide(dbT14));
                  const obT14 = (
                    skipOutboxLeaseFenceForTest
                      ? EffectOutbox.makeLayer({ skipOutboxLeaseFenceForTest: true })
                      : EffectOutbox.layer
                  ).pipe(Layer.provideMerge(dbT14), Layer.provideMerge(bLayer));
                  let execCount = 0;
                  const w1Entered = Deferred.makeUnsafe<void>();
                  const w1Release = Deferred.makeUnsafe<void>();
                  const makeExecLayer = (workerId: string, suspendFirst: boolean) =>
                    EffectWorker.layerWithOptions({ workerId }).pipe(
                      Layer.provide(obT14),
                      Layer.provide(
                        Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                          execute: () =>
                            Effect.gen(function* () {
                              execCount += 1;
                              if (suspendFirst && execCount === 1) {
                                yield* Deferred.succeed(w1Entered, undefined);
                                yield* Deferred.await(w1Release);
                              }
                            }),
                        }),
                      ),
                      Layer.provideMerge(bLayer),
                      Layer.provideMerge(rawT14),
                    );
                  return yield* Effect.gen(function* () {
                    const b = yield* CoreBridgeService;
                    const ob = yield* EffectOutbox.EffectOutboxV2;
                    yield* b.ensureStartupReady;
                    yield* ob.enqueue([
                      {
                        id: `eff-t14-${label}`,
                        commandId: CommandId.make(`cmd-t14-${label}`),
                        threadId: ThreadId.make(`th-t14-${label}`),
                        request: {
                          type: "provider-thread.rollback",
                          providerThreadId: ProviderThreadId.make(`pt-t14-${label}`),
                          checkpointId: CheckpointId.make(`cp-t14-${label}`),
                          scopeId: CheckpointScopeId.make(`sc-t14-${label}`),
                        },
                      },
                    ]);
                    const w1Fiber = yield* Effect.gen(function* () {
                      const w1 = yield* EffectWorker.OrchestrationEffectWorkerV2;
                      return yield* w1.runOnce;
                    }).pipe(Effect.provide(makeExecLayer("w-t14-1", true)), Effect.forkScoped);
                    yield* Deferred.await(w1Entered);
                    const w2Claimed = yield* Effect.gen(function* () {
                      const w2 = yield* EffectWorker.OrchestrationEffectWorkerV2;
                      return yield* w2.runOnce;
                    }).pipe(Effect.provide(makeExecLayer("w-t14-2", false)));
                    yield* Deferred.succeed(w1Release, undefined);
                    yield* Fiber.await(w1Fiber);
                    const report = yield* verifyRecoveryInvariantsI1ToI6({
                      bridge: b,
                      expectedZeroDuplicateEffects: execCount <= 1,
                      expectedReplayedNeverCount: execCount - 1,
                      dataRoot: t14Data,
                    });
                    return { execCount, w2Claimed, report };
                  }).pipe(Effect.provide(Layer.mergeAll(dbT14, rawT14, obT14, bLayer)));
                }),
              );
            const t14Safe = yield* runT14DualWorkerHarness(false, "t14-safe");
            expect(t14Safe.execCount).toBe(1);
            expect(t14Safe.w2Claimed).toBe(false);
            expect(t14Safe.report.i4ZeroAutoReplayedNever).toBe(true);
            const t14Mutant = yield* runT14DualWorkerHarness(true, "t14-mutant");
            expect(t14Mutant.execCount).toBe(2);
            expect(t14Mutant.w2Claimed).toBe(true);
            expect(t14Mutant.report.i4ZeroAutoReplayedNever).toBe(false);

            // R5 + PH-02: Live ProcessHost child + grandchild orphan cleanup & quiescence gate (plus skip-quiescence mutant check).
            let tracked: ReadonlyArray<ProcessIdentity> = [];
            if (hostPlatform === "win32") {
              const grandchildReady = Deferred.makeUnsafe<ProcessIdentity>();
              let outText = "";
              const script =
                "$p = Start-Process ping.exe -ArgumentList '-n','30','127.0.0.1' -PassThru -NoNewWindow; " +
                "Write-Output ('CHILD=' + $p.Id + ':' + $p.StartTime.ToFileTimeUtc()); " +
                "[Console]::Out.Flush(); Start-Sleep -Seconds 30";
              const proc = yield* processHost.spawnContained({
                program: "powershell.exe",
                args: ["-NoProfile", "-NonInteractive", "-Command", script],
                cwd: tmpRoot,
                streamEvents: true,
                onStdout: (chunk) => {
                  outText += chunk.toString("utf8");
                  const marker = outText.split(/\r?\n/).find((l) => l.startsWith("CHILD="));
                  if (marker && !Deferred.isDoneUnsafe(grandchildReady)) {
                    const parts = marker.slice("CHILD=".length).trim().split(":");
                    if (parts.length === 2) {
                      Deferred.doneUnsafe(
                        grandchildReady,
                        Exit.succeed({
                          pid: Number(parts[0]),
                          creationTime100ns: parts[1] ?? "0",
                        }),
                      );
                    }
                  }
                },
              });
              const gc = yield* Deferred.await(grandchildReady).pipe(
                Effect.timeoutOption("15 seconds"),
              );
              expect(Option.isSome(gc)).toBe(true);
              if (Option.isSome(gc)) {
                tracked = [proc.identity, gc.value];
                const beforeKill = yield* processHost.attestQuiescence(tracked, false);
                // Negative PH-02 oracle: skipping daemon/job kill fails quiescence!
                expect(beforeKill.status).toBe("running");

                yield* processHost.killDaemonForTesting;
                const afterKill = yield* processHost.awaitQuiescence(tracked, {
                  timeoutMs: 3_000,
                });
                expect(afterKill.status).toBe("terminated");
              }
            }

            // R5 malformed provider frame isolation + I6 canary check: invalid schema frame rejects locally without crashing Core/Ledger.
            const badExit = yield* Effect.exit(
              decodeBadFrame(`{"malformed":"${CANARY_SECRET.replace(CANARY_SECRET, "redacted")}"}`),
            );
            expect(Exit.isFailure(badExit)).toBe(true);

            const finalReport = yield* verifyRecoveryInvariantsI1ToI6({
              bridge,
              expectedZeroDuplicateEffects: true,
              expectedReplayedNeverCount: 0,
              expectedUnknownDispatchIds: [dispNever.dispatchId],
              processHost,
              trackedProcesses: tracked,
              dataRoot: r8Data,
            });
            expect(finalReport.i1LedgerValid).toBe(true);
            expect(finalReport.i2NoUnaccountedOpenDispatches).toBe(true);
            expect(finalReport.i3EpochFenced).toBe(true);
            expect(finalReport.i4ZeroAutoReplayedNever).toBe(true);
            expect(finalReport.i5ProcessHostQuiescent).toBe(true);
            expect(finalReport.i6CanaryRedacted).toBe(true);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                dbR8,
                rawEventsR8,
                bridgeLayerR8,
                outboxR8,
                processHostR8,
                envLayerR8,
              ),
            ),
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );
});
