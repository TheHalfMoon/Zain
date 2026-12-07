import type { CoreGrantSummary, ProviderSessionId, ThreadId } from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";

export type AdapterGrantProvider = "claude" | "codex" | "acp" | "opencode" | "pi" | "native-engine";

export interface AdapterGrantInvalidator {
  readonly id: string;
  readonly provider: AdapterGrantProvider;
  readonly providerSessionId?: string | undefined;
  readonly threadIds?: (() => ReadonlyArray<string>) | undefined;
  readonly principalPrefixes?: ReadonlyArray<string> | (() => ReadonlyArray<string>) | undefined;
  readonly evictGrant: (grantId: string) => boolean;
  readonly evictAllScopedGrants: () => void;
  readonly restartStandaloneSession?: ((detail: string) => Effect.Effect<void>) | undefined;
}

export type ReleaseManagerSessionsFn = (input: {
  readonly providerSessionIds?: ReadonlyArray<ProviderSessionId> | undefined;
  readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
  readonly allSessions?: boolean | undefined;
  readonly detail: string;
}) => Effect.Effect<ReadonlyArray<ProviderSessionId>>;

interface RecordedGrantUsage {
  readonly principalId: string;
  readonly providerSessionId?: string | undefined;
  readonly threadId?: string | undefined;
}

const registeredInvalidators = new Map<string, AdapterGrantInvalidator>();
const grantUsageById = new Map<string, Map<string, RecordedGrantUsage>>();
let registeredManagerReleaser: ReleaseManagerSessionsFn | undefined;

const PRINCIPAL_SESSION_PATTERN =
  /^(?:claude|codex|acp|opencode|pi|native-engine):session:([^:]+)$/;

function usageKey(input: RecordedGrantUsage): string {
  return `${input.principalId}\0${input.providerSessionId ?? ""}\0${input.threadId ?? ""}`;
}

export function registerAdapterGrantInvalidator(invalidator: AdapterGrantInvalidator): () => void {
  registeredInvalidators.set(invalidator.id, invalidator);
  return () => {
    const existing = registeredInvalidators.get(invalidator.id);
    if (existing === invalidator) {
      registeredInvalidators.delete(invalidator.id);
    }
  };
}

export function registerManagerGrantSessionReleaser(
  releaser: ReleaseManagerSessionsFn,
): () => void {
  registeredManagerReleaser = releaser;
  return () => {
    if (registeredManagerReleaser === releaser) {
      registeredManagerReleaser = undefined;
    }
  };
}

