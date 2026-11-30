import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";
import {
  EventId,
  PlanId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import {
  OrchestrationEventStore,
  ZAIN_RUN_RECEIPTS_AGGREGATE_KIND,
  ZAIN_RUN_RECEIPTS_EVENT_TYPE,
  layer as orchestrationEventStoreLayer,
} from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { reconcileOrphanedRunReceipts } from "./RunReceiptReconciler.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function resolveTestCoreBinary(): string | undefined {
  const candidates = [
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
  ];
  return candidates.find((candidate) => NodeFS.existsSync(candidate));
}

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Run receipt compaction",
    providerInstanceId,
    modelSelection,
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function buildMaintenanceTestLayer(bypass?: ProjectionMaintenance.S5BypassFlags) {
  const database = SqlitePersistence.layerMemory;
  const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
  const projectionStoreProvided = ProjectionStore.layer.pipe(Layer.provideMerge(database));
  const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
  return Layer.mergeAll(
    stores,
    orchestrationEventStoreLayer.pipe(Layer.provide(database)),
    EventSink.layer.pipe(Layer.provide(stores)),
    ProjectionMaintenance.makeLayer(bypass).pipe(Layer.provide(stores)),
  );
}

function itemUpdateEvent(
  threadId: ThreadId,
  now: DateTime.Utc,
  revision: number,
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`event:s5-compaction:item:${revision}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make("turn-item:s5-compaction"),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: revision === 3 ? "completed" : "running",
      title: "compaction-item",
      startedAt: now,
      completedAt: revision === 3 ? now : null,
      updatedAt: now,
      type: "todo_list",
      planId: PlanId.make("plan:s5-compaction"),
      steps: [{ id: "s1", text: `rev-${revision}-` + "y".repeat(64), status: "running" }],
      explanation: `rev-${revision}`,
    },
  };
}

it.effect(
  "C-11 / S5: retains all zain.run-receipts links across aggressive compaction pruning",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const rawEvents = yield* OrchestrationEventStore;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:s5-retain");

      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:s5-retain:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: thread,
          },
          itemUpdateEvent(threadId, now, 0),
          itemUpdateEvent(threadId, now, 1),
        ],
      });
      const link1 = yield* rawEvents.appendRunReceiptLink({
        projectId: thread.projectId,
        streamId: threadId,
        dispatchId: "dispatch-s5-1",
        grantId: "grant-s5-1",
        logicalOperationId: "op-s5-1",
        effectClass: "acp.fs.write",
        outcome: "APPLIED",
        ledgerSeq: 10,
        ledgerHash: "a".repeat(64),
        status: "LINKED",
      });
      yield* sink.write({ events: [itemUpdateEvent(threadId, now, 2)] });
      const link2 = yield* rawEvents.appendRunReceiptLink({
        projectId: thread.projectId,
        streamId: threadId,
        dispatchId: "dispatch-s5-2",
        grantId: "grant-s5-2",
        logicalOperationId: "op-s5-2",
        effectClass: "git.commit",
        outcome: "APPLIED",
        ledgerSeq: 11,
        ledgerHash: "b".repeat(64),
        status: "LINKED",
      });
      yield* sink.write({ events: [itemUpdateEvent(threadId, now, 3)] });

      // First pass marks head; advance clock 24h so prunable turn-item updates are purged.
      assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
      yield* TestClock.adjust("24 hours");
      const pruned = yield* maintenance.pruneEventStore();
      assert.isAbove(pruned.deletedEventCount, 0);

      // Both zain.run-receipts links (including earlier non-latest stream version) MUST survive.
      const survivingLinks = yield* rawEvents.listRunReceiptLinks({ streamId: threadId });
      assert.deepEqual(
        survivingLinks.map((entry) => entry.dispatchId),
        [link1.dispatchId, link2.dispatchId],
      );
      const wrappedLinks = yield* eventStore.listRunReceiptLinks!({ streamId: threadId });
      assert.lengthOf(wrappedLinks, 2);

      // Application event replay must exclude zain.run-receipts rows completely.
      const sql = yield* SqlClient.SqlClient;
      const rawRows = yield* sql<{ readonly cnt: number }>`
      SELECT COUNT(*) AS cnt FROM orchestration_events
      WHERE aggregate_kind = ${ZAIN_RUN_RECEIPTS_AGGREGATE_KIND}
        AND event_type = ${ZAIN_RUN_RECEIPTS_EVENT_TYPE}
    `;
      assert.equal(rawRows[0]?.cnt, 2);
      void providerDriver;
    }).pipe(Effect.provide(buildMaintenanceTestLayer())),
);

it.effect(
  "C-11 / S5 mutation control: allowPruningRunReceipts bypass deletes historical zain.run-receipts rows",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const rawEvents = yield* OrchestrationEventStore;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:s5-mutant");
      const thread = makeThread(threadId, now);

      yield* sink.write({
        events: [
          {
            id: EventId.make("event:s5-mutant:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: thread,
          },
          itemUpdateEvent(threadId, now, 0),
        ],
      });
      yield* rawEvents.appendRunReceiptLink({
        projectId: thread.projectId,
        streamId: threadId,
        dispatchId: "dispatch-mutant-1",
        effectClass: "acp.fs.write",
        outcome: "APPLIED",
        ledgerSeq: 1,
        ledgerHash: "1".repeat(64),
        status: "LINKED",
      });
      yield* rawEvents.appendRunReceiptLink({
        projectId: thread.projectId,
        streamId: threadId,
        dispatchId: "dispatch-mutant-2",
        effectClass: "acp.fs.write",
        outcome: "APPLIED",
        ledgerSeq: 2,
        ledgerHash: "2".repeat(64),
        status: "LINKED",
      });
      // Advance latestApplicationSequence past both zain.run-receipts sequences so throughSequence includes them.
      yield* sink.write({ events: [itemUpdateEvent(threadId, now, 1)] });

      assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
      yield* TestClock.adjust("24 hours");
      yield* maintenance.pruneEventStore();

      const remaining = yield* rawEvents.listRunReceiptLinks({ streamId: threadId });
      assert.strictEqual(remaining.length, 1);
      assert.strictEqual(remaining[0]?.dispatchId, "dispatch-mutant-2");
    }).pipe(Effect.provide(buildMaintenanceTestLayer({ allowPruningRunReceipts: true }))),
);

it.live(
  "C-11 / W2: reconciles missing or WAL-rolled-back SQLite receipt links to idempotent ORPHANED_RECEIPT",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-11 W2 reconciler test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s5-w2-"));
      try {
        const hostEnv: Record<string, string | undefined> = {
          ...process.env,
          ZAIN_CORE_PATH: corePath,
          ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
        };
        const database = SqlitePersistence.layerMemory;
        const appLayer = Layer.mergeAll(
          database,
          orchestrationEventStoreLayer.pipe(Layer.provide(database)),
          CoreBridgeService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(HostProcess.Environment, hostEnv),
                Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
                Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
              ),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* CoreBridgeService;
          const rawEvents = yield* OrchestrationEventStore;
          const sql = yield* SqlClient.SqlClient;

          yield* bridge.ensureStartupReady;
          yield* bridge.setProjectPolicy({ projectId: "proj-w2", mode: "auto" });

          // Case A: Core APPLIED receipt with zero SQLite zain.run-receipts link.
          const propA = yield* bridge.proposeEffect({
            projectId: "proj-w2",
            logicalOperationId: "op-w2-missing-link",
            effectClass: "acp.fs.write",
            exactTarget: "src/a.ts",
            inputDigest: "a".repeat(64),
          });
          const dispA = yield* bridge.dispatchEffect({
            projectId: "proj-w2",
            grantId: propA.grantId,
            executionIdentity: "exec-w2-a",
          });
          yield* bridge.reportEffect({
            projectId: "proj-w2",
            dispatchId: dispA.dispatchId,
            outcome: "APPLIED",
            postconditionDigest: "a".repeat(64),
          });

          // Case B: Core APPLIED receipt whose linked SQLite sourceEventSequence row is lost (WAL rollback).
          const propB = yield* bridge.proposeEffect({
            projectId: "proj-w2",
            logicalOperationId: "op-w2-rolled-back-source",
            effectClass: "acp.fs.write",
            exactTarget: "src/b.ts",
            inputDigest: "b".repeat(64),
          });
          const dispB = yield* bridge.dispatchEffect({
            projectId: "proj-w2",
            grantId: propB.grantId,
            executionIdentity: "exec-w2-b",
          });
          const repB = yield* bridge.reportEffect({
            projectId: "proj-w2",
            dispatchId: dispB.dispatchId,
            outcome: "APPLIED",
            postconditionDigest: "b".repeat(64),
          });
          yield* rawEvents.appendRunReceiptLink({
            projectId: "proj-w2",
            streamId: "thread-w2-b",
            dispatchId: dispB.dispatchId,
            grantId: propB.grantId,
            logicalOperationId: "op-w2-rolled-back-source",
            effectClass: "acp.fs.write",
            outcome: "APPLIED",
            ledgerSeq: repB.ledgerSeq,
            ledgerHash: repB.ledgerHash,
            status: "LINKED",
            sourceEventSequence: 999_999,
          });
          void sql;

          const firstPass = yield* reconcileOrphanedRunReceipts({
            coreBridge: bridge,
            eventStore: rawEvents,
            projectId: "proj-w2",
          });
          expect(firstPass.checkedDispatches).toBe(2);
          expect(firstPass.orphanedCount).toBe(2);
          expect(new Set(firstPass.orphanedDispatchIds)).toEqual(
            new Set([dispA.dispatchId, dispB.dispatchId]),
          );

          const orphans = yield* rawEvents.listRunReceiptLinks({ status: "ORPHANED_RECEIPT" });
          expect(orphans.map((o) => o.dispatchId).sort()).toEqual(
            [dispA.dispatchId, dispB.dispatchId].sort(),
          );

          // Second pass MUST be strictly idempotent.
          const secondPass = yield* reconcileOrphanedRunReceipts({
            coreBridge: bridge,
            eventStore: rawEvents,
            projectId: "proj-w2",
          });
          expect(secondPass.orphanedCount).toBe(0);
        }).pipe(Effect.provide(appLayer));
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);
