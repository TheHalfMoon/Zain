/**
 * Bridges `zain-engine` DAG/failover commands with Z-11 `ModelRouteGate` and POL-03 Core role pinning.
 */

import type { ModelRoleKind } from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  authorizeBeforeNetworkWithRegistry,
  classifyProjectDataClass,
  ModelRouteAuthorizationError,
  sharedModelRouteRegistry,
  type AuthorizeBeforeNetworkInput,
} from "../modelGateway/ModelRouteGate.ts";
import {
  checkHostedProviderConfigBeforeNetwork,
  isLocalhostEndpointUrl,
  type HostedProviderConfig,
} from "../modelGateway/HostedEffectiveEndpoint.ts";
import {
  authorizeRoute,
  type ModelRouteRegistry,
  type RouteLocality,
  type TaskCapabilityNeed,
} from "../modelGateway/ModelRouteRegistry.ts";
import type { RoleRouteCandidate } from "../modelGateway/RoleRoutePinning.ts";
import {
  recordNativeEngineSwarmPlan,
  updateNativeEngineSwarmNode,
} from "./NativeEngineInspector.ts";
import { NativeEngineError, NativeEngineService } from "./NativeEngineService.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface SwarmTaskPlanInput {
  readonly id: string;
  readonly content: string;
  readonly priority?: string | undefined;
  readonly subsystem?: string | undefined;
  readonly file_scope?: ReadonlyArray<string> | undefined;
  readonly blocked_by?: ReadonlyArray<string> | undefined;
}

export interface FailoverCandidateDescriptor {
  readonly routeId: string;
  readonly driverKind: string;
  readonly model: string;
  readonly provider: string;
  readonly apiMethod: string;
  readonly available: boolean;
  readonly detail?: string | undefined;
  readonly locality?: RouteLocality | undefined;
  readonly providerConfig?: Omit<HostedProviderConfig, "driverKind"> | undefined;
  readonly localSessionToken?: string | null | undefined;
  readonly accountRef?: string | undefined;
}

export interface SpawnSwarmWorkerInput {
  readonly coordinatorSessionId: string;
  readonly taskId?: string | undefined;
  readonly label?: string | undefined;
  readonly role?: ModelRoleKind | undefined;
  readonly driverKind: string;
  readonly providerInstanceId?: string | undefined;
  readonly callerDataClass?: string | undefined;
  readonly requiredCapabilities?: ReadonlyArray<TaskCapabilityNeed> | undefined;
  readonly projectId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly accountRef?: string | undefined;
  readonly routeIdOverride?: string | undefined;
  readonly providerConfig?: Omit<HostedProviderConfig, "driverKind"> | undefined;
  readonly localSessionToken?: string | null | undefined;
  readonly builderCandidate?: RoleRouteCandidate | undefined;
  readonly reviewerCandidate?: RoleRouteCandidate | undefined;
  readonly registry?: ModelRouteRegistry | undefined;
  readonly workingDir?: string | undefined;
  readonly systemPrompt?: string | undefined;
}

export interface CompleteSwarmTaskInput {
  readonly coordinatorSessionId: string;
  readonly taskId: string;
  readonly status?: "completed" | "failed" | "stopped" | undefined;
  readonly tldr?: string | undefined;
  readonly report?: string | undefined;
}

export interface SelectFailoverRouteInput {
  readonly sessionId: string;
  readonly errorMessage: string;
  readonly currentModel: string;
  readonly currentProvider: string;
  readonly currentApiMethod: string;
  readonly currentLocality?: RouteLocality | undefined;
  readonly currentEndpointUrl?: string | undefined;
  readonly allowRemoteFallback?: boolean | undefined;
  readonly retryAfterHeader?: string | undefined;
  readonly retryAfterBody?: string | undefined;
  readonly poolMembers?: ReadonlyArray<string> | undefined;
  readonly candidates: ReadonlyArray<FailoverCandidateDescriptor>;
  readonly callerDataClass?: string | undefined;
  readonly requiredCapabilities?: ReadonlyArray<TaskCapabilityNeed> | undefined;
  readonly role?: ModelRoleKind | undefined;
  readonly projectId?: string | undefined;
  readonly accountRef?: string | undefined;
  readonly builderCandidate?: RoleRouteCandidate | undefined;
  readonly reviewerCandidate?: RoleRouteCandidate | undefined;
  readonly registry?: ModelRouteRegistry | undefined;
}

