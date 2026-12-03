import { CoreInboxSnapshotSchema, type CoreInboxSnapshot } from "@thehalfmoon/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import { useSyncExternalStore } from "react";

import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import type { FabricatedWsOutcomeEvent, VerifiedCoreInboxView } from "./inboxLogic";
import { selectVerifiedCoreInboxSnapshot } from "./inboxLogic";

export interface CoreInboxStoreSnapshot {
  readonly status: "idle" | "loading" | "ready" | "unavailable";
  readonly snapshot: CoreInboxSnapshot | null;
  readonly view: VerifiedCoreInboxView | null;
  readonly errorMessage: string | null;
  readonly wsOutcomeEvents: ReadonlyArray<FabricatedWsOutcomeEvent>;
  readonly allowUnverifiedWsOutcomes: boolean;
}

class CoreInboxHttpError extends Data.TaggedError("CoreInboxHttpError")<{
  readonly status: number;
  readonly message: string;
}> {}

const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(CoreInboxSnapshotSchema));

const DEFAULT_UNAVAILABLE_MESSAGE = "Trusted Core unavailable: gated effects refused.";

function buildState(base: {
  readonly status: CoreInboxStoreSnapshot["status"];
  readonly snapshot: CoreInboxSnapshot | null;
  readonly errorMessage: string | null;
  readonly wsOutcomeEvents: ReadonlyArray<FabricatedWsOutcomeEvent>;
  readonly allowUnverifiedWsOutcomes: boolean;
}): CoreInboxStoreSnapshot {
  return {
    ...base,
    view: selectVerifiedCoreInboxSnapshot(base.snapshot, base.wsOutcomeEvents, {
      allowUnverifiedWsOutcomes: base.allowUnverifiedWsOutcomes,
    }),
  };
}

let state: CoreInboxStoreSnapshot = buildState({
  status: "idle",
  snapshot: null,
  errorMessage: null,
  wsOutcomeEvents: [],
  allowUnverifiedWsOutcomes: false,
});

let fetchEnabled = true;
let inFlightRefresh: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emitState(next: CoreInboxStoreSnapshot): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

export async function refreshCoreInbox(): Promise<void> {
  if (!fetchEnabled || typeof window === "undefined") {
    return;
  }
  if (inFlightRefresh !== null) {
    return inFlightRefresh;
  }

  emitState(
    buildState({
      status: state.snapshot === null ? "loading" : state.status,
      snapshot: state.snapshot,
      errorMessage: null,
      wsOutcomeEvents: state.wsOutcomeEvents,
      allowUnverifiedWsOutcomes: state.allowUnverifiedWsOutcomes,
    }),
  );

  inFlightRefresh = (async () => {
    try {
      const snapshot = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.get(resolvePrimaryEnvironmentHttpUrl("/api/core/inbox"));
          const body = yield* response.text;
          if (response.status < 200 || response.status >= 300) {
            return yield* new CoreInboxHttpError({
              status: response.status,
              message:
                response.status === 503
                  ? DEFAULT_UNAVAILABLE_MESSAGE
                  : body.trim() || `Core inbox request failed (HTTP ${response.status}).`,
            });
          }
          return yield* decodeSnapshot(body);
        }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
      );

      emitState(
        buildState({
          status: "ready",
          snapshot,
          errorMessage: null,
          wsOutcomeEvents: state.wsOutcomeEvents,
          allowUnverifiedWsOutcomes: state.allowUnverifiedWsOutcomes,
        }),
      );
    } catch (error) {
      const message =
        error instanceof CoreInboxHttpError
          ? error.message
          : error instanceof Error && error.message.trim().length > 0
            ? error.message
            : DEFAULT_UNAVAILABLE_MESSAGE;
      emitState(
        buildState({
          status: "unavailable",
          snapshot: null,
          errorMessage: message,
          wsOutcomeEvents: state.wsOutcomeEvents,
          allowUnverifiedWsOutcomes: state.allowUnverifiedWsOutcomes,
        }),
      );
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
}

export async function submitInboxApprovalDecision(input: {
  readonly proposalId: string;
  readonly logicalOperationId: string;
  readonly projectId: string;
  readonly decision: "ALLOW" | "DENY";
}): Promise<{ readonly ok: boolean; readonly message: string }> {
  if (
    typeof window === "undefined" ||
    window.desktopBridge?.openCoreApprovalCeremony === undefined
  ) {
    return {
      ok: false,
      message:
        "Resolving gated Core proposals from Security Inbox requires the Zain Desktop isolated approval window.",
    };
  }

  if (state.view?.trustIndicator.enrolled !== true) {
    return {
      ok: false,
      message:
        "Core approvals are not enrolled yet. Enroll a device authenticator in Settings before resolving proposals from Security Inbox.",
    };
  }

  try {
    const result = await window.desktopBridge.openCoreApprovalCeremony({
      opKind: "approve",
      ...(input.projectId ? { projectId: input.projectId } : {}),
      proposalId: input.proposalId,
      ...(input.logicalOperationId ? { logicalOperationId: input.logicalOperationId } : {}),
      decision: input.decision,
      scope: "once",
    });
    if (result.cancelled) {
      return { ok: false, message: "Trusted Core approval ceremony was cancelled." };
    }
    if (result.error) {
      return { ok: false, message: result.error };
    }
    await refreshCoreInbox();
    return {
      ok: true,
      message:
        input.decision === "ALLOW"
          ? `Approved Core proposal ${input.proposalId}.`
          : `Denied Core proposal ${input.proposalId}.`,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Trusted Core ceremony failed.",
    };
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (
    listeners.size === 1 &&
    fetchEnabled &&
    typeof window !== "undefined" &&
    state.status === "idle"
  ) {
    queueMicrotask(() => {
      if (fetchEnabled && state.status === "idle") {
        void refreshCoreInbox();
      }
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): CoreInboxStoreSnapshot {
  return state;
}

export function useCoreInboxStore(): CoreInboxStoreSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function seedCoreInboxStoreForTest(
  snapshot: CoreInboxSnapshot | null,
  options?: {
    readonly status?: "ready" | "unavailable";
    readonly errorMessage?: string | null;
    readonly allowUnverifiedWsOutcomes?: boolean;
    readonly fetchEnabled?: boolean;
  },
): void {
  fetchEnabled = options?.fetchEnabled ?? false;
  emitState(
    buildState({
      status: options?.status ?? (snapshot === null ? "unavailable" : "ready"),
      snapshot,
      errorMessage:
        options?.errorMessage ?? (snapshot === null ? DEFAULT_UNAVAILABLE_MESSAGE : null),
      wsOutcomeEvents: state.wsOutcomeEvents,
      allowUnverifiedWsOutcomes: options?.allowUnverifiedWsOutcomes ?? false,
    }),
  );
}

export function pushUnverifiedWsOutcomeForTest(event: FabricatedWsOutcomeEvent): void {
  emitState(
    buildState({
      status: state.status,
      snapshot: state.snapshot,
      errorMessage: state.errorMessage,
      wsOutcomeEvents: [...state.wsOutcomeEvents, event],
      allowUnverifiedWsOutcomes: state.allowUnverifiedWsOutcomes,
    }),
  );
}

export function resetCoreInboxStoreForTest(): void {
  fetchEnabled = true;
  inFlightRefresh = null;
  emitState(
    buildState({
      status: "idle",
      snapshot: null,
      errorMessage: null,
      wsOutcomeEvents: [],
      allowUnverifiedWsOutcomes: false,
    }),
  );
}
