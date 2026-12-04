import * as Schema from "effect/Schema";

/** Probe outcome for a measured capability (Z-11). */
export const ModelRouteProbeOutcome = Schema.Literals(["pass", "fail", "unprobed"]);
export type ModelRouteProbeOutcome = typeof ModelRouteProbeOutcome.Type;

export const ModelRouteLocality = Schema.Literals(["local", "lan", "remote"]);
export type ModelRouteLocality = typeof ModelRouteLocality.Type;

export const ModelRouteAllowableDataClass = Schema.Literals([
  "public",
  "private-plan",
  "private-code",
]);
export type ModelRouteAllowableDataClass = typeof ModelRouteAllowableDataClass.Type;

export const ModelRouteKind = Schema.Literals(["local_openai_compatible", "hosted_agent"]);
export type ModelRouteKind = typeof ModelRouteKind.Type;

export const ModelRouteProbe = Schema.Struct({
  tool_calls: ModelRouteProbeOutcome,
  json_schema: ModelRouteProbeOutcome,
  context_tokens: Schema.NullOr(Schema.Number),
  fim: ModelRouteProbeOutcome,
  latency_p50_ms: Schema.NullOr(Schema.Number),
  locality: ModelRouteLocality,
});
export type ModelRouteProbe = typeof ModelRouteProbe.Type;

/** Settings-facing route summary (founder-visible fields only). */
export const ModelRouteSummary = Schema.Struct({
  id: Schema.String,
  kind: ModelRouteKind,
  label: Schema.String,
  data_classes_allowed: Schema.Array(ModelRouteAllowableDataClass),
  probe: ModelRouteProbe,
  maxTokensPerSession: Schema.optional(Schema.Number),
  maxDurationMs: Schema.optional(Schema.Number),
  baseUrl: Schema.optional(Schema.String),
  driverKind: Schema.optional(Schema.String),
});
export type ModelRouteSummary = typeof ModelRouteSummary.Type;

export const ModelGatewayListRoutesSource = Schema.Literals(["registry", "provisional"]);
export type ModelGatewayListRoutesSource = typeof ModelGatewayListRoutesSource.Type;

export const ModelGatewayListRoutesInput = Schema.Struct({});
export type ModelGatewayListRoutesInput = typeof ModelGatewayListRoutesInput.Type;

export const ModelGatewayListRoutesResult = Schema.Struct({
  routes: Schema.Array(ModelRouteSummary),
  source: ModelGatewayListRoutesSource,
});
export type ModelGatewayListRoutesResult = typeof ModelGatewayListRoutesResult.Type;

export const ModelGatewayProbeRouteInput = Schema.Struct({
  routeId: Schema.String,
});
export type ModelGatewayProbeRouteInput = typeof ModelGatewayProbeRouteInput.Type;

export const ModelGatewayProbeRouteResult = Schema.Struct({
  route: ModelRouteSummary,
});
export type ModelGatewayProbeRouteResult = typeof ModelGatewayProbeRouteResult.Type;

/** Fail-closed probe refusals: hosted / unknown never hit the network. */
export class ModelGatewayProbeRouteError extends Schema.TaggedError<ModelGatewayProbeRouteError>()(
  "ModelGatewayProbeRouteError",
  {
    reason: Schema.Literals(["unsupported_kind", "unknown_route"]),
    routeId: Schema.String,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported_kind":
        return (
          this.detail ??
          `Capability probe is only supported for local OpenAI-compatible routes (refused ${this.routeId}).`
        );
      case "unknown_route":
        return this.detail ?? `Unknown model route refused: ${this.routeId}`;
    }
  }
}

export const ModelRoleKind = Schema.Literals(["builder", "reviewer", "planner", "synthesizer"]);
export type ModelRoleKind = typeof ModelRoleKind.Type;

export const RoleRoutePinSchema = Schema.Struct({
  projectId: Schema.String,
  role: ModelRoleKind,
  routeId: Schema.String,
  providerFamily: Schema.String,
  modelId: Schema.String,
  canonicalModel: Schema.String,
  endpointUrl: Schema.optionalKey(Schema.String),
  accountRef: Schema.optionalKey(Schema.String),
  updatedSeq: Schema.Number,
});
export type RoleRoutePin = typeof RoleRoutePinSchema.Type;

export const RolePinSetInputSchema = Schema.Struct({
  projectId: Schema.String,
  role: ModelRoleKind,
  routeId: Schema.String,
  providerFamily: Schema.String,
  modelId: Schema.String,
  endpointUrl: Schema.optionalKey(Schema.String),
  accountRef: Schema.optionalKey(Schema.String),
});
export type RolePinSetInput = typeof RolePinSetInputSchema.Type;

export const RolePinSetResultSchema = Schema.Struct({
  pin: RoleRoutePinSchema,
  ledgerSeq: Schema.Number,
  ledgerHash: Schema.String,
  fencingEpoch: Schema.Number,
});
export type RolePinSetResult = typeof RolePinSetResultSchema.Type;

export const RolePinListRequestSchema = Schema.Struct({
  projectId: Schema.String,
});
export type RolePinListRequest = typeof RolePinListRequestSchema.Type;

export const RolePinListResultSchema = Schema.Struct({
  projectId: Schema.String,
  pins: Schema.Array(RoleRoutePinSchema),
  fencingEpoch: Schema.Number,
});
export type RolePinListResult = typeof RolePinListResultSchema.Type;

export const RolePinVerifyInputSchema = Schema.Struct({
  projectId: Schema.String,
  builderRouteId: Schema.optionalKey(Schema.String),
  builderProviderFamily: Schema.optionalKey(Schema.String),
  builderModelId: Schema.optionalKey(Schema.String),
  builderEndpointUrl: Schema.optionalKey(Schema.String),
  builderAccountRef: Schema.optionalKey(Schema.String),
  reviewerRouteId: Schema.optionalKey(Schema.String),
  reviewerProviderFamily: Schema.optionalKey(Schema.String),
  reviewerModelId: Schema.optionalKey(Schema.String),
  reviewerEndpointUrl: Schema.optionalKey(Schema.String),
  reviewerAccountRef: Schema.optionalKey(Schema.String),
});
export type RolePinVerifyInput = typeof RolePinVerifyInputSchema.Type;

export const RolePinVerifyResultSchema = Schema.Struct({
  projectId: Schema.String,
  independent: Schema.Boolean,
  reasonCode: Schema.String,
  detail: Schema.String,
  builderPin: Schema.optionalKey(RoleRoutePinSchema),
  reviewerPin: Schema.optionalKey(RoleRoutePinSchema),
  fencingEpoch: Schema.Number,
});
export type RolePinVerifyResult = typeof RolePinVerifyResultSchema.Type;
