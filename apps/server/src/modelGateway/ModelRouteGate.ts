/**
 * Z-11: pre-session / pre-turn route authorization.
 * Classifies project data (floor private-code) and refuses unauthorized routes before network.
 */

import type { ModelRoleKind } from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import {
  canonicalizeModelSlugTs,
  enforceReviewerBuilderIndependence,
  Pol03ViolationError,
  RoleRoutePinningBypassService,
  type RoleRouteCandidate,
} from "./RoleRoutePinning.ts";

const isPol03ViolationError = Schema.is(Pol03ViolationError);

import {
  sharedModelRouteBudgetTracker,
  defaultBudgetFields,
  type ModelRouteBudgetTracker,
} from "./ModelRouteBudget.ts";
import { probeAndRecordLocalRoute, type CapabilityProbeOptions } from "./CapabilityProbeRunner.ts";
import {
  checkHostedProviderConfigBeforeNetwork,
  isLocalhostEndpointUrl,
  type HostedProviderConfig,
} from "./HostedEffectiveEndpoint.ts";
import {
  bindingPolicyFromLocalRoute,
  checkLocalEndpointBinding,
  DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES,
  findLocalRouteForBaseUrl,
  type LocalListeningProcessResolver,
} from "./LocalEndpointBinding.ts";
import {
  authorizeRoute,
  isKnownDataClass,
  ModelRouteRegistry,
  raiseDataClass,
  selectBestRoute,
  unprobedResult,
  type AllowableDataClass,
  type HostedAgentRoute,
  type LocalOpenAiCompatibleRoute,
  type ModelRouteRecord,
  type RouteSelectionRequest,
  type RouteSelectionResult,
  type TaskCapabilityNeed,
} from "./ModelRouteRegistry.ts";

/**
 * Process-wide registry shared by turn-start auth and Settings listRoutes.
 * Hydrated from `<stateDir>/model-routes.json` at server startup (see ModelRoutePersistence).
 */
export const sharedModelRouteRegistry = new ModelRouteRegistry();

/** Workspace content is at least private-code (06-MODELS §2). */
export const PROJECT_DATA_CLASS_FLOOR: AllowableDataClass = "private-code";

