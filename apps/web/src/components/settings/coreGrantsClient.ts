import {
  CoreGrantListResponseSchema,
  CoreGrantRevokeRequestSchema,
  CoreGrantRevokeResultSchema,
  type CoreGrantRevokeRequest,
  type CoreGrantRevokeResult,
  type CoreGrantSummary,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import { useSyncExternalStore } from "react";

import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

const decodeGrantList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CoreGrantListResponseSchema),
);
const decodeGrantRevokeResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CoreGrantRevokeResultSchema),
);
const encodeGrantRevokeRequest = Schema.encodeSync(CoreGrantRevokeRequestSchema);

export interface PersistentCoreGrantsSnapshot {
  readonly grants: ReadonlyArray<CoreGrantSummary>;
  readonly loadError: string | null;
}

let currentSnapshot: PersistentCoreGrantsSnapshot = {
  grants: [],
  loadError: null,
};
let inFlightRefresh: Promise<void> | null = null;
let focusAttached = false;
const listeners = new Set<() => void>();

function emitSnapshot(next: PersistentCoreGrantsSnapshot): void {
  currentSnapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

async function fetchPersistentCoreGrants(): Promise<PersistentCoreGrantsSnapshot> {
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(
          resolvePrimaryEnvironmentHttpUrl("/api/core/grants", { scope: "persistent" }),
        );
        if (response.status < 200 || response.status >= 300) {
          return {
            grants: [],
            loadError: "Unable to load persistent grants from Trusted Core.",
          } satisfies PersistentCoreGrantsSnapshot;
        }
        const body = yield* response.text;
        const decoded = yield* decodeGrantList(body);
        return {
          grants: decoded.grants.filter((grant) => !grant.revoked),
          loadError: null,
        } satisfies PersistentCoreGrantsSnapshot;
      }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    );
  } catch {
    return {
      grants: [],
      loadError: "Unable to load persistent grants from Trusted Core.",
    };
  }
}

export async function refreshPersistentCoreGrants(): Promise<void> {
  if (typeof window === "undefined") {
    return;
  }
  if (inFlightRefresh !== null) {
    return inFlightRefresh;
  }
  inFlightRefresh = (async () => {
    const next = await fetchPersistentCoreGrants();
    emitSnapshot(next);
  })();
  try {
    await inFlightRefresh;
  } finally {
    inFlightRefresh = null;
  }
}

const onWindowFocus = () => {
  void refreshPersistentCoreGrants();
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined") {
    if (!focusAttached) {
      window.addEventListener("focus", onWindowFocus);
      focusAttached = true;
    }
    if (listeners.size === 1) {
      queueMicrotask(() => {
        void refreshPersistentCoreGrants();
      });
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined" && focusAttached) {
      window.removeEventListener("focus", onWindowFocus);
      focusAttached = false;
    }
  };
}

function getSnapshot(): PersistentCoreGrantsSnapshot {
  return currentSnapshot;
}

export function usePersistentCoreGrants(): PersistentCoreGrantsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export async function revokePersistentCoreGrant(
  request: CoreGrantRevokeRequest,
): Promise<CoreGrantRevokeResult> {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const bodyPayload = encodeGrantRevokeRequest(request);
      const httpRequest = yield* HttpClientRequest.post(
        resolvePrimaryEnvironmentHttpUrl("/api/core/grants/revoke"),
      ).pipe(HttpClientRequest.bodyJson(bodyPayload));
      const response = yield* client.execute(httpRequest);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Failed to revoke persistent grant (HTTP ${response.status}).`);
      }
      return yield* decodeGrantRevokeResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
  );
  const revokedIds = new Set(result.revokedGrants.map((grant) => grant.grantId));
  if (request.grantId !== undefined) {
    revokedIds.add(request.grantId);
  }
  if (revokedIds.size > 0) {
    emitSnapshot({
      grants: currentSnapshot.grants.filter((grant) => !revokedIds.has(grant.grantId)),
      loadError: null,
    });
  }
  return result;
}
