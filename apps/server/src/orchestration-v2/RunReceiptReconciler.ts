import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import type { CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";
import type { OrchestrationEventStoreError } from "../persistence/Errors.ts";
import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";

export class RunReceiptReconcilerError extends Schema.TaggedError<RunReceiptReconcilerError>()(
  "RunReceiptReconcilerError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const LedgerExportLineSchema = Schema.Struct({
  seq: Schema.Number,
  kind: Schema.String,
  project_id: Schema.String,
  subject_id: Schema.String,
  hash: Schema.String,
  tombstoned: Schema.optional(Schema.Boolean),
  payload: Schema.Unknown,
});

const decodeExportLine = Schema.decodeUnknownEffect(Schema.fromJsonString(LedgerExportLineSchema));

const LedgerPayloadFieldsSchema = Schema.Struct({
  dispatch_id: Schema.optional(Schema.String),
  grant_id: Schema.optional(Schema.String),
  logical_operation_id: Schema.optional(Schema.String),
  effect_class: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.String),
});

const decodePayloadObject = Schema.decodeUnknownEffect(LedgerPayloadFieldsSchema);
const decodePayloadJsonString = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LedgerPayloadFieldsSchema),
);

function decodePayloadFields(raw: unknown) {
  if (typeof raw === "string") {
    return decodePayloadJsonString(raw);
  }
  return decodePayloadObject(raw);
}

interface DispatchedMeta {
  readonly grantId?: string | undefined;
  readonly effectClass: string;
  readonly logicalOperationId?: string | undefined;
}

interface AppliedReceiptRecord {
  readonly projectId: string;
  readonly dispatchId: string;
  readonly grantId?: string | undefined;
  readonly logicalOperationId?: string | undefined;
  readonly effectClass: string;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
}

export interface RunReceiptReconcileResult {
  readonly checkedDispatches: number;
  readonly orphanedCount: number;
  readonly orphanedDispatchIds: ReadonlyArray<string>;
}

/**
 * C-11 / W2: Reconciles Core's committed APPLIED ledger receipts against SQLite `zain.run-receipts`.
 * Emits an explicit `ORPHANED_RECEIPT` event when a Core APPLIED receipt lacks a live SQLite link
 * or its referenced SQLite source event was rolled back.
 */
export const reconcileOrphanedRunReceipts: (input: {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly eventStore: OrchestrationEventStore["Service"];
  readonly projectId?: string | undefined;
}) => Effect.Effect<
  RunReceiptReconcileResult,
  CoreBridgeError | OrchestrationEventStoreError | RunReceiptReconcilerError
> = Effect.fn("RunReceiptReconciler.reconcileOrphanedRunReceipts")(function* (input) {
  const exported = yield* input.coreBridge.exportLedgerJsonl(input.projectId);
  const dispatchMetaById = new Map<string, DispatchedMeta>();
  const appliedByDispatch = new Map<string, AppliedReceiptRecord>();

  for (const rawLine of exported.jsonl.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const line = yield* decodeExportLine(trimmed).pipe(
      Effect.mapError(
        (cause) =>
          new RunReceiptReconcilerError({
            operation: "decode-ledger-line",
            cause,
          }),
      ),
    );
    if (line.tombstoned === true) continue;

    if (line.kind === "effect.dispatch") {
      const payload = yield* decodePayloadFields(line.payload).pipe(
        Effect.mapError(
          (cause) =>
            new RunReceiptReconcilerError({
              operation: "decode-dispatch-payload",
              cause,
            }),
        ),
      );
      const dispatchId = payload.dispatch_id ?? line.subject_id;
      dispatchMetaById.set(dispatchId, {
        grantId: payload.grant_id ?? undefined,
        effectClass: payload.effect_class ?? "unknown",
        logicalOperationId: payload.logical_operation_id ?? undefined,
      });
      continue;
    }

    if (line.kind === "effect.report" || line.kind === "effect.reconcile") {
      const payload = yield* decodePayloadFields(line.payload).pipe(
        Effect.mapError(
          (cause) =>
            new RunReceiptReconcilerError({
              operation: "decode-outcome-payload",
              cause,
            }),
        ),
      );
      if (payload.outcome !== "APPLIED") continue;
      const dispatchId = payload.dispatch_id ?? line.subject_id;
      const meta = dispatchMetaById.get(dispatchId);
      const grantId = payload.grant_id ?? meta?.grantId;
      const logicalOperationId = payload.logical_operation_id ?? meta?.logicalOperationId;
      appliedByDispatch.set(dispatchId, {
        projectId: line.project_id,
        dispatchId,
        ...(grantId === undefined ? {} : { grantId }),
        ...(logicalOperationId === undefined ? {} : { logicalOperationId }),
        effectClass: payload.effect_class ?? meta?.effectClass ?? "unknown",
        ledgerSeq: line.seq,
        ledgerHash: line.hash,
      });
    }
  }

  const allLinks =
    appliedByDispatch.size === 0 ? [] : yield* input.eventStore.listRunReceiptLinks();
  const linksByDispatchId = new Map<string, Array<(typeof allLinks)[number]>>();
  for (const link of allLinks) {
    const bucket = linksByDispatchId.get(link.dispatchId);
    if (bucket === undefined) {
      linksByDispatchId.set(link.dispatchId, [link]);
    } else {
      bucket.push(link);
    }
  }

  const orphanedDispatchIds: Array<string> = [];
  for (const record of appliedByDispatch.values()) {
    const existing = linksByDispatchId.get(record.dispatchId) ?? [];
    if (existing.some((entry) => entry.status === "ORPHANED_RECEIPT")) {
      continue;
    }

    const linkedEntries = existing.filter((entry) => entry.status === "LINKED");
    let isOrphaned = linkedEntries.length === 0;
    if (!isOrphaned) {
      const seqAnchoredEntries = linkedEntries.filter(
        (entry) => entry.sourceEventSequence !== undefined,
      );
      if (seqAnchoredEntries.length > 0) {
        let hasLiveAnchor = false;
        for (const anchored of seqAnchoredEntries) {
          if (yield* input.eventStore.hasSequence(anchored.sourceEventSequence!)) {
            hasLiveAnchor = true;
            break;
          }
        }
        if (!hasLiveAnchor) {
          isOrphaned = true;
        }
      }
    }

    if (isOrphaned) {
      yield* input.eventStore.appendRunReceiptLink({
        projectId: record.projectId,
        streamId: `orphan:${record.projectId}:${record.dispatchId}`,
        dispatchId: record.dispatchId,
        ...(record.grantId === undefined ? {} : { grantId: record.grantId }),
        ...(record.logicalOperationId === undefined
          ? {}
          : { logicalOperationId: record.logicalOperationId }),
        effectClass: record.effectClass,
        outcome: "APPLIED",
        ledgerSeq: record.ledgerSeq,
        ledgerHash: record.ledgerHash,
        status: "ORPHANED_RECEIPT",
      });
      orphanedDispatchIds.push(record.dispatchId);
    }
  }

  return {
    checkedDispatches: appliedByDispatch.size,
    orphanedCount: orphanedDispatchIds.length,
    orphanedDispatchIds,
  };
});
