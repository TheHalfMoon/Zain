import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CoreApprovalChallengeBundleSchema,
  CoreApprovalPrepareRequestSchema,
  CoreApprovalStatusSchema,
  CoreApprovalSubmitRequestSchema,
  CoreApprovalSubmitResultSchema,
  CoreGrantListRequestSchema,
  CoreGrantListResponseSchema,
  CoreGrantRevokeRequestSchema,
  CoreGrantRevokeResultSchema,
  CoreInboxSnapshotRequestSchema,
  CoreInboxSnapshotSchema,
  CoreModeSetRequestSchema,
  CoreModeStatusSchema,
  LedgerAnchorRequestSchema,
  LedgerAnchorResultSchema,
  LedgerVerifyReportSchema,
  LedgerVerifyRequestSchema,
  PlanSessionCloseRequestSchema,
  PlanSessionInvalidateRequestSchema,
  PlanSessionOpenRequestSchema,
  PlanSessionResponseSchema,
  R1BoundedClaimsStatementSchema,
  computePlanEnforcementDisplay,
  derivePlanCoverageForProvider,
  type PlanEnforcementCoverage,
  RolePinListRequestSchema,
  RolePinListResultSchema,
  RolePinSetInputSchema,
  RolePinSetResultSchema,
  RolePinVerifyInputSchema,
  RolePinVerifyResultSchema,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { CoreBridgeError, type CoreBridgeFailureReason } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { requestUrl } from "../requestUrl.ts";
import { propagateFencingEpochBump, propagateGrantRevocation } from "./GrantLifecycle.ts";
import { assertPlanWorkerEligible, isPlanWorkerRefusedError } from "./PlanModeEnforcement.ts";
import { ProviderApprovalMediationBypassService } from "./ProviderApprovalMediation.ts";
import {
  buildLiveR1BoundedClaims,
  R1QualificationManifestOverride,
} from "./R1QualificationManifest.ts";

const ApprovalErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
  }),
});

class ApprovalDisplayTextForbiddenError extends Schema.TaggedError<ApprovalDisplayTextForbiddenError>()(
  "ApprovalDisplayTextForbiddenError",
  {
    message: Schema.String,
  },
) {}

const decodeRawJsonObject = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePreparePayload = Schema.decodeUnknownEffect(CoreApprovalPrepareRequestSchema);
const decodeSubmitPayload = Schema.decodeUnknownEffect(CoreApprovalSubmitRequestSchema);
const decodeCoreModeSetJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CoreModeSetRequestSchema),
);
const decodeInboxRequest = Schema.decodeUnknownEffect(CoreInboxSnapshotRequestSchema);
const decodeGrantListRequest = Schema.decodeUnknownEffect(CoreGrantListRequestSchema);
const decodeGrantRevokeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CoreGrantRevokeRequestSchema),
);
const decodeLedgerVerifyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LedgerVerifyRequestSchema),
);
const decodeLedgerAnchorJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LedgerAnchorRequestSchema),
);
const decodeRolePinListRequest = Schema.decodeUnknownEffect(RolePinListRequestSchema);
const decodeRolePinSetJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RolePinSetInputSchema),
);
const decodeRolePinVerifyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RolePinVerifyInputSchema),
);
const decodePlanOpenJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PlanSessionOpenRequestSchema),
);
const decodePlanInvalidateJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PlanSessionInvalidateRequestSchema),
);
const decodePlanCloseJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PlanSessionCloseRequestSchema),
);
const decodePlanStatusQuery = Schema.decodeUnknownEffect(
  Schema.Struct({
    projectId: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
    sessionId: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String),
  }),
);

