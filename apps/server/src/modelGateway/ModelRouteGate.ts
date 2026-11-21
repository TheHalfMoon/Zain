/**
 * Z-11: pre-session / pre-turn route authorization.
 * Classifies project data (floor private-code) and refuses unauthorized routes before network.
 */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  authorizeRoute,
  ModelRouteRegistry,
  raiseDataClass,
  unprobedResult,
  type AllowableDataClass,
  type HostedAgentRoute,
  type ModelRouteRecord,
  type TaskCapabilityNeed,
} from "./ModelRouteRegistry.ts";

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
  };
}

export type AuthorizeBeforeNetworkInput = {
  readonly driverKind: string;
  readonly providerInstanceId: string;
  /** Override project class for tests; production uses private-code floor. */
  readonly callerDataClass?: string;
  readonly requiredCapabilities?: ReadonlyArray<TaskCapabilityNeed>;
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
)(function* (registry: ModelRouteRegistry, input: AuthorizeBeforeNetworkInput) {
  const dataClass = classifyProjectDataClass(input.callerDataClass);
  const route = resolveRoute(registry, input.driverKind);
  const result = authorizeRoute(route, {
    dataClass,
    requiredCapabilities: input.requiredCapabilities ?? [],
  });
  if (result.ok) return;
  yield* Effect.logWarning("model-gateway.route-refused", {
    routeId: route.id,
    providerInstanceId: input.providerInstanceId,
    driverKind: input.driverKind,
    dataClass,
    reason: result.reason,
  });
  return yield* new ModelRouteAuthorizationError({
    routeId: route.id,
    dataClass,
    reason: result.reason,
  });
});

/** Production default: empty registry + provisional hosted routes (private-code allowed). */
export const layer: Layer.Layer<ModelRouteGate> = layerFromRegistry(new ModelRouteRegistry());

export function layerFromRegistry(registry: ModelRouteRegistry): Layer.Layer<ModelRouteGate> {
  return Layer.succeed(
    ModelRouteGate,
    ModelRouteGate.of({
      authorizeBeforeNetwork: (input) => authorizeBeforeNetworkWithRegistry(registry, input),
    }),
  );
}