export class ModelRouteAuthorizationError extends Schema.TaggedError<ModelRouteAuthorizationError>()(
  "ModelRouteAuthorizationError",
  {
    routeId: Schema.String,
    dataClass: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const isModelRouteAuthorizationError = Schema.is(ModelRouteAuthorizationError);

/**
 * Server-side classification: floor is private-code; callers may only raise.
 * Unknown input fails closed as secrets-equivalent refusal via authorizeRoute.
 */
export function classifyProjectDataClass(callerClass: string = PROJECT_DATA_CLASS_FLOOR): string {
  const raised = raiseDataClass(PROJECT_DATA_CLASS_FLOOR, callerClass);
  return raised ?? callerClass;
}

export function hostedRouteId(driverKind: string): string {
  return `hosted:${driverKind}`;
}

/**
 * Transitional provisional route for built-in hosted drivers until founder-configured
 * registry entries and probes land. Allows private-code so daily-driver agents keep working;
 * newly added remotes should be registered explicitly (default public-only per 06-MODELS).
 */
export function provisionalHostedRoute(driverKind: string): HostedAgentRoute {
  return {
    id: hostedRouteId(driverKind),
    kind: "hosted_agent",
    label: driverKind,
    driverKind,
    effectiveBaseUrl: null,
    data_classes_allowed: ["public", "private-plan", "private-code"],
    probe: unprobedResult("remote"),
    ...defaultBudgetFields(),
  };
}

/** Sketch local OpenAI-compatible route shown in Settings until founder-configured endpoints land. */
export function provisionalLocalOpenAiCompatibleRoute(): LocalOpenAiCompatibleRoute {
  return {
    id: "local:openai-compatible:default",
    kind: "local_openai_compatible",
    label: "Local OpenAI-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    processImage: null,
    allowedProcessImageNames: [...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES],
    sessionToken: null,
    data_classes_allowed: ["public", "private-plan", "private-code"],
    probe: unprobedResult("local"),
    ...defaultBudgetFields(),
  };
}

export type ListRoutesForDisplayResult = {
  readonly routes: ReadonlyArray<ModelRouteRecord>;
  readonly source: "registry" | "provisional";
};

/**
 * Settings / RPC listing: registered routes when present; otherwise provisional sketches
 * so the UI can show data_classes_allowed and probe status before persistence lands.
 */
export function listRoutesForDisplay(
  registry: ModelRouteRegistry = sharedModelRouteRegistry,
): ListRoutesForDisplayResult {
  const listed = registry.list();
  if (listed.length > 0) {
    return { routes: listed, source: "registry" };
  }
  return {
    routes: [provisionalLocalOpenAiCompatibleRoute(), provisionalHostedRoute("codex")],
    source: "provisional",
  };
}

/** Contract-shaped summary for Settings / modelGateway.listRoutes. */
export function toModelRouteSummary(route: ModelRouteRecord) {
  const base = {
    id: route.id,
    kind: route.kind,
    label: route.label,
    data_classes_allowed: [...route.data_classes_allowed],
    probe: { ...route.probe },
    maxTokensPerSession: route.maxTokensPerSession,
    maxDurationMs: route.maxDurationMs,
  };
  if (route.kind === "local_openai_compatible") {
    return { ...base, baseUrl: route.baseUrl };
  }
  return { ...base, driverKind: route.driverKind };
}

export type ProbeRouteForDisplayOk = {
  readonly ok: true;
  readonly route: ReturnType<typeof toModelRouteSummary>;
};

export type ProbeRouteForDisplayErr = {
  readonly ok: false;
  readonly reason: "unsupported_kind" | "unknown_route";
  readonly message: string;
};

export type ProbeRouteForDisplayResult = ProbeRouteForDisplayOk | ProbeRouteForDisplayErr;

/**
 * Resolve a route for Settings probe: registry first, then provisional sketches.
 * Hosted and unknown routes fail closed without network.
 */
export function resolveRouteForProbe(
  routeId: string,
  registry: ModelRouteRegistry = sharedModelRouteRegistry,
): ModelRouteRecord | null {
  const registered = registry.get(routeId);
  if (registered) return registered;

  const provisionalLocal = provisionalLocalOpenAiCompatibleRoute();
  if (routeId === provisionalLocal.id) return provisionalLocal;

  const provisionalHosted = provisionalHostedRoute("codex");
  if (routeId === provisionalHosted.id) return provisionalHosted;

  return null;
}

/**
 * Settings / RPC probe: local OpenAI-compatible only. Upserts provisional locals into
 * the registry so measured probe fields persist for listRoutes.
 */
export async function probeRouteForDisplay(
  routeId: string,
  options: CapabilityProbeOptions & {
    readonly registry?: ModelRouteRegistry;
  } = {},
): Promise<ProbeRouteForDisplayResult> {
  const registry = options.registry ?? sharedModelRouteRegistry;
  const resolved = resolveRouteForProbe(routeId, registry);
  if (!resolved) {
    return {
      ok: false,
      reason: "unknown_route",
      message: `Unknown model route refused: ${routeId}`,
    };
  }
  if (resolved.kind !== "local_openai_compatible") {
    return {
      ok: false,
      reason: "unsupported_kind",
      message: `Capability probe is only supported for local OpenAI-compatible routes (refused ${routeId}).`,
    };
  }

  if (!registry.get(resolved.id)) {
    registry.upsert(resolved);
  }

  const measured = await probeAndRecordLocalRoute(registry, resolved.id, {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.checkJsonSchema !== undefined ? { checkJsonSchema: options.checkJsonSchema } : {}),
    checkFim: options.checkFim ?? true,
    ...(options.model !== undefined ? { model: options.model } : {}),
  });
  if (!measured) {
    return {
      ok: false,
      reason: "unknown_route",
      message: `Unknown model route refused: ${routeId}`,
    };
  }

  const updated = registry.get(resolved.id);
  if (!updated || updated.kind !== "local_openai_compatible") {
    return {
      ok: false,
      reason: "unknown_route",
      message: `Unknown model route refused: ${routeId}`,
    };
  }
  return { ok: true, route: toModelRouteSummary(updated) };
}

export type AuthorizeBeforeNetworkInput = {
  readonly driverKind: string;
  readonly providerInstanceId: string;
  /** Override project class for tests; production uses private-code floor. */
  readonly callerDataClass?: string;
  readonly requiredCapabilities?: ReadonlyArray<TaskCapabilityNeed>;
  /**
   * Optional hosted provider config (baseURL / provider id) for pre-session
   * effective-endpoint checks. When omitted, only the route record is used.
   */
  readonly providerConfig?: Omit<HostedProviderConfig, "driverKind">;
  /** Injected clock for session duration budget checks (tests). */
  readonly nowMs?: number;
  /**
   * Presented per-session token for a local OpenAI-compatible runtime
   * (header / query equivalent). Optional — process-image allowlist may still pass.
   */
  readonly localSessionToken?: string | null;
  /** Injected localhost listener resolver (tests); production uses Windows netstat. */
  readonly resolveLocalListeningProcess?: LocalListeningProcessResolver;
  /** Optional POL-03 role-pinning metadata (enforced fail-closed when `role === "reviewer"`). */
  readonly role?: ModelRoleKind;
  readonly projectId?: string;
  readonly modelId?: string;
  readonly accountRef?: string;
  /** Optional explicit route ID override (e.g. a pinned custom CodeReview route id). */
  readonly routeIdOverride?: string;
  readonly builderCandidate?: RoleRouteCandidate;
  readonly reviewerCandidate?: RoleRouteCandidate;
};

export interface ModelRouteGateShape {
  readonly authorizeBeforeNetwork: (
    input: AuthorizeBeforeNetworkInput,
  ) => Effect.Effect<void, ModelRouteAuthorizationError>;
}

export class ModelRouteGate extends Context.Service<ModelRouteGate, ModelRouteGateShape>()(
  "zain/modelGateway/ModelRouteGate",
) {}

function resolveRoute(registry: ModelRouteRegistry, driverKind: string): ModelRouteRecord {
  const id = hostedRouteId(driverKind);
  return registry.get(id) ?? provisionalHostedRoute(driverKind);
}

export const authorizeBeforeNetworkWithRegistry = Effect.fn(
  "ModelRouteGate.authorizeBeforeNetworkWithRegistry",
)(function* (
  registry: ModelRouteRegistry,
  input: AuthorizeBeforeNetworkInput,
  budgetTracker: ModelRouteBudgetTracker = sharedModelRouteBudgetTracker,
) {
  const dataClass = classifyProjectDataClass(input.callerDataClass);
  const route = resolveRoute(registry, input.driverKind);
  const trimmedRouteIdOverride = input.routeIdOverride?.trim();
  const overrideRoute =
    trimmedRouteIdOverride && trimmedRouteIdOverride.length > 0
      ? registry.get(trimmedRouteIdOverride)
      : undefined;

  // Z-11: refuse unauthorized hosted effective endpoints / OpenCode relays before network.
  const hostedRouteForEndpoint =
    overrideRoute !== undefined
      ? overrideRoute.kind === "hosted_agent"
        ? overrideRoute
        : null
      : route.kind === "hosted_agent"
        ? route
        : null;
  const endpoint = checkHostedProviderConfigBeforeNetwork(
    {
      driverKind: input.driverKind,
      ...input.providerConfig,
    },
    {
      route: hostedRouteForEndpoint,
      registryRoutes: registry.list(),
    },
  );
  if (!endpoint.ok) {
    const endpointRouteId = (overrideRoute ?? route).id;
    yield* Effect.logWarning("model-gateway.endpoint-refused", {
      routeId: endpointRouteId,
      providerInstanceId: input.providerInstanceId,
      driverKind: input.driverKind,
      dataClass,
      reason: endpoint.reason,
    });
    return yield* new ModelRouteAuthorizationError({
      routeId: endpointRouteId,
      dataClass,
      reason: endpoint.reason,
    });
  }

  // Z-11: localhost OpenAI-compatible listeners must match allowlisted process image
  // (or a per-session token). Spoofed listeners with the wrong image are refused.
  const effectiveUrl = endpoint.effectiveBaseUrl;
  const listedRoutes = registry.list();
  const matchedLocalRoute = effectiveUrl
    ? (findLocalRouteForBaseUrl(effectiveUrl, listedRoutes) ??
      (isLocalhostEndpointUrl(effectiveUrl)
        ? (findLocalRouteForBaseUrl(effectiveUrl, [provisionalLocalOpenAiCompatibleRoute()]) ??
          undefined)
        : undefined))
    : undefined;
  const effectiveAuthRoute = overrideRoute ?? matchedLocalRoute ?? route;
  const effectiveRouteId =
    trimmedRouteIdOverride && trimmedRouteIdOverride.length > 0
      ? trimmedRouteIdOverride
      : (matchedLocalRoute?.id ?? route.id);

  // Enforce data class & required capabilities against the actual resolved route (never provisional fallback when explicit/matched route exists).
  const result = authorizeRoute(effectiveAuthRoute, {
    dataClass,
    requiredCapabilities: input.requiredCapabilities ?? [],
  });
  if (!result.ok) {
    yield* Effect.logWarning("model-gateway.route-refused", {
      routeId: effectiveAuthRoute.id,
      providerInstanceId: input.providerInstanceId,
      driverKind: input.driverKind,
      dataClass,
      reason: result.reason,
    });
    return yield* new ModelRouteAuthorizationError({
      routeId: effectiveAuthRoute.id,
      dataClass,
      reason: result.reason,
    });
  }

  if (effectiveUrl && isLocalhostEndpointUrl(effectiveUrl)) {
    const localRoute =
      (overrideRoute?.kind === "local_openai_compatible" ? overrideRoute : undefined) ??
      matchedLocalRoute ??
      provisionalLocalOpenAiCompatibleRoute();
    const binding = yield* Effect.promise(async () => {
      try {
        return await checkLocalEndpointBinding({
          baseUrl: effectiveUrl,
          policy: bindingPolicyFromLocalRoute(localRoute),
          ...(input.localSessionToken !== undefined
            ? { presentedSessionToken: input.localSessionToken }
            : {}),
          ...(input.resolveLocalListeningProcess !== undefined
            ? { resolveListeningProcess: input.resolveLocalListeningProcess }
            : {}),
        });
      } catch {
        return {
          ok: false as const,
          reason: `Local endpoint binding refused: listener resolution failed for "${effectiveUrl}"`,
        };
      }
    });
    if (!binding.ok) {
      yield* Effect.logWarning("model-gateway.local-endpoint-refused", {
        routeId: localRoute.id,
        providerInstanceId: input.providerInstanceId,
        driverKind: input.driverKind,
        dataClass,
        reason: binding.reason,
      });
      return yield* new ModelRouteAuthorizationError({
        routeId: localRoute.id,
        dataClass,
        reason: binding.reason,
      });
    }
  }

  // Z-11: refuse further turns when the resolved route's session token/time budget is exhausted.
  const budget = budgetTracker.check(effectiveAuthRoute, input.providerInstanceId, input.nowMs);
  if (!budget.ok) {
    yield* Effect.logWarning("model-gateway.budget-exhausted", {
      routeId: effectiveAuthRoute.id,
      providerInstanceId: input.providerInstanceId,
      driverKind: input.driverKind,
      dataClass,
      reason: budget.reason,
    });
    return yield* new ModelRouteAuthorizationError({
      routeId: effectiveAuthRoute.id,
      dataClass,
      reason: budget.reason,
    });
  }

  // V-01 (`POL-03`): per-role pinning & bidirectional reviewer-vs-builder independence.
  if (input.role !== undefined) {
    const maybePol03Bypass = yield* Effect.serviceOption(RoleRoutePinningBypassService);
    if (!Option.isSome(maybePol03Bypass) || maybePol03Bypass.value.skipPol03CheckForTest !== true) {
      const projectId = input.projectId?.trim() ?? "";
      const modelId = input.modelId?.trim() ?? "";
      if (input.role === "reviewer" && (projectId.length === 0 || modelId.length === 0)) {
        return yield* new ModelRouteAuthorizationError({
          routeId: effectiveRouteId,
          dataClass,
          reason:
            "POL03_MISSING_ROLE_CONTEXT: reviewer route authorization requires projectId and modelId",
        });
      }
      if (projectId.length > 0 && modelId.length > 0) {
        const endpointUrl =
          matchedLocalRoute !== undefined
            ? matchedLocalRoute.baseUrl
            : input.providerConfig?.baseUrl;
        const candidate: RoleRouteCandidate = {
          routeId: effectiveRouteId,
          providerFamily: input.driverKind,
          modelId,
          ...(endpointUrl !== undefined && endpointUrl !== null ? { endpointUrl } : {}),
          ...(input.accountRef !== undefined ? { accountRef: input.accountRef } : {}),
        };
        const canonicalCandidateModel = canonicalizeModelSlugTs(modelId);
        const maybeBridge = yield* Effect.serviceOption(CoreBridgeService);
        const bridgeAvailable = Option.isSome(maybeBridge)
          ? yield* maybeBridge.value.isAvailable
          : false;
        if (Option.isSome(maybeBridge) && bridgeAvailable) {
          const pinList = yield* maybeBridge.value.listRolePins({ projectId }).pipe(
            Effect.mapError(
              (err) =>
                new ModelRouteAuthorizationError({
                  routeId: effectiveRouteId,
                  dataClass,
                  reason: `POL03_CORE_ERROR: ${err.message}`,
                }),
            ),
          );
          const selfPin = pinList.pins.find((p) => p.role === input.role);
          if (selfPin !== undefined) {
            if (
              selfPin.routeId.trim().toLowerCase() !== effectiveRouteId.trim().toLowerCase() ||
              selfPin.canonicalModel !== canonicalCandidateModel
            ) {
              return yield* new ModelRouteAuthorizationError({
                routeId: effectiveRouteId,
                dataClass,
                reason: `POL03_ROLE_PIN_MISMATCH: role "${input.role}" is pinned to route "${selfPin.routeId}" (${selfPin.canonicalModel}), refused launch on "${effectiveRouteId}" (${canonicalCandidateModel})`,
              });
            }
          }
          if (input.role === "reviewer") {
            yield* enforceReviewerBuilderIndependence({
              projectId,
              ...(input.builderCandidate !== undefined ? { builder: input.builderCandidate } : {}),
              reviewer: candidate,
            }).pipe(
              Effect.provideService(CoreBridgeService, maybeBridge.value),
              Effect.mapError(
                (err) =>
                  new ModelRouteAuthorizationError({
                    routeId: effectiveRouteId,
                    dataClass,
                    reason: isPol03ViolationError(err)
                      ? `${err.reasonCode}: ${err.message}`
                      : `POL03_CORE_ERROR: ${err.message}`,
                  }),
              ),
            );
          } else if (
            input.role === "builder" &&
            (pinList.pins.some((p) => p.role === "reviewer") ||
              input.reviewerCandidate !== undefined)
          ) {
            yield* enforceReviewerBuilderIndependence({
              projectId,
              builder: candidate,
              ...(input.reviewerCandidate !== undefined
                ? { reviewer: input.reviewerCandidate }
                : {}),
            }).pipe(
              Effect.provideService(CoreBridgeService, maybeBridge.value),
              Effect.mapError(
                (err) =>
                  new ModelRouteAuthorizationError({
                    routeId: effectiveRouteId,
                    dataClass,
                    reason: isPol03ViolationError(err)
                      ? `${err.reasonCode}: ${err.message}`
                      : `POL03_CORE_ERROR: ${err.message}`,
                  }),
              ),
            );
          }
        } else if (input.role === "reviewer") {
          if (input.builderCandidate === undefined) {
            return yield* new ModelRouteAuthorizationError({
              routeId: effectiveRouteId,
              dataClass,
              reason:
                "POL03_MISSING_ROLE_PIN: CoreBridge unavailable and no builderCandidate provided for reviewer verification",
            });
          }
          if (
            effectiveRouteId.trim().toLowerCase() ===
            input.builderCandidate.routeId.trim().toLowerCase()
          ) {
            return yield* new ModelRouteAuthorizationError({
              routeId: effectiveRouteId,
              dataClass,
              reason: `POL03_SAME_ROUTE_ID: reviewer route "${effectiveRouteId}" matches builder route "${input.builderCandidate.routeId}"`,
            });
          }
          const builderCanonical = canonicalizeModelSlugTs(input.builderCandidate.modelId);
          if (canonicalCandidateModel === builderCanonical) {
            return yield* new ModelRouteAuthorizationError({
              routeId: effectiveRouteId,
              dataClass,
              reason: `POL03_SAME_MODEL_ACROSS_ACCOUNTS: reviewer canonical model "${canonicalCandidateModel}" matches builder canonical model "${builderCanonical}"`,
            });
          }
        } else if (input.role === "builder" && input.reviewerCandidate !== undefined) {
          if (
            effectiveRouteId.trim().toLowerCase() ===
            input.reviewerCandidate.routeId.trim().toLowerCase()
          ) {
            return yield* new ModelRouteAuthorizationError({
              routeId: effectiveRouteId,
              dataClass,
              reason: `POL03_SAME_ROUTE_ID: builder route "${effectiveRouteId}" matches reviewer route "${input.reviewerCandidate.routeId}"`,
            });
          }
          const reviewerCanonical = canonicalizeModelSlugTs(input.reviewerCandidate.modelId);
          if (canonicalCandidateModel === reviewerCanonical) {
            return yield* new ModelRouteAuthorizationError({
              routeId: effectiveRouteId,
              dataClass,
              reason: `POL03_SAME_MODEL_ACROSS_ACCOUNTS: builder canonical model "${canonicalCandidateModel}" matches reviewer canonical model "${reviewerCanonical}"`,
            });
          }
        }
      }
    }
  }
});

/**
 * Local-first route selection respecting session token/duration budgets and
 * `LOCAL_FIRST_NO_REMOTE_FALLBACK`.
 */
export function selectAuthorizedRouteWithBudget(
  registry: ModelRouteRegistry,
  request: RouteSelectionRequest & { readonly callerDataClass?: string },
  options: {
    readonly providerInstanceId?: string;
    readonly nowMs?: number;
    readonly budgetTracker?: ModelRouteBudgetTracker;
  } = {},
): RouteSelectionResult {
  if (!isKnownDataClass(request.dataClass)) {
    return {
      ok: false,
      reason: `Unknown data class refused: ${JSON.stringify(request.dataClass)}`,
      blockedRemoteRouteIds: [],
    };
  }
  if (request.dataClass === "secrets") {
    return {
      ok: false,
      reason: "Data class secrets is never allowed on a model route",
      blockedRemoteRouteIds: [],
    };
  }
  if (request.callerDataClass !== undefined) {
    if (!isKnownDataClass(request.callerDataClass)) {
      return {
        ok: false,
        reason: `Unknown caller data class refused: ${JSON.stringify(request.callerDataClass)}`,
        blockedRemoteRouteIds: [],
      };
    }
    if (request.callerDataClass === "secrets") {
      return {
        ok: false,
        reason: "Data class secrets is never allowed on a model route",
        blockedRemoteRouteIds: [],
      };
    }
  }

  const baseRaised = raiseDataClass(PROJECT_DATA_CLASS_FLOOR, request.dataClass);
  const callerRaised =
    baseRaised !== null && baseRaised !== "secrets" && request.callerDataClass !== undefined
      ? raiseDataClass(baseRaised, request.callerDataClass)
      : baseRaised;
  if (callerRaised === null || callerRaised === "secrets") {
    return {
      ok: false,
      reason: "Data class refused before route selection",
      blockedRemoteRouteIds: [],
    };
  }

  const tracker = options.budgetTracker ?? sharedModelRouteBudgetTracker;
  const instanceId = options.providerInstanceId;
  const eligibleByBudget = registry
    .list()
    .filter((route) =>
      instanceId === undefined ? true : tracker.check(route, instanceId, options.nowMs).ok,
    );
  return selectBestRoute(eligibleByBudget, {
    ...request,
    dataClass: callerRaised,
  });
}

/** Production default: shared empty registry + provisional hosted routes (private-code allowed). */
export const layer: Layer.Layer<ModelRouteGate> = layerFromRegistry(sharedModelRouteRegistry);

export function layerFromRegistry(
  registry: ModelRouteRegistry,
  budgetTracker: ModelRouteBudgetTracker = sharedModelRouteBudgetTracker,
): Layer.Layer<ModelRouteGate> {
  return Layer.succeed(
    ModelRouteGate,
    ModelRouteGate.of({
      authorizeBeforeNetwork: Effect.fn("ModelRouteGate.authorizeBeforeNetwork")((input) =>
        authorizeBeforeNetworkWithRegistry(registry, input, budgetTracker),
      ),
    }),
  );
}