const authorizeExactRouteBeforeGateway = Effect.fn(
  "NativeEngineSwarmCoordinator.authorizeExactRouteBeforeGateway",
)(function* (registry: ModelRouteRegistry, input: AuthorizeBeforeNetworkInput) {
  const routeId = (input.routeIdOverride ?? `hosted:${input.driverKind}`).trim();
  const dataClass = classifyProjectDataClass(input.callerDataClass);
  const explicitRoute = registry.get(routeId);

  if (explicitRoute !== undefined) {
    const routeCheck = authorizeRoute(explicitRoute, {
      dataClass,
      requiredCapabilities: input.requiredCapabilities ?? [],
    });
    if (!routeCheck.ok) {
      return yield* new ModelRouteAuthorizationError({
        routeId,
        dataClass,
        reason: routeCheck.reason,
      });
    }
    if (explicitRoute.kind === "hosted_agent") {
      const endpointCheck = checkHostedProviderConfigBeforeNetwork(
        {
          driverKind: input.driverKind,
          ...input.providerConfig,
        },
        {
          route: explicitRoute,
          registryRoutes: registry.list(),
        },
      );
      if (!endpointCheck.ok) {
        return yield* new ModelRouteAuthorizationError({
          routeId,
          dataClass,
          reason: endpointCheck.reason,
        });
      }
    }
  } else if (routeId !== `hosted:${input.driverKind}`) {
    return yield* new ModelRouteAuthorizationError({
      routeId,
      dataClass,
      reason: `Unknown custom route "${routeId}" refused because it is not in ModelRouteRegistry`,
    });
  }

  return yield* authorizeBeforeNetworkWithRegistry(registry, input);
});

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export const getSwarmStatus = Effect.fn("NativeEngineSwarmCoordinator.getSwarmStatus")(function* (
  sessionId: string,
) {
  const engine = yield* NativeEngineService;
  const res = yield* engine.runtimeCommand({
    sessionId,
    command: "swarm",
    args: ["status"],
  });
  return {
    version: Number(res.data.version ?? 0),
    activeWorkerCount: Number(res.data.active_worker_count ?? 0),
    dispatchableIds: readStringArray(res.data.dispatchable_ids),
    conflictDeferredIds: readStringArray(res.data.conflict_deferred_ids),
    graph: (res.data.graph ?? {}) as Record<string, unknown>,
    workers: Array.isArray(res.data.workers) ? res.data.workers : [],
  };
});

export const submitSwarmPlan = Effect.fn("NativeEngineSwarmCoordinator.submitSwarmPlan")(
  function* (input: {
    readonly sessionId: string;
    readonly items: ReadonlyArray<SwarmTaskPlanInput>;
  }) {
    const engine = yield* NativeEngineService;
    const payload = encodeUnknownJson({
      items: input.items.map((item) => ({
        id: item.id,
        content: item.content,
        ...(item.priority !== undefined ? { priority: item.priority } : {}),
        ...(item.subsystem !== undefined ? { subsystem: item.subsystem } : {}),
        file_scope: item.file_scope ?? [],
        blocked_by: item.blocked_by ?? [],
      })),
    });
    const res = yield* engine.runtimeCommand({
      sessionId: input.sessionId,
      command: "swarm",
      args: ["plan", payload],
    });
    const version = Number(res.data.version ?? 0);
    recordNativeEngineSwarmPlan({
      version,
      nodes: input.items.map((item) => ({
        id: item.id,
        content: item.content,
        status: "pending",
        priority: item.priority ?? "medium",
        blockedBy: [...(item.blocked_by ?? [])],
        fileScope: [...(item.file_scope ?? [])],
        ...(item.subsystem !== undefined ? { subsystem: item.subsystem } : {}),
      })),
    });
    return {
      version,
      dispatchableIds: readStringArray(res.data.dispatchable_ids),
      conflictDeferredIds: readStringArray(res.data.conflict_deferred_ids),
      graph: res.data.graph as Record<string, unknown>,
    };
  },
);

