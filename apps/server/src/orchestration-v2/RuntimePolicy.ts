import {
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CoreBridgeService, type CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";
import { syncProjectCorePolicyIfConfigured } from "../security/CorePolicyCompiler.ts";
import { assertPlanWorkerEligible } from "../security/PlanModeEnforcement.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectStore from "./ProjectStore.ts";

/** Test-only bypass switches for POL-02 & L-03 mutation controls; zero production callers. */
export interface S1BypassFlags {
  readonly skipCoreRuntimeClamp?: boolean | undefined;
  readonly skipPlanWorkerRefusal?: boolean | undefined;
}

const sha256Hex = (raw: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

type CoreRuntimeGrant = NonNullable<
  ProviderAdapter.ProviderAdapterV2RuntimePolicy["coreRuntimeGrant"]
>;

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterV2RuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "zain/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export const layer: Layer.Layer<RuntimePolicyV2> = Layer.succeed(RuntimePolicyV2, {
  resolve: Effect.fn("RuntimePolicyV2.resolve")(function (input) {
    return Effect.succeed({
      runtimeMode: input.thread.runtimeMode,
      interactionMode: input.thread.interactionMode,
      cwd: input.thread.worktreePath,
    });
  }),
});

function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

function inferPlanExecutionTransport(providerKind: string): "pty-cli" | undefined {
  const normalized = providerKind.trim().toLowerCase();
  if (
    normalized === "cli" ||
    normalized === "terminal" ||
    normalized === "terminal-cli" ||
    normalized === "pty" ||
    normalized === "pty-cli" ||
    normalized === "cli_agent" ||
    normalized === "opencode" ||
    normalized === "pi" ||
    normalized.startsWith("pty:") ||
    normalized.startsWith("cli:") ||
    normalized.startsWith("opencode:") ||
    normalized.startsWith("pi:") ||
    normalized.startsWith("terminal:") ||
    normalized.startsWith("cli_agent:")
  ) {
    return "pty-cli";
  }
  return undefined;
}