const encodeStatus = Schema.encodeSync(Schema.fromJsonString(CoreApprovalStatusSchema));
const encodeChallengeBundle = Schema.encodeSync(
  Schema.fromJsonString(CoreApprovalChallengeBundleSchema),
);
const encodeSubmitResult = Schema.encodeSync(Schema.fromJsonString(CoreApprovalSubmitResultSchema));
const encodeGrantListResponse = Schema.encodeSync(
  Schema.fromJsonString(CoreGrantListResponseSchema),
);
const encodeGrantRevokeResult = Schema.encodeSync(
  Schema.fromJsonString(CoreGrantRevokeResultSchema),
);
const encodeCoreModeStatus = Schema.encodeSync(Schema.fromJsonString(CoreModeStatusSchema));
const encodeInboxSnapshot = Schema.encodeSync(Schema.fromJsonString(CoreInboxSnapshotSchema));
const encodeBoundedClaimsStatement = Schema.encodeSync(
  Schema.fromJsonString(R1BoundedClaimsStatementSchema),
);
const encodeLedgerVerifyReport = Schema.encodeSync(Schema.fromJsonString(LedgerVerifyReportSchema));
const encodeLedgerAnchorResult = Schema.encodeSync(Schema.fromJsonString(LedgerAnchorResultSchema));
const encodeRolePinSetResult = Schema.encodeSync(Schema.fromJsonString(RolePinSetResultSchema));
const encodeRolePinListResult = Schema.encodeSync(Schema.fromJsonString(RolePinListResultSchema));
const encodeRolePinVerifyResult = Schema.encodeSync(
  Schema.fromJsonString(RolePinVerifyResultSchema),
);
const encodePlanSessionResponse = Schema.encodeSync(
  Schema.fromJsonString(PlanSessionResponseSchema),
);
const encodeErrorResponse = Schema.encodeSync(Schema.fromJsonString(ApprovalErrorResponseSchema));

const CORE_BRIDGE_HTTP_STATUS: Readonly<Record<CoreBridgeFailureReason, number>> = {
  core_missing: 503,
  core_not_file: 503,
  spawn_failed: 503,
  ipc_disconnected: 503,
  timeout: 504,
  malformed_response: 502,
  unexpected_response: 502,
  unsupported_protocol: 400,
  unauthorized_operation: 400,
  missing_epoch: 400,
  chunk_error: 400,
  stale_epoch: 409,
  operation_conflict: 409,
  invalid_grant: 403,
  invalid_dispatch: 403,
  policy_denied: 403,
  secret_boundary: 403,
  ledger_error: 500,
  invalid_input: 400,
};

const jsonResponse = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "application/json",
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });

const errorJsonResponse = (code: string, message: string, status: number) =>
  jsonResponse(
    encodeErrorResponse({
      error: {
        code,
        message,
      },
    }),
    status,
  );

const mapRouteFailure = (error: unknown) => {
  if (error instanceof CoreBridgeError) {
    const status = CORE_BRIDGE_HTTP_STATUS[error.reason] ?? 400;
    return Effect.succeed(errorJsonResponse(error.reason, error.message, status));
  }
  if (isPlanWorkerRefusedError(error)) {
    return Effect.succeed(errorJsonResponse("plan_worker_refused", error.message, 403));
  }
  const message = error instanceof Error ? error.message : String(error);
  return Effect.succeed(errorJsonResponse("invalid_request", message, 400));
};

const makeApprovalRoute = Effect.fn("CoreApprovalHttp.makeApprovalRoute")(
  function* <E, R>(
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
    work: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    yield* authenticateRawRouteWithScope(scope);
    return yield* work.pipe(Effect.catch(mapRouteFailure));
  },
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

const readValidatedObjectNoDisplayText = Effect.fn("CoreApprovalHttp.readValidatedObject")(
  function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const bodyText = yield* request.text;
    const raw = yield* decodeRawJsonObject(bodyText);
    if ("display_text" in raw || "displayText" in raw) {
      return yield* new ApprovalDisplayTextForbiddenError({
        message:
          "Untrusted callers cannot supply display_text (`APR-01`); text is rendered strictly by Core",
      });
    }
    return raw;
  },
);

export const layerApprovalStatusRoute = HttpRouter.add(
  "GET",
  "/api/core/approval/status",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const bridge = yield* CoreBridgeService;
      const status = yield* bridge.approvalStatus;
      return jsonResponse(encodeStatus(status));
    }),
  ),
);

export const layerApprovalPrepareRoute = HttpRouter.add(
  "POST",
  "/api/core/approval/prepare",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const raw = yield* readValidatedObjectNoDisplayText();
      const input = yield* decodePreparePayload(raw);
      const bridge = yield* CoreBridgeService;
      const bundle = yield* bridge.prepareApproval(input);
      return jsonResponse(encodeChallengeBundle(bundle));
    }),
  ),
);

