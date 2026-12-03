import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CoreApprovalChallengeBundleSchema,
  CoreApprovalPrepareRequestSchema,
  CoreApprovalStatusSchema,
  CoreApprovalSubmitRequestSchema,
  CoreApprovalSubmitResultSchema,
  CoreModeSetRequestSchema,
  CoreModeStatusSchema,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { CoreBridgeError, type CoreBridgeFailureReason } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { authenticateRawRouteWithScope } from "../http.ts";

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

const encodeStatus = Schema.encodeSync(Schema.fromJsonString(CoreApprovalStatusSchema));
const encodeChallengeBundle = Schema.encodeSync(
  Schema.fromJsonString(CoreApprovalChallengeBundleSchema),
);
const encodeSubmitResult = Schema.encodeSync(Schema.fromJsonString(CoreApprovalSubmitResultSchema));
const encodeCoreModeStatus = Schema.encodeSync(Schema.fromJsonString(CoreModeStatusSchema));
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

export const layer = Layer.mergeAll(
  layerApprovalStatusRoute,
  layerApprovalPrepareRoute,
  layerApprovalSubmitRoute,
  layerCoreModeGetRoute,
  layerCoreModeSetRoute,
);
