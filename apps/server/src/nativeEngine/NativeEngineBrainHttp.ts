import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import { authenticateRawRouteWithScope } from "../http.ts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  TrimmedNonEmptyString,
} from "@thehalfmoon/contracts";
import { isNativeEngineBrainError, NativeEngineBrainService } from "./NativeEngineBrainService.ts";

const BrainQueryRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  query: TrimmedNonEmptyString,
  limit: Schema.optionalKey(Schema.Number),
  category: Schema.optionalKey(Schema.String),
});

const BrainRecentRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  limit: Schema.optionalKey(Schema.Number),
  category: Schema.optionalKey(Schema.String),
});

const BrainRecordRequestSchema = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  scope: Schema.optionalKey(Schema.String),
  category: TrimmedNonEmptyString,
  trust: TrimmedNonEmptyString,
  content: TrimmedNonEmptyString,
  tags: Schema.Array(Schema.String),
  searchText: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
});

const BrainDeleteRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  id: TrimmedNonEmptyString,
});

const BrainLinkRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  fromId: TrimmedNonEmptyString,
  toId: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  weight: Schema.optionalKey(Schema.Number),
});

const BrainErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
  }),
});

const decodeQuery = Schema.decodeUnknownEffect(Schema.fromJsonString(BrainQueryRequestSchema));
const decodeRecent = Schema.decodeUnknownEffect(Schema.fromJsonString(BrainRecentRequestSchema));
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(BrainRecordRequestSchema));
const decodeDelete = Schema.decodeUnknownEffect(Schema.fromJsonString(BrainDeleteRequestSchema));
const decodeLink = Schema.decodeUnknownEffect(Schema.fromJsonString(BrainLinkRequestSchema));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeError = Schema.encodeSync(Schema.fromJsonString(BrainErrorResponseSchema));

const jsonResponse = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "application/json",
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });

const mapBrainRouteFailure = (error: unknown) => {
  if (isNativeEngineBrainError(error)) {
    return Effect.succeed(
      jsonResponse(
        encodeError({
          error: {
            code: error.code,
            message: error.detail,
          },
        }),
        error.httpStatus ?? 400,
      ),
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return Effect.succeed(
    jsonResponse(
      encodeError({
        error: {
          code: "BRAIN_INVALID_REQUEST",
          message,
        },
      }),
      400,
    ),
  );
};

const makeBrainRoute = Effect.fn("NativeEngineBrainHttp.makeBrainRoute")(
  function* <E, R>(
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
    work: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) {
    yield* authenticateRawRouteWithScope(scope);
    return yield* work.pipe(
      Effect.tapCause((cause) => Effect.logError("NativeEngineBrainHttp.routeFailure", cause)),
      Effect.catch(mapBrainRouteFailure),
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
    const brain = yield* NativeEngineBrainService;

    yield* router.add(
      "POST",
      "/api/brain/query",
      makeBrainRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeQuery(bodyText);
          const res = yield* brain.searchMemories({
            projectId: input.projectId.trim(),
            query: input.query.trim(),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.category !== undefined ? { category: input.category } : {}),
          });
          return jsonResponse(encodeJsonUnknown(res));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/brain/recent",
      makeBrainRoute(
        AuthOrchestrationReadScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeRecent(bodyText);
          const hits = yield* brain.listRecentMemories({
            projectId: input.projectId.trim(),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.category !== undefined ? { category: input.category } : {}),
          });
          return jsonResponse(encodeJsonUnknown({ hits }));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/brain/record",
      makeBrainRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeRecord(bodyText);
          const res = yield* brain.upsertMemory({
            id: input.id.trim(),
            projectId: input.projectId.trim(),
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
            category: input.category.trim(),
            trust: input.trust.trim(),
            content: input.content,
            tags: input.tags,
            ...(input.searchText !== undefined ? { searchText: input.searchText } : {}),
            ...(input.source !== undefined ? { source: input.source } : {}),
          });
          return jsonResponse(encodeJsonUnknown(res));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/brain/link",
      makeBrainRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeLink(bodyText);
          yield* brain.linkMemories({
            projectId: input.projectId.trim(),
            fromId: input.fromId.trim(),
            toId: input.toId.trim(),
            kind: input.kind.trim(),
            ...(input.weight !== undefined ? { weight: input.weight } : {}),
          });
          return jsonResponse(encodeJsonUnknown({ ok: true }));
        }),
      ),
    );

    yield* router.add(
      "POST",
      "/api/brain/delete",
      makeBrainRoute(
        AuthOrchestrationOperateScope,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bodyText = yield* request.text;
          const input = yield* decodeDelete(bodyText);
          const res = yield* brain.deleteMemory({
            projectId: input.projectId.trim(),
            id: input.id.trim(),
          });
          return jsonResponse(encodeJsonUnknown(res));
        }),
      ),
    );
  }),
);
