// @effect-diagnostics preferSchemaOverJson:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CodeReviewDisposeInput,
  CodeReviewDisposeResult,
  CodeReviewGetResult,
  CodeReviewListResult,
  CodeReviewStartInput,
  CodeReviewStartResult,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { authenticateRawRouteWithScope } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import { CodeReviewError, CodeReviewService } from "./CodeReviewService.ts";

const ReviewErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    proposalId: Schema.optionalKey(Schema.String),
    logicalOperationId: Schema.optionalKey(Schema.String),
  }),
});

const decodeStartInputJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeReviewStartInput),
);
const decodeDisposeInputJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeReviewDisposeInput),
);
const encodeStartResult = Schema.encodeSync(Schema.fromJsonString(CodeReviewStartResult));
const encodeGetResult = Schema.encodeSync(Schema.fromJsonString(CodeReviewGetResult));
const encodeListResult = Schema.encodeSync(Schema.fromJsonString(CodeReviewListResult));
const encodeDisposeResult = Schema.encodeSync(Schema.fromJsonString(CodeReviewDisposeResult));
const encodeErrorResponse = Schema.encodeSync(Schema.fromJsonString(ReviewErrorResponseSchema));

const isCodeReviewError = Schema.is(CodeReviewError);

const jsonResponse = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "application/json",
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });

const mapReviewRouteFailure = (error: unknown) => {
  if (isCodeReviewError(error)) {
    return Effect.succeed(
      jsonResponse(
        encodeErrorResponse({
          error: {
            code: error.code,
            message: error.message,
            ...(error.proposalId !== undefined ? { proposalId: error.proposalId } : {}),
            ...(error.logicalOperationId !== undefined
              ? { logicalOperationId: error.logicalOperationId }
              : {}),
          },
        }),
        error.httpStatus ?? 400,
      ),
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return Effect.succeed(
    jsonResponse(
      encodeErrorResponse({
        error: {
          code: "invalid_request",
          message,
        },
      }),
      400,
    ),
  );
};

const makeReviewRoute = Effect.fn("CodeReviewHttp.makeReviewRoute")(
  function* <E, R>(
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
    work: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    yield* authenticateRawRouteWithScope(scope);
    return yield* work.pipe(
      Effect.tapCause((cause) => Effect.logError("CodeReviewHttp.routeFailure", cause)),
      Effect.catch(mapReviewRouteFailure),
    );
  },
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

const parsePathSegment = (pathname: string, prefix: string, suffix = "") =>
  Effect.try({
    try: () => {
      const withoutPrefix = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
      const withoutSuffix =
        suffix.length > 0 && withoutPrefix.endsWith(suffix)
          ? withoutPrefix.slice(0, -suffix.length)
          : withoutPrefix;
      return decodeURIComponent(withoutSuffix.replace(/\/+$/u, ""));
    },
    catch: () =>
      new CodeReviewError({
        code: "INVALID_REQUEST_PATH",
        detail: "Malformed percent-encoding in URL path segment",
        httpStatus: 400,
      }),
  });

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const service = yield* CodeReviewService;

    yield* router.add(
      "POST",
      "/api/review/runs",
      makeReviewRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeStartInputJson(bodyText);
          if (input.builderCandidate !== undefined) {
            return yield* new CodeReviewError({
              code: "INLINE_BUILDER_CANDIDATE_FORBIDDEN",
              detail:
                "HTTP callers cannot supply inline builderCandidate; configure builder role pins in Core.",
              httpStatus: 403,
            });
          }
          const result = yield* service.startReview(input);
          return jsonResponse(encodeStartResult(result), 201);
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/review/runs",
      makeReviewRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const urlOpt = requestUrl(request);
          const searchParams =
            urlOpt._tag === "Some" ? urlOpt.value.searchParams : new URLSearchParams();
          const projectIdRaw = searchParams.get("projectId")?.trim();
          const result = yield* service.listReviews(
            projectIdRaw && projectIdRaw.length > 0 ? projectIdRaw : undefined,
          );
          return jsonResponse(encodeListResult(result));
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/review/runs/:runId",
      makeReviewRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const urlOpt = requestUrl(request);
          const pathname = urlOpt._tag === "Some" ? urlOpt.value.pathname : "";
          const runId = yield* parsePathSegment(pathname, "/api/review/runs/");
          const result = yield* service.getReview(runId);
          return jsonResponse(encodeGetResult(result));
        }),
      ),
    );

    yield* router.add(
      "GET",
      "/api/review/runs/:runId/sarif",
      makeReviewRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const urlOpt = requestUrl(request);
          const pathname = urlOpt._tag === "Some" ? urlOpt.value.pathname : "";
          const runId = yield* parsePathSegment(pathname, "/api/review/runs/", "/sarif");
          const sarif = yield* service.exportSarif(runId);
          return jsonResponse(JSON.stringify(sarif));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/review/findings/:findingId/dispose",
      makeReviewRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const urlOpt = requestUrl(request);
          const pathname = urlOpt._tag === "Some" ? urlOpt.value.pathname : "";
          const findingId = yield* parsePathSegment(pathname, "/api/review/findings/", "/dispose");
          const bodyText = yield* request.text;
          const input = yield* decodeDisposeInputJson(bodyText);
          // Enforce server-side human actor provenance for HTTP callers ([P3]-4).
          const result = yield* service.disposeFinding(findingId, {
            state: input.state,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
            actor: { kind: "user" },
          });
          return jsonResponse(encodeDisposeResult(result));
        }),
      ),
    );
  }),
);