export const spawnSwarmWorker = Effect.fn("NativeEngineSwarmCoordinator.spawnSwarmWorker")(
  function* (input: SpawnSwarmWorkerInput) {
    const engine = yield* NativeEngineService;
    const registry = input.registry ?? sharedModelRouteRegistry;
    const routeId = input.routeIdOverride ?? `hosted:${input.driverKind}`;

    // Fail-closed Z-11 + POL-03 authorization BEFORE allocating a worker session in zain-engine.
    yield* authorizeExactRouteBeforeGateway(registry, {
      driverKind: input.driverKind,
      providerInstanceId: input.providerInstanceId ?? routeId,
      ...(input.callerDataClass !== undefined ? { callerDataClass: input.callerDataClass } : {}),
      ...(input.requiredCapabilities !== undefined
        ? { requiredCapabilities: input.requiredCapabilities }
        : {}),
      ...(input.providerConfig !== undefined ? { providerConfig: input.providerConfig } : {}),
      ...(input.localSessionToken !== undefined
        ? { localSessionToken: input.localSessionToken }
        : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.accountRef !== undefined ? { accountRef: input.accountRef } : {}),
      routeIdOverride: routeId,
      ...(input.builderCandidate !== undefined ? { builderCandidate: input.builderCandidate } : {}),
      ...(input.reviewerCandidate !== undefined
        ? { reviewerCandidate: input.reviewerCandidate }
        : {}),
    });

    const payload = encodeUnknownJson({
      ...(input.taskId !== undefined ? { task_id: input.taskId } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
      role: input.role ?? "agent",
      ...(input.workingDir !== undefined ? { working_dir: input.workingDir } : {}),
      ...(input.systemPrompt !== undefined ? { system_prompt: input.systemPrompt } : {}),
    });

    const res = yield* engine.runtimeCommand({
      sessionId: input.coordinatorSessionId,
      command: "swarm",
      args: ["spawn", payload],
    });

    const workerSessionId = readOptionalString(res.data.worker_session_id);
    if (workerSessionId === undefined) {
      return yield* Effect.fail(
        new NativeEngineError("protocol_error", "swarm spawn reply missing worker_session_id"),
      );
    }

    if (input.taskId !== undefined) {
      updateNativeEngineSwarmNode({
        taskId: input.taskId,
        status: "in_progress",
        assignedTo: workerSessionId,
      });
    }

    return {
      workerSessionId,
      parentSessionId: readOptionalString(res.data.parent_session_id),
      agentLabel: readOptionalString(res.data.agent_label) ?? "",
      taskId: readOptionalString(res.data.task_id),
      swarmStatus: readOptionalString(res.data.swarm_status) ?? "ready",
      activeWorkerCount: Number(res.data.active_worker_count ?? 0),
    };
  },
);

export const completeSwarmTask = Effect.fn("NativeEngineSwarmCoordinator.completeSwarmTask")(
  function* (input: CompleteSwarmTaskInput) {
    const engine = yield* NativeEngineService;
    const payload = encodeUnknownJson({
      task_id: input.taskId,
      status: input.status ?? "completed",
      ...(input.tldr !== undefined ? { tldr: input.tldr } : {}),
      ...(input.report !== undefined ? { report: input.report } : {}),
    });
    const res = yield* engine.runtimeCommand({
      sessionId: input.coordinatorSessionId,
      command: "swarm",
      args: ["complete", payload],
    });
    const taskId = readOptionalString(res.data.task_id) ?? input.taskId;
    const status = readOptionalString(res.data.status) ?? input.status ?? "completed";
    const workerSessionId = readOptionalString(res.data.worker_session_id);
    updateNativeEngineSwarmNode({
      taskId,
      status,
      ...(workerSessionId !== undefined ? { assignedTo: workerSessionId } : {}),
    });
    return {
      taskId,
      status,
      workerSessionId,
      dispatchableIds: readStringArray(res.data.dispatchable_ids),
      conflictDeferredIds: readStringArray(res.data.conflict_deferred_ids),
    };
  },
);

function isLocalOrLanUrl(rawUrl: string): boolean {
  if (isLocalhostEndpointUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host.endsWith(".local")) return true;
    const parts = host.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const [a, b] = parts as [number, number, number, number];
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
    }
    if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return true;
  } catch {
    return false;
  }
  return false;
}