export function recordGrantUsage(input: {
  readonly grantId: string;
  readonly principalId: string;
  readonly providerSessionId?: string | undefined;
  readonly threadId?: string | undefined;
}): void {
  const grantId = input.grantId.trim();
  if (grantId.length === 0) {
    return;
  }
  let entries = grantUsageById.get(grantId);
  if (entries === undefined) {
    entries = new Map();
    grantUsageById.set(grantId, entries);
  }
  const usage: RecordedGrantUsage = {
    principalId: input.principalId,
    ...(input.providerSessionId !== undefined
      ? { providerSessionId: input.providerSessionId }
      : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
  };
  entries.set(usageKey(usage), usage);
}

export const propagateGrantRevocation = Effect.fn("GrantLifecycle.propagateGrantRevocation")(
  function* (input: {
    readonly revokedGrants: ReadonlyArray<CoreGrantSummary>;
    readonly releaseManagerSessions?: ReleaseManagerSessionsFn | undefined;
    readonly bypassSkipPropagation?: boolean | undefined;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    if (input.bypassSkipPropagation === true || input.revokedGrants.length === 0) {
      return [];
    }

    const affectedProviderSessionIds = new Set<string>();
    const affectedThreadIds = new Set<string>();
    const matchedInvalidators = new Set<AdapterGrantInvalidator>();
    let restartAllSessions = false;

    for (const grant of input.revokedGrants) {
      if (grant.principalId === "*" || grant.scope === "persistent") {
        restartAllSessions = true;
      }
      const match = PRINCIPAL_SESSION_PATTERN.exec(grant.principalId);
      const parsedId = match?.[1]?.trim();
      if (parsedId !== undefined && parsedId.length > 0) {
        affectedProviderSessionIds.add(parsedId);
        affectedThreadIds.add(parsedId);
      }

      const usages = grantUsageById.get(grant.grantId);
      if (usages !== undefined) {
        for (const usage of usages.values()) {
          if (usage.providerSessionId !== undefined) {
            affectedProviderSessionIds.add(usage.providerSessionId);
          }
          if (usage.threadId !== undefined) {
            affectedThreadIds.add(usage.threadId);
          }
        }
        grantUsageById.delete(grant.grantId);
      }

      for (const invalidator of registeredInvalidators.values()) {
        const evicted = invalidator.evictGrant(grant.grantId);
        const prefixes =
          typeof invalidator.principalPrefixes === "function"
            ? invalidator.principalPrefixes()
            : (invalidator.principalPrefixes ?? []);
        const prefixMatched = prefixes.some((prefix) => grant.principalId.startsWith(prefix));
        const invThreads = invalidator.threadIds?.() ?? [];
        const threadMatched = invThreads.some(
          (threadId) => affectedThreadIds.has(threadId) || grant.principalId.includes(threadId),
        );
        const sessionMatched =
          invalidator.providerSessionId !== undefined &&
          (affectedProviderSessionIds.has(invalidator.providerSessionId) ||
            grant.principalId.includes(invalidator.providerSessionId));
        if (evicted || prefixMatched || threadMatched || sessionMatched || restartAllSessions) {
          matchedInvalidators.add(invalidator);
          if (invalidator.providerSessionId !== undefined) {
            affectedProviderSessionIds.add(invalidator.providerSessionId);
          }
          for (const threadId of invThreads) {
            affectedThreadIds.add(threadId);
          }
        }
      }
    }

    const grantIdsLabel = input.revokedGrants.map((grant) => grant.grantId).join(", ");
    const detail = `Core grant revoked (${grantIdsLabel}); forcing fresh provider session.`;
    const restartedIds = new Set<string>();
    const releaser = input.releaseManagerSessions ?? registeredManagerReleaser;

    if (
      releaser !== undefined &&
      (restartAllSessions || affectedProviderSessionIds.size > 0 || affectedThreadIds.size > 0)
    ) {
      const released = yield* releaser({
        ...(restartAllSessions
          ? { allSessions: true }
          : {
              ...(affectedProviderSessionIds.size > 0
                ? {
                    providerSessionIds: [...affectedProviderSessionIds].map(
                      (id) => id as ProviderSessionId,
                    ),
                  }
                : {}),
              ...(affectedThreadIds.size > 0
                ? { threadIds: [...affectedThreadIds].map((id) => id as ThreadId) }
                : {}),
            }),
        detail,
      });
      for (const id of released) {
        restartedIds.add(String(id));
      }
    }

    const targets = restartAllSessions
      ? [...registeredInvalidators.values()]
      : [...matchedInvalidators];
    for (const invalidator of targets) {
      const sessionKey = invalidator.providerSessionId;
      if (sessionKey !== undefined && restartedIds.has(sessionKey)) {
        continue;
      }
      if (invalidator.restartStandaloneSession !== undefined) {
        yield* invalidator.restartStandaloneSession(detail).pipe(Effect.ignore);
        restartedIds.add(sessionKey ?? invalidator.id);
      }
    }

    return [...restartedIds];
  },
);

export const propagateFencingEpochBump = Effect.fn("GrantLifecycle.propagateFencingEpochBump")(
  function* (input: {
    readonly newFencingEpoch: number;
    readonly reason: string;
    readonly releaseManagerSessions?: ReleaseManagerSessionsFn | undefined;
    readonly bypassSkipSessionRestart?: boolean | undefined;
  }): Effect.fn.Return<ReadonlyArray<string>> {
    const invalidators = [...registeredInvalidators.values()];
    for (const invalidator of invalidators) {
      invalidator.evictAllScopedGrants();
    }
    grantUsageById.clear();

    if (input.bypassSkipSessionRestart === true) {
      return [];
    }

    const detail = `Fencing epoch bumped to ${input.newFencingEpoch} (${input.reason}); restarting active provider sessions.`;
    const restartedIds = new Set<string>();
    const releaser = input.releaseManagerSessions ?? registeredManagerReleaser;

    if (releaser !== undefined) {
      const released = yield* releaser({
        allSessions: true,
        detail,
      });
      for (const id of released) {
        restartedIds.add(String(id));
      }
    }

    for (const invalidator of invalidators) {
      const sessionKey = invalidator.providerSessionId;
      if (sessionKey !== undefined && restartedIds.has(sessionKey)) {
        continue;
      }
      if (invalidator.restartStandaloneSession !== undefined) {
        yield* invalidator.restartStandaloneSession(detail).pipe(Effect.ignore);
        restartedIds.add(sessionKey ?? invalidator.id);
      }
    }

    return [...restartedIds];
  },
);

export function resetGrantLifecycleForTesting(): void {
  registeredInvalidators.clear();
  grantUsageById.clear();
  registeredManagerReleaser = undefined;
}