const resolveS1WithCore = Effect.fn("RuntimePolicyV2.resolveS1WithCore")(function* (input: {
  readonly bridge: CoreBridgeServiceShape;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly interactionMode: ProviderInteractionMode;
  readonly cwd: string | null;
  readonly candidateMode: RuntimeMode;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly preferSkipMediated?: boolean | undefined;
  readonly requireMediation: boolean;
}): Effect.fn.Return<
  { readonly runtimeMode: RuntimeMode; readonly coreRuntimeGrant: CoreRuntimeGrant },
  RuntimePolicyResolveError
> {
  const {
    bridge,
    projectId,
    providerInstanceId,
    threadId,
    interactionMode,
    cwd,
    candidateMode,
    supportedRuntimeModes,
    preferSkipMediated,
    requireMediation,
  } = input;
  const mapCoreError = (cause: unknown) =>
    new RuntimePolicyResolveError({ projectId, providerInstanceId, cause });

  const isAvailable = yield* bridge.isAvailable;
  if (!isAvailable) {
    if (requireMediation) {
      return yield* new RuntimePolicyResolveError({
        projectId,
        providerInstanceId,
        cause: "Trusted Core is required for S1 runtime policy resolution but unavailable.",
      });
    }
    return {
      runtimeMode: "approval-required",
      coreRuntimeGrant: {
        mediated: true,
        grantId: null,
        projectId,
        effectiveMode: "manual",
        allowBypassPermissions: false,
      },
    };
  }

  let activePlanSessionId: string | undefined;
  if (interactionMode === "plan") {
    const planResp = yield* bridge
      .getPlanSession({ projectId, threadId })
      .pipe(Effect.mapError(mapCoreError));
    if (planResp.session?.state === "INVALIDATED") {
      return yield* new RuntimePolicyResolveError({
        projectId,
        providerInstanceId,
        cause:
          planResp.session.violationReason ??
          "Plan session is INVALIDATED; explicit re-validation required before resuming turns.",
      });
    }
    if (planResp.session?.state === "ACTIVE") {
      activePlanSessionId = planResp.session.sessionId;
    }
  }

  const effectiveCandidateMode: RuntimeMode =
    interactionMode === "plan" ? "approval-required" : candidateMode;

  const exactTarget = cwd ?? threadId;
  const inputDigest = yield* sha256Hex(
    `${projectId}:${threadId}:${effectiveCandidateMode}:${exactTarget}`,
  );
  const nonce = yield* randomUuidV4;

  if (effectiveCandidateMode === "full-access") {
    // CRITICAL: omit permissionMode on bypass probe so unconfigured Core projects default to Manual.
    const bypassProposed = yield* bridge
      .proposeEffect({
        projectId,
        logicalOperationId: `s1-policy:${threadId}:${nonce}`,
        effectClass: "runtime.policy.bypass",
        exactTarget,
        inputDigest,
        principalId: "server-s1",
        missionId: threadId,
        mediation: "MEDIATED",
      })
      .pipe(Effect.mapError(mapCoreError));

    if (bypassProposed.decision === "ALLOW" && bypassProposed.grantId.length > 0) {
      const dispatched = yield* bridge
        .dispatchEffect({
          projectId,
          grantId: bypassProposed.grantId,
          executionIdentity: `s1-policy:${threadId}:${nonce}`,
        })
        .pipe(Effect.mapError(mapCoreError));
      yield* bridge
        .reportEffect({
          projectId,
          dispatchId: dispatched.dispatchId,
          outcome: "APPLIED",
          postconditionDigest: inputDigest,
        })
        .pipe(Effect.mapError(mapCoreError));
      return {
        runtimeMode: "full-access",
        coreRuntimeGrant: {
          mediated: true,
          grantId: bypassProposed.grantId,
          projectId,
          effectiveMode: "skip",
          allowBypassPermissions: true,
        },
      };
    }

    // Omit permissionMode so unconfigured/manual Core projects stay Manual (POL-02 fail-closed).
    const autoProposed = yield* bridge
      .proposeEffect({
        projectId,
        logicalOperationId: `s1-policy-auto:${threadId}:${nonce}`,
        effectClass: "fs.write",
        exactTarget,
        inputDigest,
        principalId: "server-s1",
        missionId: threadId,
        mediation: "MEDIATED",
      })
      .pipe(Effect.mapError(mapCoreError));

    if (autoProposed.decision === "ALLOW" && autoProposed.grantId.length > 0) {
      return {
        runtimeMode: providerRuntimeMode("auto", supportedRuntimeModes),
        coreRuntimeGrant: {
          mediated: true,
          grantId: autoProposed.grantId,
          projectId,
          effectiveMode: "auto",
          allowBypassPermissions: false,
        },
      };
    }

    return {
      runtimeMode: "approval-required",
      coreRuntimeGrant: {
        mediated: true,
        grantId: null,
        projectId,
        effectiveMode: "manual",
        allowBypassPermissions: false,
      },
    };
  }

  if (effectiveCandidateMode === "auto" || effectiveCandidateMode === "auto-accept-edits") {
    if (effectiveCandidateMode === "auto" && preferSkipMediated === true) {
      // Omit permissionMode so Core authorizes mediated Skip only when the project policy grants it.
      const skipMediatedProposed = yield* bridge
        .proposeEffect({
          projectId,
          logicalOperationId: `s1-policy-skip:${threadId}:${nonce}`,
          effectClass: "runtime.policy.skip_mediated",
          exactTarget,
          inputDigest,
          principalId: "server-s1",
          missionId: threadId,
          mediation: "MEDIATED",
        })
        .pipe(Effect.mapError(mapCoreError));
      if (skipMediatedProposed.decision === "ALLOW" && skipMediatedProposed.grantId.length > 0) {
        return {
          runtimeMode: effectiveCandidateMode,
          coreRuntimeGrant: {
            mediated: true,
            grantId: skipMediatedProposed.grantId,
            projectId,
            effectiveMode: "skip",
            allowBypassPermissions: false,
          },
        };
      }
    }
    // Omit permissionMode so unconfigured/manual Core projects stay Manual (POL-02 fail-closed).
    const autoProposed = yield* bridge
      .proposeEffect({
        projectId,
        logicalOperationId: `s1-policy-auto:${threadId}:${nonce}`,
        effectClass: "fs.write",
        exactTarget,
        inputDigest,
        principalId: "server-s1",
        missionId: threadId,
        mediation: "MEDIATED",
      })
      .pipe(Effect.mapError(mapCoreError));
    if (autoProposed.decision === "ALLOW" && autoProposed.grantId.length > 0) {
      return {
        runtimeMode: effectiveCandidateMode,
        coreRuntimeGrant: {
          mediated: true,
          grantId: autoProposed.grantId,
          projectId,
          effectiveMode: "auto",
          allowBypassPermissions: false,
        },
      };
    }
    return {
      runtimeMode: "approval-required",
      coreRuntimeGrant: {
        mediated: true,
        grantId: null,
        projectId,
        effectiveMode: "manual",
        allowBypassPermissions: false,
      },
    };
  }

  const manualProposed = yield* bridge
    .proposeEffect({
      projectId,
      logicalOperationId: `s1-policy-manual:${threadId}:${nonce}`,
      effectClass: "read.runtime.policy",
      exactTarget,
      inputDigest,
      principalId: "server-s1",
      missionId: threadId,
      permissionMode: "manual",
      ...(activePlanSessionId === undefined ? {} : { planSessionId: activePlanSessionId }),
    })
    .pipe(Effect.mapError(mapCoreError));
  if (manualProposed.decision === "DENY") {
    return yield* new RuntimePolicyResolveError({
      projectId,
      providerInstanceId,
      cause: `Trusted Core denied S1 runtime policy resolution: ${manualProposed.policyReason ?? "policy_denied"}`,
    });
  }
  return {
    runtimeMode: "approval-required",
    coreRuntimeGrant: {
      mediated: true,
      grantId: manualProposed.grantId.length > 0 ? manualProposed.grantId : null,
      projectId,
      effectiveMode: "manual",
      allowBypassPermissions: false,
    },
  };
});

