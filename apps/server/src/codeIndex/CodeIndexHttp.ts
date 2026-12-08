// @effect-diagnostics preferSchemaOverJson:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CodeIndexBuildInput,
  CodeIndexBuildResult,
  CodeIndexFileSymbolsInput,
  CodeIndexFileSymbolsResult,
  CodeIndexImpactInput,
  CodeIndexImpactResult,
  CodeIndexIncrementalUpdateInput,
  CodeIndexIncrementalUpdateResult,
  CodeIndexRepoMapInput,
  CodeIndexRepoMapResult,
  CodeIndexRetrieveContextInput,
  CodeIndexRetrieveContextResult,
  CodeIndexStatusResult,
  CodeIndexSymbolSearchInput,
  CodeIndexSymbolSearchResult,
  CodeIndexTextSearchInput,
  CodeIndexTextSearchResult,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { authenticateRawRouteWithScope } from "../http.ts";
import { CodeIndexError, isCodeIndexError } from "./CodeIndexErrors.ts";
import { LocalCodeIndexService } from "./LocalCodeIndexService.ts";

const CodeIndexErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
  }),
});

const decodeBuildInput = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeIndexBuildInput));
const decodeUpdateInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexIncrementalUpdateInput),
);
const decodeTextSearchInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexTextSearchInput),
);
const decodeSymbolSearchInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexSymbolSearchInput),
);
const decodeFileSymbolsInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexFileSymbolsInput),
);
const decodeRetrieveContextInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexRetrieveContextInput),
);
const decodeRepoMapInput = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeIndexRepoMapInput));
const decodeImpactInput = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeIndexImpactInput));

const encodeStatusResult = Schema.encodeSync(Schema.fromJsonString(CodeIndexStatusResult));
const encodeBuildResult = Schema.encodeSync(Schema.fromJsonString(CodeIndexBuildResult));
const encodeUpdateResult = Schema.encodeSync(
  Schema.fromJsonString(CodeIndexIncrementalUpdateResult),
);
const encodeTextSearchResult = Schema.encodeSync(Schema.fromJsonString(CodeIndexTextSearchResult));
const encodeSymbolSearchResult = Schema.encodeSync(
  Schema.fromJsonString(CodeIndexSymbolSearchResult),
);
const encodeFileSymbolsResult = Schema.encodeSync(
  Schema.fromJsonString(CodeIndexFileSymbolsResult),
);
const encodeRetrieveContextResult = Schema.encodeSync(
  Schema.fromJsonString(CodeIndexRetrieveContextResult),
);
const encodeRepoMapResult = Schema.encodeSync(Schema.fromJsonString(CodeIndexRepoMapResult));
const encodeImpactResult = Schema.encodeSync(Schema.fromJsonString(CodeIndexImpactResult));
const encodeErrorResponse = Schema.encodeSync(Schema.fromJsonString(CodeIndexErrorResponseSchema));

const jsonResponse = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "application/json",
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-zain-embeddings-status": "deferred_adr_006",
    },
  });

const mapCodeIndexRouteFailure = (error: unknown) => {
  if (isCodeIndexError(error)) {
    return Effect.succeed(
      jsonResponse(
        encodeErrorResponse({
          error: {
            code: error.code,
            message: error.message,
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

const makeCodeIndexRoute = Effect.fn("CodeIndexHttp.makeCodeIndexRoute")(
  function* <E, R>(
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
    work: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    yield* authenticateRawRouteWithScope(scope);
    return yield* work.pipe(
      Effect.tapCause((cause) => Effect.logError("CodeIndexHttp.routeFailure", cause)),
      Effect.catch(mapCodeIndexRouteFailure),
    );
  },
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

function runIndexOp<T>(
  fn: () => Promise<T>,
  fallbackCode: string,
): Effect.Effect<T, CodeIndexError> {
  return Effect.tryPromise({
    try: () => fn(),
    catch: (cause) =>
      isCodeIndexError(cause)
        ? cause
        : new CodeIndexError({
            code: fallbackCode,
            detail: cause instanceof Error ? cause.message : String(cause),
            httpStatus: 500,
          }),
  });
}

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const service = yield* LocalCodeIndexService;

    yield* router.add(
      "GET",
      "/api/code-index/status",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = new URL(request.url, "http://127.0.0.1");
          const cwdParam = url.searchParams.get("cwd") ?? undefined;
          const result = yield* runIndexOp(
            () => service.getStatus(cwdParam),
            "CODE_INDEX_STATUS_FAILED",
          );
          return jsonResponse(encodeStatusResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/build",
      makeCodeIndexRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = bodyText.trim().length === 0 ? {} : yield* decodeBuildInput(bodyText);
          const result = yield* runIndexOp(
            () => service.buildIndex(input),
            "CODE_INDEX_BUILD_FAILED",
          );
          return jsonResponse(encodeBuildResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/update",
      makeCodeIndexRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeUpdateInput(bodyText);
          const result = yield* runIndexOp(
            () => service.updatePaths(input),
            "CODE_INDEX_UPDATE_FAILED",
          );
          return jsonResponse(encodeUpdateResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/search-text",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeTextSearchInput(bodyText);
          const result = yield* runIndexOp(
            () => service.searchText(input),
            "CODE_INDEX_TEXT_SEARCH_FAILED",
          );
          return jsonResponse(encodeTextSearchResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/search-symbols",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeSymbolSearchInput(bodyText);
          const result = yield* runIndexOp(
            () => service.searchSymbols(input),
            "CODE_INDEX_SYMBOL_SEARCH_FAILED",
          );
          return jsonResponse(encodeSymbolSearchResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/file-symbols",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeFileSymbolsInput(bodyText);
          const result = yield* runIndexOp(
            () => service.getFileSymbols(input),
            "CODE_INDEX_FILE_SYMBOLS_FAILED",
          );
          return jsonResponse(encodeFileSymbolsResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/retrieve-context",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeRetrieveContextInput(bodyText);
          const result = yield* runIndexOp(
            () => service.retrieveContext(input),
            "CODE_INDEX_CONTEXT_FAILED",
          );
          return jsonResponse(encodeRetrieveContextResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/repo-map",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = bodyText.trim().length === 0 ? {} : yield* decodeRepoMapInput(bodyText);
          const result = yield* runIndexOp(
            () => service.getRepoMap(input),
            "CODE_INDEX_REPO_MAP_FAILED",
          );
          return jsonResponse(encodeRepoMapResult(result));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/code-index/impact",
      makeCodeIndexRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeImpactInput(bodyText);
          const result = yield* runIndexOp(
            () => service.analyzeImpact(input),
            "CODE_INDEX_IMPACT_FAILED",
          );
          return jsonResponse(encodeImpactResult(result));
        }),
      ),
    );
  }),
);
