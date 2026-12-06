import {
  CodeIndexBuildInput,
  CodeIndexBuildResult,
  CodeIndexFileSymbolsInput,
  CodeIndexFileSymbolsResult,
  CodeIndexIncrementalUpdateInput,
  CodeIndexIncrementalUpdateResult,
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
import { HttpClient, HttpClientRequest } from "effect/http";

import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

const ErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
  }),
});

const decodeErrorResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorResponseSchema));
const decodeStatusResult = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeIndexStatusResult));
const decodeBuildResult = Schema.decodeUnknownEffect(Schema.fromJsonString(CodeIndexBuildResult));
const decodeUpdateResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexIncrementalUpdateResult),
);
const decodeTextSearchResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexTextSearchResult),
);
const decodeSymbolSearchResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexSymbolSearchResult),
);
const decodeFileSymbolsResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexFileSymbolsResult),
);
const decodeRetrieveContextResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(CodeIndexRetrieveContextResult),
);

const encodeBuildInput = Schema.encodeSync(CodeIndexBuildInput);
const encodeUpdateInput = Schema.encodeSync(CodeIndexIncrementalUpdateInput);
const encodeTextSearchInput = Schema.encodeSync(CodeIndexTextSearchInput);
const encodeSymbolSearchInput = Schema.encodeSync(CodeIndexSymbolSearchInput);
const encodeFileSymbolsInput = Schema.encodeSync(CodeIndexFileSymbolsInput);
const encodeRetrieveContextInput = Schema.encodeSync(CodeIndexRetrieveContextInput);

export class CodeIndexApiError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(input: {
    readonly code: string;
    readonly message: string;
    readonly httpStatus: number;
  }) {
    super(input.message);
    this.name = "CodeIndexApiError";
    this.code = input.code;
    this.httpStatus = input.httpStatus;
  }
}

async function throwHttpError(status: number, bodyText: string, fallback: string): Promise<never> {
  const parsed = await Effect.runPromise(Effect.option(decodeErrorResponse(bodyText)));
  if (parsed._tag === "Some") {
    throw new CodeIndexApiError({
      code: parsed.value.error.code,
      message: parsed.value.error.message,
      httpStatus: status,
    });
  }
  throw new CodeIndexApiError({
    code: "HTTP_ERROR",
    message: bodyText.trim() || `${fallback} (HTTP ${status})`,
    httpStatus: status,
  });
}

async function postCodeIndexJson<Input, Encoded, Output, E>(
  path: string,
  encode: (value: Input) => Encoded,
  decode: (text: string) => Effect.Effect<Output, E>,
  input: Input,
  fallbackError: string,
  signal?: AbortSignal,
): Promise<Output> {
  const payload = encode(input);
  const url = resolvePrimaryEnvironmentHttpUrl(path);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = yield* HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJson(payload));
      const response = yield* client.execute(request);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() => throwHttpError(response.status, body, fallbackError));
      }
      return yield* decode(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
}

export async function fetchCodeIndexStatus(
  cwd?: string,
  signal?: AbortSignal,
): Promise<CodeIndexStatusResult> {
  const suffix = cwd && cwd.trim().length > 0 ? `?cwd=${encodeURIComponent(cwd.trim())}` : "";
  const url = resolvePrimaryEnvironmentHttpUrl(`/api/code-index/status${suffix}`);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(url);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpError(response.status, body, "Unable to load local code index status"),
        );
      }
      return yield* decodeStatusResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
}

export const triggerCodeIndexBuild = (
  input: CodeIndexBuildInput,
  signal?: AbortSignal,
): Promise<CodeIndexBuildResult> =>
  postCodeIndexJson(
    "/api/code-index/build",
    encodeBuildInput,
    decodeBuildResult,
    input,
    "Code index build failed",
    signal,
  );

export const notifyCodeIndexUpdate = (
  input: CodeIndexIncrementalUpdateInput,
  signal?: AbortSignal,
): Promise<CodeIndexIncrementalUpdateResult> =>
  postCodeIndexJson(
    "/api/code-index/update",
    encodeUpdateInput,
    decodeUpdateResult,
    input,
    "Incremental code index update failed",
    signal,
  );

export const searchCodeIndexText = (
  input: CodeIndexTextSearchInput,
  signal?: AbortSignal,
): Promise<CodeIndexTextSearchResult> =>
  postCodeIndexJson(
    "/api/code-index/search-text",
    encodeTextSearchInput,
    decodeTextSearchResult,
    input,
    "Ripgrep text search failed",
    signal,
  );

export const searchCodeIndexSymbols = (
  input: CodeIndexSymbolSearchInput,
  signal?: AbortSignal,
): Promise<CodeIndexSymbolSearchResult> =>
  postCodeIndexJson(
    "/api/code-index/search-symbols",
    encodeSymbolSearchInput,
    decodeSymbolSearchResult,
    input,
    "Symbol index search failed",
    signal,
  );

export const fetchCodeIndexFileSymbols = (
  input: CodeIndexFileSymbolsInput,
  signal?: AbortSignal,
): Promise<CodeIndexFileSymbolsResult> =>
  postCodeIndexJson(
    "/api/code-index/file-symbols",
    encodeFileSymbolsInput,
    decodeFileSymbolsResult,
    input,
    "File symbol inspection failed",
    signal,
  );

export const retrieveCodeIndexContext = (
  input: CodeIndexRetrieveContextInput,
  signal?: AbortSignal,
): Promise<CodeIndexRetrieveContextResult> =>
  postCodeIndexJson(
    "/api/code-index/retrieve-context",
    encodeRetrieveContextInput,
    decodeRetrieveContextResult,
    input,
    "Context retrieval failed",
    signal,
  );