export const layerApprovalSubmitRoute = HttpRouter.add(
  "POST",
  "/api/core/approval/submit",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const raw = yield* readValidatedObjectNoDisplayText();
      const input = yield* decodeSubmitPayload(raw);
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.submitApproval(input);
      if (
        result.newFencingEpoch !== undefined ||
        input.op === "recover" ||
        input.op === "credential_remove" ||
        input.op === "credential_replace"
      ) {
        const maybeSessionManager = yield* Effect.serviceOption(ProviderSessionManagerV2);
        const maybeBypass = yield* Effect.serviceOption(ProviderApprovalMediationBypassService);
        yield* propagateFencingEpochBump({
          newFencingEpoch: result.newFencingEpoch ?? 0,
          reason: `approval.${input.op}`,
          ...(Option.isSome(maybeSessionManager)
            ? {
                releaseManagerSessions: (req) =>
                  maybeSessionManager.value
                    .releaseMatchingSessions(req)
                    .pipe(Effect.orElseSucceed(() => [])),
              }
            : {}),
          ...(Option.isSome(maybeBypass) && maybeBypass.value.skipEpochSessionRestart === true
            ? { bypassSkipSessionRestart: true }
            : {}),
        });
      }
      return jsonResponse(encodeSubmitResult(result));
    }),
  ),
);

export const layerCoreModeGetRoute = HttpRouter.add(
  "GET",
  "/api/core/mode",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const bridge = yield* CoreBridgeService;
      const status = yield* bridge.getCoreMode;
      return jsonResponse(encodeCoreModeStatus(status));
    }),
  ),
);

export const layerCoreModeSetRoute = HttpRouter.add(
  "POST",
  "/api/core/mode",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodeCoreModeSetJson(bodyText);
      const bridge = yield* CoreBridgeService;
      const status = yield* bridge.setCoreMode(input);
      return jsonResponse(encodeCoreModeStatus(status));
    }),
  ),
);

const readInboxSnapshotRequest = Effect.fn("CoreApprovalHttp.readInboxSnapshotRequest")(function* (
  defaultLimit?: number,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const parsedUrl = requestUrl(request);
  const searchParams = Option.isSome(parsedUrl)
    ? parsedUrl.value.searchParams
    : new URLSearchParams();
  const rawProjectId = searchParams.get("projectId");
  const rawRepoPath = searchParams.get("repoPath");
  const rawAllowedSigners = searchParams.get("allowedSignersPath");
  const rawLimit = searchParams.get("limit");
  const parsedLimit =
    rawLimit !== null && rawLimit.trim().length > 0 ? Number(rawLimit) : defaultLimit;
  return yield* decodeInboxRequest({
    ...(rawProjectId !== null && rawProjectId.trim().length > 0
      ? { projectId: rawProjectId.trim() }
      : {}),
    ...(rawRepoPath !== null && rawRepoPath.trim().length > 0
      ? { repoPath: rawRepoPath.trim() }
      : {}),
    ...(rawAllowedSigners !== null && rawAllowedSigners.trim().length > 0
      ? { allowedSignersPath: rawAllowedSigners.trim() }
      : {}),
    ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
  });
});

export const layerCoreInboxGetRoute = HttpRouter.add(
  "GET",
  "/api/core/inbox",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const queryPayload = yield* readInboxSnapshotRequest();
      const bridge = yield* CoreBridgeService;
      const snapshot = yield* bridge.inboxSnapshot(queryPayload);
      const maybeOverride = yield* Effect.serviceOption(R1QualificationManifestOverride);
      const boundedClaims = buildLiveR1BoundedClaims(
        snapshot.trustIndicator,
        Option.getOrUndefined(maybeOverride),
      );
      return jsonResponse(
        encodeInboxSnapshot({
          ...snapshot,
          trustIndicator: {
            ...snapshot.trustIndicator,
            boundedClaims,
          },
        }),
      );
    }),
  ),
);

export const layerCoreBoundedClaimsGetRoute = HttpRouter.add(
  "GET",
  "/api/core/bounded-claims",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const queryPayload = yield* readInboxSnapshotRequest(1);
      const bridge = yield* CoreBridgeService;
      const snapshot = yield* bridge.inboxSnapshot(queryPayload);
      const maybeOverride = yield* Effect.serviceOption(R1QualificationManifestOverride);
      const boundedClaims = buildLiveR1BoundedClaims(
        snapshot.trustIndicator,
        Option.getOrUndefined(maybeOverride),
      );
      return jsonResponse(encodeBoundedClaimsStatement(boundedClaims));
    }),
  ),
);

