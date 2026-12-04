// @effect-diagnostics preferSchemaOverJson:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EditorCompletionStatusResult,
  EditorFimCompletionInput,
  EditorFimCompletionResult,
  EditorInlineEditInput,
  EditorInlineEditResult,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { authenticateRawRouteWithScope } from "../http.ts";
import {
  EditorCompletionError,
  LocalEditorCompletionService,
} from "./LocalEditorCompletionService.ts";

const EditorCompletionErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    routeId: Schema.optionalKey(Schema.String),
  }),
});

const decodeFimInputJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EditorFimCompletionInput),
);
const decodeInlineEditInputJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EditorInlineEditInput),
);
const encodeFimResult = Schema.encodeSync(Schema.fromJsonString(EditorFimCompletionResult));
const encodeInlineEditResult = Schema.encodeSync(Schema.fromJsonString(EditorInlineEditResult));
const encodeStatusResult = Schema.encodeSync(Schema.fromJsonString(EditorCompletionStatusResult));
const encodeErrorResponse = Schema.encodeSync(
  Schema.fromJsonString(EditorCompletionErrorResponseSchema),
);

const isEditorCompletionError = Schema.is(EditorCompletionError);

const jsonResponse = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "application/json",
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });

const mapEditorRouteFailure = (error: unknown) => {
  if (isEditorCompletionError(error)) {
    return Effect.succeed(
      jsonResponse(
        encodeErrorResponse({
          error: {
            code: error.code,
            message: error.message,
            ...(error.routeId !== undefined ? { routeId: error.routeId } : {}),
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

const makeEditorCompletionRoute = Effect.fn("EditorCompletionHttp.makeEditorCompletionRoute")(
  function* <E, R>(
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
    work: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    yield* authenticateRawRouteWithScope(scope);
    return yield* work.pipe(
      Effect.tapCause((cause) => Effect.logError("EditorCompletionHttp.routeFailure", cause)),
      Effect.catch(mapEditorRouteFailure),
    );
  },
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const service = yield* LocalEditorCompletionService;

    yield* router.add(
      "GET",
      "/api/editor-ai/status",
      makeEditorCompletionRoute(
        AuthOrchestrationReadScope,
        Effect.sync(() => jsonResponse(encodeStatusResult(service.getStatus()))),
      ),
    );

    yield* router.add(
      "POST",
      "/api/editor-ai/fim",
      makeEditorCompletionRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeFimInputJson(bodyText);
          const result = yield* Effect.tryPromise({
            try: (signal) => service.completeFim(input, signal),
            catch: (cause) =>
              isEditorCompletionError(cause)
                ? cause
                : new EditorCompletionError({
                    code: "FIM_INTERNAL_ERROR",
                    detail: cause instanceof Error ? cause.message : String(cause),
                    httpStatus: 500,
                  }),
          });
          return jsonResponse(encodeFimResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/editor-ai/inline-edit",
      makeEditorCompletionRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeInlineEditInputJson(bodyText);
          const result = yield* Effect.tryPromise({
            try: (signal) => service.runInlineEdit(input, signal),
            catch: (cause) =>
              isEditorCompletionError(cause)
                ? cause
                : new EditorCompletionError({
                    code: "INLINE_EDIT_INTERNAL_ERROR",
                    detail: cause instanceof Error ? cause.message : String(cause),
                    httpStatus: 500,
                  }),
          });
          return jsonResponse(encodeInlineEditResult(result));
        }),
      ),
    );
  }),
);
