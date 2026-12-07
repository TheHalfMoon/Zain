import { type AuthMcpClientAccess, type RuntimeMode, ThreadId } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { syncProjectCorePolicyIfConfigured } from "../security/CorePolicyCompiler.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  CoreBridgeService,
  type CoreBridgeServiceShape,
  isCoreBridgeMediationEnforced,
} from "./CoreBridgeService.ts";

export const isProtectedRefTarget = (refOrBranch: string): boolean => {
  const branch = refOrBranch.trim().replace(/^refs\/heads\//u, "");
  return (
    branch === "main" ||
    branch === "master" ||
    branch === "trunk" ||
    branch === "develop" ||
    branch === "production" ||
    branch.startsWith("release/") ||
    branch.startsWith("hotfix/")
  );
};

export type CoreCallerAuthorityShape =
  | { readonly kind: "user"; readonly principalId: string; readonly projectId?: string | undefined }
  | {
      readonly kind: "zain-system";
      readonly principalId: string;
      readonly missionId?: string | undefined;
      readonly projectId?: string | undefined;
    }
  | {
      readonly kind: "agent-thread";
      readonly threadId: string;
      readonly providerInstanceId: string;
      readonly runtimeMode: RuntimeMode;
      readonly effectiveCoreMode?: "manual" | "auto" | "skip" | undefined;
      readonly projectId?: string | undefined;
      readonly coreGrantId?: string | undefined;
    }
  | {
      readonly kind: "outside-mcp";
      readonly sessionId: string;
      readonly access: AuthMcpClientAccess;
      readonly coreGrantId?: string | undefined;
    }
  | {
      readonly kind: "core-mediated";
      readonly principalId: string;
      readonly missionId?: string | undefined;
      readonly projectId: string;
      readonly grantId: string;
      readonly dispatchId: string;
      readonly effectClass: "process.spawn" | "terminal.input";
      readonly initialCommand?: boolean | undefined;
    };

export class CoreCallerAuthority extends Context.Service<
  CoreCallerAuthority,
  CoreCallerAuthorityShape
>()("zain/coreBridge/CoreSeamMediation/CoreCallerAuthority") {}

/** Test-only bypass flags for C-12 / Y-01 mutation controls; zero production callers. */
export interface CoreSeamBypassFlags {
  readonly skipMcpCoreGate?: boolean | undefined;
  readonly skipGitCoreGate?: boolean | undefined;
  readonly mapRemoteOldToNotApplied?: boolean | undefined;
  readonly skipTerminalCoreGate?: boolean | undefined;
  readonly allowAgentBrowserInR1?: boolean | undefined;
}

export class CoreSeamBypassService extends Context.Service<
  CoreSeamBypassService,
  CoreSeamBypassFlags
>()("zain/coreBridge/CoreSeamMediation/CoreSeamBypassService") {}

export const sha256Hex = (raw: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

export interface MediateServerEffectFailureContext<E> {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly dispatchId: string;
  readonly error: E;
}

export interface MediateServerEffectInput<A, ERun, R, EMediation = ERun> {
  readonly capturedCoreBridge?: Option.Option<CoreBridgeServiceShape> | undefined;
  readonly capturedEventStore?: Option.Option<OrchestrationEventStore["Service"]> | undefined;
  readonly capturedProjectStore?: Option.Option<ProjectStore.ProjectStoreV2["Service"]> | undefined;
  readonly capturedProjectionStore?:
    | Option.Option<ProjectionStore.ProjectionStoreV2Shape>
    | undefined;
  readonly projectId: string;
  readonly cwd?: string | undefined;
  readonly threadId?: string | undefined;
  readonly streamId: string;
  readonly operationPrefix: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputPayload: string;
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly opaqueNever?: boolean | undefined;
  readonly authorizationGrantId?: string | undefined;
  readonly requireExplicitGrant?: boolean | undefined;
  readonly mapMediationError: (reason: string, cause?: unknown) => EMediation;
  readonly onExecutionFailure?:
    | ((ctx: MediateServerEffectFailureContext<ERun>) => Effect.Effect<void>)
    | undefined;
  readonly run: () => Effect.Effect<A, ERun, R>;
}

function resolveAuthorityProposalParams(
  authority: Option.Option<CoreCallerAuthorityShape>,
  baseScopes: ReadonlyArray<string> | undefined,
  options?: {
    readonly authorizationGrantId?: string | undefined;
    readonly requireExplicitGrant?: boolean | undefined;
    readonly syncedMode?: "manual" | "auto" | "skip" | undefined;
  },
): {
  readonly principalId: string;
  readonly missionId?: string | undefined;
  readonly permissionMode: "manual" | "auto" | "skip";
  readonly scopes: ReadonlyArray<string>;
  readonly explicitDecision?: "ALLOW" | undefined;
  readonly authorizationGrantId?: string | undefined;
} {
  const scopes = [...(baseScopes ?? [])];
  const explicitGrant = options?.authorizationGrantId;
  const skipAutoAllow =
    options?.requireExplicitGrant === true || scopes.includes("outside_mcp_write");
  if (Option.isNone(authority)) {
    return {
      principalId: "workbench-user",
      permissionMode: "auto",
      scopes,
      ...(!skipAutoAllow ? { explicitDecision: "ALLOW" as const } : {}),
      ...(explicitGrant !== undefined ? { authorizationGrantId: explicitGrant } : {}),
    };
  }
  const auth = authority.value;
  if (auth.kind === "user") {
    return {
      principalId: auth.principalId,
      permissionMode: "auto",
      scopes,
      ...(!skipAutoAllow ? { explicitDecision: "ALLOW" as const } : {}),
      ...(explicitGrant !== undefined ? { authorizationGrantId: explicitGrant } : {}),
    };
  }
  switch (auth.kind) {
    case "outside-mcp": {
      if (!scopes.includes("outside_mcp_write")) {
        scopes.push("outside_mcp_write");
      }
      const grantId = explicitGrant ?? auth.coreGrantId;
      return {
        principalId: `mcp-client:${auth.sessionId}`,
        permissionMode: "manual",
        scopes,
        ...(grantId !== undefined ? { authorizationGrantId: grantId } : {}),
      };
    }
    case "agent-thread": {
      const grantId = explicitGrant ?? auth.coreGrantId;
      return {
        principalId: `agent:${auth.providerInstanceId}`,
        missionId: auth.threadId,
        permissionMode:
          auth.runtimeMode === "approval-required" || auth.effectiveCoreMode === "manual"
            ? "manual"
            : auth.runtimeMode === "full-access" ||
                auth.effectiveCoreMode === "skip" ||
                options?.syncedMode === "skip"
              ? "skip"
              : "auto",
        scopes,
        ...(grantId !== undefined ? { authorizationGrantId: grantId } : {}),
      };
    }
    case "zain-system":
      return {
        principalId: auth.principalId,
        ...(auth.missionId === undefined ? {} : { missionId: auth.missionId }),
        permissionMode: "auto",
        scopes,
        ...(!skipAutoAllow ? { explicitDecision: "ALLOW" as const } : {}),
        ...(explicitGrant !== undefined ? { authorizationGrantId: explicitGrant } : {}),
      };
    case "core-mediated":
      return {
        principalId: auth.principalId,
        ...(auth.missionId === undefined ? {} : { missionId: auth.missionId }),
        permissionMode: "manual",
        scopes,
        authorizationGrantId: auth.grantId,
      };
  }
}

const normalizeWorkspacePath = (rawPath: string, isWindowsPlatform: boolean): string => {
  const normalized = rawPath.trim().replace(/\\/gu, "/").replace(/\/+$/u, "");
  return isWindowsPlatform || /^[a-z]:\//iu.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
};

const resolveCanonicalProjectId = Effect.fn("CoreSeamMediation.resolveCanonicalProjectId")(
  function* (
    input: {
      readonly projectId: string;
      readonly cwd?: string | undefined;
      readonly threadId?: string | undefined;
    },
    authority: Option.Option<CoreCallerAuthorityShape>,
    maybeProjectStore: Option.Option<ProjectStore.ProjectStoreV2["Service"]>,
    maybeProjectionStore: Option.Option<ProjectionStore.ProjectionStoreV2Shape>,
  ) {
    const authorityProjectId =
      Option.isSome(authority) && authority.value.kind !== "outside-mcp"
        ? authority.value.projectId
        : undefined;
    const candidateThreadId =
      input.threadId ??
      (Option.isSome(authority) && authority.value.kind === "agent-thread"
        ? authority.value.threadId
        : undefined);

    if (candidateThreadId !== undefined && Option.isSome(maybeProjectionStore)) {
      const threadRecord = yield* maybeProjectionStore.value
        .getThread(ThreadId.make(candidateThreadId))
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (threadRecord !== null) {
        return String(threadRecord.projectId);
      }
    }

    const candidatePaths = [input.cwd, authorityProjectId, input.projectId].filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    if (Option.isSome(maybeProjectStore) && candidatePaths.length > 0) {
      const platform = Option.getOrUndefined(yield* Effect.serviceOption(HostProcess.Platform));
      const isWindowsPlatform = platform === "win32";
      const projects = yield* maybeProjectStore.value
        .list()
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed([]),
          ),
        );
      let bestMatch: { readonly projectId: string; readonly rootLen: number } | null = null;
      for (const candidate of candidatePaths) {
        const normCandidate = normalizeWorkspacePath(candidate, isWindowsPlatform);
        if (normCandidate.length === 0) continue;
        for (const project of projects) {
          const normRoot = normalizeWorkspacePath(project.workspaceRoot, isWindowsPlatform);
          if (normRoot.length === 0) continue;
          if (normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`)) {
            if (bestMatch === null || normRoot.length > bestMatch.rootLen) {
              bestMatch = { projectId: String(project.projectId), rootLen: normRoot.length };
            }
          }
        }
      }
      if (bestMatch !== null) {
        return bestMatch.projectId;
      }
    }

    return authorityProjectId ?? input.projectId;
  },
);

export const mediateServerEffect: <A, ERun, R, EMediation = ERun>(
  input: MediateServerEffectInput<A, ERun, R, EMediation>,
) => Effect.Effect<A, ERun | EMediation, R> = Effect.fn("CoreSeamMediation.mediateServerEffect")(
  function* <A, ERun, R, EMediation = ERun>(
    input: MediateServerEffectInput<A, ERun, R, EMediation>,
  ) {
    const maybeRuntimeCore = yield* Effect.serviceOption(CoreBridgeService);
    const maybeCoreBridge = Option.isSome(maybeRuntimeCore)
      ? maybeRuntimeCore
      : (input.capturedCoreBridge ?? Option.none());
    const maybeRuntimeEventStore = yield* Effect.serviceOption(OrchestrationEventStore);
    const maybeEventStore = Option.isSome(maybeRuntimeEventStore)
      ? maybeRuntimeEventStore
      : (input.capturedEventStore ?? Option.none());
    const maybeRuntimeProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const maybeProjectStore = Option.isSome(maybeRuntimeProjectStore)
      ? maybeRuntimeProjectStore
      : (input.capturedProjectStore ?? Option.none());
    const maybeRuntimeProjectionStore = yield* Effect.serviceOption(
      ProjectionStore.ProjectionStoreV2,
    );
    const maybeProjectionStore = Option.isSome(maybeRuntimeProjectionStore)
      ? maybeRuntimeProjectionStore
      : (input.capturedProjectionStore ?? Option.none());

    if (
      Option.isNone(maybeCoreBridge) ||
      !(yield* isCoreBridgeMediationEnforced(maybeCoreBridge.value))
    ) {
      return yield* input.run();
    }

    const coreBridge = maybeCoreBridge.value;
    if (!(yield* coreBridge.isAvailable)) {
      return yield* Effect.fail(input.mapMediationError("Trusted Core is unavailable"));
    }

    const authority = yield* Effect.serviceOption(CoreCallerAuthority);
    const effectiveProjectId = yield* resolveCanonicalProjectId(
      input,
      authority,
      maybeProjectStore,
      maybeProjectionStore,
    );
    let syncedMode: "manual" | "auto" | "skip" | undefined;
    const maybeRuntimeSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    if (Option.isSome(maybeRuntimeSettings)) {
      const resolvedSettings = yield* Effect.option(maybeRuntimeSettings.value.getSettings);
      if (Option.isSome(resolvedSettings)) {
        const synced = yield* Effect.option(
          syncProjectCorePolicyIfConfigured({
            bridge: coreBridge,
            settings: resolvedSettings.value,
            projectId: effectiveProjectId,
          }),
        );
        if (Option.isSome(synced) && synced.value.isConfigured) {
          syncedMode = synced.value.mode;
        }
      }
    }
    const policyParams = resolveAuthorityProposalParams(authority, input.scopes, {
      authorizationGrantId: input.authorizationGrantId,
      requireExplicitGrant: input.requireExplicitGrant,
      syncedMode,
    });
    const nonce = yield* randomUuidV4;
    const inputDigest = yield* sha256Hex(input.inputPayload);
    const logicalOperationId = `${input.operationPrefix}:${input.streamId}:${nonce}`;

    const proposed = yield* coreBridge
      .proposeEffect({
        projectId: effectiveProjectId,
        logicalOperationId,
        effectClass: input.effectClass,
        exactTarget: input.exactTarget,
        inputDigest,
        principalId: policyParams.principalId,
        ...(policyParams.missionId === undefined ? {} : { missionId: policyParams.missionId }),
        mediation: "MEDIATED",
        permissionMode: policyParams.permissionMode,
        ...(policyParams.scopes.length === 0 ? {} : { scopes: policyParams.scopes }),
        ...(policyParams.explicitDecision === undefined
          ? {}
          : { explicitDecision: policyParams.explicitDecision }),
        ...(policyParams.authorizationGrantId === undefined
          ? {}
          : { authorizationGrantId: policyParams.authorizationGrantId }),
      })
      .pipe(
        Effect.mapError((cause) =>
          input.mapMediationError(
            `Trusted Core proposeEffect failed for '${input.effectClass}': ${cause.message}`,
            cause,
          ),
        ),
      );

    if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
      return yield* Effect.fail(
        input.mapMediationError(
          `Trusted Core refused '${input.effectClass}' (${proposed.decision}): ${proposed.policyReason ?? input.exactTarget}`,
        ),
      );
    }

    const dispatched = yield* coreBridge
      .dispatchEffect({
        projectId: effectiveProjectId,
        grantId: proposed.grantId,
        executionIdentity: `${input.operationPrefix}:${policyParams.principalId}:${nonce}`,
      })
      .pipe(
        Effect.mapError((cause) =>
          input.mapMediationError(
            `Trusted Core dispatchEffect failed for '${input.effectClass}': ${cause.message}`,
            cause,
          ),
        ),
      );

    const execExit = yield* Effect.result(input.run());
    if (execExit._tag === "Failure") {
      if (input.onExecutionFailure !== undefined) {
        yield* input
          .onExecutionFailure({
            coreBridge,
            projectId: effectiveProjectId,
            dispatchId: dispatched.dispatchId,
            error: execExit.failure,
          })
          .pipe(Effect.ignore);
      } else {
        yield* coreBridge
          .reportEffect({
            projectId: effectiveProjectId,
            dispatchId: dispatched.dispatchId,
            outcome: "UNKNOWN",
          })
          .pipe(Effect.ignore);
      }
      return yield* Effect.fail(execExit.failure);
    }

    if (input.opaqueNever === true) {
      yield* coreBridge
        .reportEffect({
          projectId: effectiveProjectId,
          dispatchId: dispatched.dispatchId,
          outcome: "UNKNOWN",
        })
        .pipe(Effect.ignore);
      return execExit.success;
    }

    const reported = yield* Effect.result(
      coreBridge.reportEffect({
        projectId: effectiveProjectId,
        dispatchId: dispatched.dispatchId,
        outcome: "APPLIED",
        postconditionDigest: inputDigest,
      }),
    );
    if (reported._tag === "Success" && Option.isSome(maybeEventStore)) {
      yield* maybeEventStore.value
        .appendRunReceiptLink({
          projectId: effectiveProjectId,
          streamId: input.streamId,
          dispatchId: dispatched.dispatchId,
          grantId: proposed.grantId,
          logicalOperationId,
          effectId: dispatched.dispatchId,
          effectClass: input.effectClass,
          outcome: "APPLIED",
          ledgerSeq: reported.success.ledgerSeq,
          ledgerHash: reported.success.ledgerHash,
          status: "LINKED",
        })
        .pipe(Effect.ignore);
    }

    return execExit.success;
  },
);