export function makeLayerFromProjectStore(
  bypass: S1BypassFlags = {},
): Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const maybeCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
      const maybeEnv = yield* Effect.serviceOption(HostProcess.Environment);
      const env = Option.getOrElse(maybeEnv, HostProcess.Environment.defaultValue);
      const requireMediation =
        env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || env.ZAIN_PACKAGED_RELEASE === "1";
      // The same ceiling the orchestrator enforces, fixed for the server's life.
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { managedPolicy } = serverSettings;
      const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
      return RuntimePolicyV2.of({
        resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
          yield* refuseAboveCeiling(managedPolicy, input.thread);
          const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
          const instanceSnapshot =
            instance === undefined ? undefined : yield* instance.snapshot.getSnapshot;
          const supportedRuntimeModes = instanceSnapshot?.supportedRuntimeModes;
          if (input.thread.interactionMode === "plan") {
            const providerKind =
              instance?.driverKind ??
              instanceSnapshot?.driver ??
              String(input.modelSelection.instanceId);
            const executionTransport = inferPlanExecutionTransport(providerKind);
            yield* assertPlanWorkerEligible(
              { providerKind, ...(executionTransport === undefined ? {} : { executionTransport }) },
              { skipPlanWorkerRefusal: bypass.skipPlanWorkerRefusal },
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
          }
          const cwd =
            input.thread.worktreePath ??
            (yield* projects.get(input.thread.projectId).pipe(
              Effect.mapError(
                (cause) =>
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause,
                  }),
              ),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new RuntimePolicyResolveError({
                        projectId: input.thread.projectId,
                        providerInstanceId: input.modelSelection.instanceId,
                        cause: "Project not found.",
                      }),
                    ),
                  onSome: (project) => Effect.succeed(project.workspaceRoot),
                }),
              ),
            ));
          const rawCandidateMode = providerRuntimeMode(
            input.thread.runtimeMode,
            supportedRuntimeModes,
          );
          const candidateMode: RuntimeMode =
            input.thread.interactionMode === "plan" && bypass.skipCoreRuntimeClamp !== true
              ? "approval-required"
              : rawCandidateMode;
          if (Option.isSome(maybeCoreBridge) && bypass.skipCoreRuntimeClamp !== true) {
            const currentSettings = yield* serverSettings.getSettings.pipe(
              Effect.mapError(
                (cause) =>
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
            const synced = yield* syncProjectCorePolicyIfConfigured({
              bridge: maybeCoreBridge.value,
              settings: currentSettings,
              projectId: input.thread.projectId,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
            const granted = yield* resolveS1WithCore({
              bridge: maybeCoreBridge.value,
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              threadId: input.thread.id,
              interactionMode: input.thread.interactionMode,
              cwd,
              candidateMode,
              supportedRuntimeModes,
              preferSkipMediated: synced.isConfigured && synced.mode === "skip",
              requireMediation,
            });
            return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: granted.runtimeMode,
              interactionMode: input.thread.interactionMode,
              cwd,
              ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
              coreRuntimeGrant: granted.coreRuntimeGrant,
            });
          }
          return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: candidateMode,
            interactionMode: input.thread.interactionMode,
            cwd,
            ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
          });
        }),
      });
    }),
  );
}

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
> = makeLayerFromProjectStore();

function readSandboxType(value: unknown): string | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) && "type" in value
    ? typeof (value as { readonly type?: unknown }).type === "string"
      ? (value as { readonly type: string }).type
      : undefined
    : undefined;
}

export function layerWithOverride(
  override: RuntimePolicyV2Override,
  bypass: S1BypassFlags = {},
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) => {
              const grant = policy.coreRuntimeGrant;
              const clampOverride =
                grant?.mediated === true &&
                !grant.allowBypassPermissions &&
                bypass.skipCoreRuntimeClamp !== true;
              const approvalPolicy =
                clampOverride &&
                (grant.effectiveMode === "manual"
                  ? override.approvalPolicy !== undefined && override.approvalPolicy !== "untrusted"
                  : override.approvalPolicy === "never")
                  ? grant.effectiveMode === "manual"
                    ? "untrusted"
                    : "on-request"
                  : override.approvalPolicy;
              const sandboxType = readSandboxType(override.sandboxPolicy);
              const sandboxPolicy =
                clampOverride &&
                (grant.effectiveMode === "manual"
                  ? sandboxType !== undefined && sandboxType !== "readOnly"
                  : sandboxType === "dangerFullAccess" || sandboxType === "externalSandbox")
                  ? { type: grant.effectiveMode === "manual" ? "readOnly" : "workspaceWrite" }
                  : override.sandboxPolicy;
              return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
                ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              });
            }),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