export const selectAuthorizedFailoverRoute = Effect.fn(
  "NativeEngineSwarmCoordinator.selectAuthorizedFailoverRoute",
)(function* (input: SelectFailoverRouteInput) {
  const engine = yield* NativeEngineService;
  const registry = input.registry ?? sharedModelRouteRegistry;
  const payload = encodeUnknownJson({
    error_message: input.errorMessage,
    current_model: input.currentModel,
    current_provider: input.currentProvider,
    current_api_method: input.currentApiMethod,
    ...(input.retryAfterHeader !== undefined ? { retry_after_header: input.retryAfterHeader } : {}),
    ...(input.retryAfterBody !== undefined ? { retry_after_body: input.retryAfterBody } : {}),
    pool_members: input.poolMembers ?? [],
    candidates: input.candidates.map((c) => ({
      route_id: c.routeId,
      model: c.model,
      provider: c.provider,
      api_method: c.apiMethod,
      available: c.available,
      detail: c.detail ?? "",
    })),
  });

  const advisoryRes = yield* engine.runtimeCommand({
    sessionId: input.sessionId,
    command: "swarm",
    args: ["failover_recommend", payload],
  });

  const rankedRouteIds = readStringArray(advisoryRes.data.ranked_route_ids);
  const advisoryDecision = readOptionalString(advisoryRes.data.decision) ?? "none";
  const credentialFailure = advisoryRes.data.credential_failure === true;
  const retryAfterSecs =
    typeof advisoryRes.data.retry_after_secs === "number"
      ? advisoryRes.data.retry_after_secs
      : undefined;

  const candidateById = new Map(input.candidates.map((c) => [c.routeId, c]));
  const refusedCandidates: Array<{ readonly routeId: string; readonly reason: string }> = [];
  const currentIsLocalOrLan =
    input.currentLocality === "local" ||
    input.currentLocality === "lan" ||
    (input.currentEndpointUrl !== undefined && isLocalOrLanUrl(input.currentEndpointUrl));

  for (const routeId of rankedRouteIds) {
    const candidate = candidateById.get(routeId);
    if (!candidate) {
      refusedCandidates.push({ routeId, reason: `Unknown candidate routeId: ${routeId}` });
      continue;
    }
    const registeredRoute = registry.get(candidate.routeId);
    const candidateUrl =
      typeof candidate.providerConfig?.baseUrl === "string"
        ? candidate.providerConfig.baseUrl
        : typeof candidate.providerConfig?.openaiCompatibleBaseUrl === "string"
          ? candidate.providerConfig.openaiCompatibleBaseUrl
          : undefined;
    const candidateLocality: RouteLocality =
      candidate.locality ??
      registeredRoute?.probe.locality ??
      (candidateUrl !== undefined && isLocalOrLanUrl(candidateUrl) ? "local" : "remote");
    if (
      currentIsLocalOrLan &&
      input.allowRemoteFallback !== true &&
      candidateLocality === "remote"
    ) {
      refusedCandidates.push({
        routeId: candidate.routeId,
        reason:
          "LOCAL_FIRST_NO_REMOTE_FALLBACK: local/LAN route cannot silently fail over to remote route unless allowRemoteFallback=true",
      });
      continue;
    }
    const effectiveAccountRef = candidate.accountRef ?? input.accountRef;
    const authResult = yield* Effect.result(
      authorizeExactRouteBeforeGateway(registry, {
        driverKind: candidate.driverKind,
        providerInstanceId: candidate.routeId,
        routeIdOverride: candidate.routeId,
        modelId: candidate.model,
        ...(candidate.providerConfig !== undefined
          ? { providerConfig: candidate.providerConfig }
          : {}),
        ...(candidate.localSessionToken !== undefined
          ? { localSessionToken: candidate.localSessionToken }
          : {}),
        ...(input.callerDataClass !== undefined ? { callerDataClass: input.callerDataClass } : {}),
        ...(input.requiredCapabilities !== undefined
          ? { requiredCapabilities: input.requiredCapabilities }
          : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(effectiveAccountRef !== undefined ? { accountRef: effectiveAccountRef } : {}),
        ...(input.builderCandidate !== undefined
          ? { builderCandidate: input.builderCandidate }
          : {}),
        ...(input.reviewerCandidate !== undefined
          ? { reviewerCandidate: input.reviewerCandidate }
          : {}),
      }),
    );
    if (authResult._tag === "Success") {
      return {
        selectedRouteId: candidate.routeId,
        selectedCandidate: candidate,
        advisoryDecision,
        credentialFailure,
        retryAfterSecs,
        rankedRouteIds,
        refusedCandidates,
      };
    }
    refusedCandidates.push({
      routeId: candidate.routeId,
      reason: authResult.failure.reason,
    });
  }

  return yield* new ModelRouteAuthorizationError({
    routeId: rankedRouteIds[0] ?? "none",
    dataClass: input.callerDataClass ?? "private-code",
    reason:
      refusedCandidates.length > 0
        ? `ALL_FAILOVER_CANDIDATES_REFUSED: ${refusedCandidates.map((r) => `${r.routeId} (${r.reason})`).join("; ")}`
        : "ALL_FAILOVER_CANDIDATES_REFUSED: zero eligible fallback candidates returned",
  });
});