export const layerLedgerVerifyRoute = HttpRouter.add(
  "POST",
  "/api/core/ledger/verify",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = bodyText.trim().length > 0 ? yield* decodeLedgerVerifyJson(bodyText) : {};
      const bridge = yield* CoreBridgeService;
      const report = yield* bridge.verifyLedgerWithAnchors(input);
      return jsonResponse(encodeLedgerVerifyReport(report));
    }),
  ),
);

export const layerLedgerAnchorRoute = HttpRouter.add(
  "POST",
  "/api/core/ledger/anchor",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodeLedgerAnchorJson(bodyText);
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.anchorLedger(input);
      return jsonResponse(encodeLedgerAnchorResult(result));
    }),
  ),
);

export const layerGrantsListRoute = HttpRouter.add(
  "GET",
  "/api/core/grants",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const parsedUrl = requestUrl(request);
      const searchParams = Option.isSome(parsedUrl)
        ? parsedUrl.value.searchParams
        : new URLSearchParams();
      const rawProjectId = searchParams.get("projectId");
      const rawScope = searchParams.get("scope");
      const rawIncludeRevoked = searchParams.get("includeRevoked");
      const queryPayload = yield* decodeGrantListRequest({
        ...(rawProjectId !== null && rawProjectId.trim().length > 0
          ? { projectId: rawProjectId.trim() }
          : {}),
        ...(rawScope !== null && rawScope.trim().length > 0 ? { scope: rawScope.trim() } : {}),
        ...(rawIncludeRevoked === "true"
          ? { includeRevoked: true }
          : rawIncludeRevoked === "false"
            ? { includeRevoked: false }
            : {}),
      });
      const bridge = yield* CoreBridgeService;
      const response = yield* bridge.listGrants(queryPayload);
      return jsonResponse(encodeGrantListResponse(response));
    }),
  ),
);

export const layerGrantsRevokeRoute = HttpRouter.add(
  "POST",
  "/api/core/grants/revoke",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = bodyText.trim().length > 0 ? yield* decodeGrantRevokeJson(bodyText) : {};
      const bridge = yield* CoreBridgeService;
      const revoked = yield* bridge.revokeGrant(input);
      const maybeSessionManager = yield* Effect.serviceOption(ProviderSessionManagerV2);
      const maybeBypass = yield* Effect.serviceOption(ProviderApprovalMediationBypassService);
      const restartedSessionIds = yield* propagateGrantRevocation({
        revokedGrants: revoked.revokedGrants,
        ...(Option.isSome(maybeSessionManager)
          ? {
              releaseManagerSessions: (req) =>
                maybeSessionManager.value
                  .releaseMatchingSessions(req)
                  .pipe(Effect.orElseSucceed(() => [])),
            }
          : {}),
        ...(Option.isSome(maybeBypass) && maybeBypass.value.skipRevocationPropagation === true
          ? { bypassSkipPropagation: true }
          : {}),
      });
      return jsonResponse(
        encodeGrantRevokeResult({
          ...revoked,
          restartedSessionIds,
        }),
      );
    }),
  ),
);

export const layerRolePinsListRoute = HttpRouter.add(
  "GET",
  "/api/core/role-pins",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const parsedUrl = requestUrl(request);
      const searchParams = Option.isSome(parsedUrl)
        ? parsedUrl.value.searchParams
        : new URLSearchParams();
      const rawProjectId = searchParams.get("projectId");
      const queryPayload = yield* decodeRolePinListRequest({
        projectId: rawProjectId !== null ? rawProjectId.trim() : "",
      });
      const bridge = yield* CoreBridgeService;
      const response = yield* bridge.listRolePins(queryPayload);
      return jsonResponse(encodeRolePinListResult(response));
    }),
  ),
);

export const layerRolePinsSetRoute = HttpRouter.add(
  "POST",
  "/api/core/role-pins",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodeRolePinSetJson(bodyText);
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.setRolePin(input);
      return jsonResponse(encodeRolePinSetResult(result));
    }),
  ),
);

export const layerRolePinsVerifyRoute = HttpRouter.add(
  "POST",
  "/api/core/role-pins/verify",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodeRolePinVerifyJson(bodyText);
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.verifyRoleIndependence(input);
      return jsonResponse(encodeRolePinVerifyResult(result));
    }),
  ),
);

const withPlanDisplay = (result: typeof PlanSessionResponseSchema.Type) =>
  result.session === undefined
    ? result
    : {
        ...result,
        enforcementDisplay: computePlanEnforcementDisplay({
          state: result.session.state,
          coreMediated: true,
          coverageStatus: result.session.coverageStatus,
          ...(result.session.violationReason === undefined
            ? {}
            : { violationReason: result.session.violationReason }),
          violatedPaths: result.session.violatedPaths,
        }),
      };

export const layerPlanSessionOpenRoute = HttpRouter.add(
  "POST",
  "/api/core/plan/open",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodePlanOpenJson(bodyText);
      if (input.providerKind !== undefined || input.executionTransport !== undefined) {
        yield* assertPlanWorkerEligible({
          providerKind: input.providerKind ?? "unknown",
          executionTransport: input.executionTransport,
        });
      }
      const derivedCoverage: PlanEnforcementCoverage =
        input.providerKind !== undefined
          ? derivePlanCoverageForProvider(input.providerKind, input.executionTransport)
          : "UNKNOWN";
      const clampedCoverage: PlanEnforcementCoverage =
        input.coverageStatus === "UNKNOWN" ? "UNKNOWN" : derivedCoverage;
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.openPlanSession({
        ...input,
        coverageStatus: clampedCoverage,
      });
      return jsonResponse(encodePlanSessionResponse(withPlanDisplay(result)));
    }),
  ),
);

export const layerPlanSessionStatusRoute = HttpRouter.add(
  "GET",
  "/api/core/plan/status",
  makeApprovalRoute(
    AuthOrchestrationReadScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const parsedUrl = requestUrl(request);
      const searchParams = Option.isSome(parsedUrl)
        ? parsedUrl.value.searchParams
        : new URLSearchParams();
      const rawProjectId = searchParams.get("projectId");
      const rawSessionId = searchParams.get("sessionId");
      const rawThreadId = searchParams.get("threadId");
      const queryPayload = yield* decodePlanStatusQuery({
        projectId: rawProjectId !== null ? rawProjectId.trim() : "",
        ...(rawSessionId !== null && rawSessionId.trim().length > 0
          ? { sessionId: rawSessionId.trim() }
          : {}),
        ...(rawThreadId !== null && rawThreadId.trim().length > 0
          ? { threadId: rawThreadId.trim() }
          : {}),
      });
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.getPlanSession(queryPayload);
      return jsonResponse(encodePlanSessionResponse(withPlanDisplay(result)));
    }),
  ),
);

export const layerPlanSessionInvalidateRoute = HttpRouter.add(
  "POST",
  "/api/core/plan/invalidate",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodePlanInvalidateJson(bodyText);
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.invalidatePlanSession(input);
      return jsonResponse(encodePlanSessionResponse(withPlanDisplay(result)));
    }),
  ),
);

export const layerPlanSessionCloseRoute = HttpRouter.add(
  "POST",
  "/api/core/plan/close",
  makeApprovalRoute(
    AuthOrchestrationOperateScope,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const bodyText = yield* request.text;
      const input = yield* decodePlanCloseJson(bodyText);
      const bridge = yield* CoreBridgeService;
      const result = yield* bridge.closePlanSession(input);
      return jsonResponse(encodePlanSessionResponse(withPlanDisplay(result)));
    }),
  ),
);

export const layer = Layer.mergeAll(
  layerApprovalStatusRoute,
  layerApprovalPrepareRoute,
  layerApprovalSubmitRoute,
  layerCoreModeGetRoute,
  layerCoreModeSetRoute,
  layerCoreInboxGetRoute,
  layerCoreBoundedClaimsGetRoute,
  layerLedgerVerifyRoute,
  layerLedgerAnchorRoute,
  layerGrantsListRoute,
  layerGrantsRevokeRoute,
  layerRolePinsListRoute,
  layerRolePinsSetRoute,
  layerRolePinsVerifyRoute,
  layerPlanSessionOpenRoute,
  layerPlanSessionStatusRoute,
  layerPlanSessionInvalidateRoute,
  layerPlanSessionCloseRoute,
);
