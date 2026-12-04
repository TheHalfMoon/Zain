import {
  EditorCompletionStatusResult,
  EditorFimCompletionInput,
  EditorFimCompletionResult,
  EditorInlineEditInput,
  EditorInlineEditResult,
  GATE_PERF_07_P50_THRESHOLD_MS,
  RECOMMENDED_LOCAL_FIM_MODEL,
  type ModelRouteProbeOutcome,
} from "@thehalfmoon/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import { useSyncExternalStore } from "react";

import * as PrimaryEnvironmentHttpLayer from "../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

const ErrorResponseSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    routeId: Schema.optionalKey(Schema.String),
  }),
});

const decodeStatusResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EditorCompletionStatusResult),
);
const decodeFimResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EditorFimCompletionResult),
);
const decodeInlineEditResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(EditorInlineEditResult),
);
const decodeErrorResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ErrorResponseSchema));
const encodeFimInput = Schema.encodeSync(EditorFimCompletionInput);
const encodeInlineEditInput = Schema.encodeSync(EditorInlineEditInput);

export class EditorCompletionApiError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly routeId: string | undefined;

  constructor(input: {
    readonly code: string;
    readonly message: string;
    readonly httpStatus: number;
    readonly routeId?: string | undefined;
  }) {
    super(input.message);
    this.name = "EditorCompletionApiError";
    this.code = input.code;
    this.httpStatus = input.httpStatus;
    this.routeId = input.routeId;
  }
}

export interface EditorCompletionTelemetrySnapshot {
  readonly routeId: string | null;
  readonly baseUrl: string | null;
  readonly recommendedModel: string;
  readonly fimProbe: ModelRouteProbeOutcome;
  readonly thresholdP50Ms: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly sampleCount: number;
  readonly autoDisabled: boolean;
  readonly autoDisabledReason: string | null;
  readonly lastLatencyMs: number | null;
  readonly lastSkippedReason: string | null;
  readonly loaded: boolean;
}

const DEFAULT_TELEMETRY_SNAPSHOT: EditorCompletionTelemetrySnapshot = {
  routeId: "local:openai-compatible:default",
  baseUrl: null,
  recommendedModel: RECOMMENDED_LOCAL_FIM_MODEL,
  fimProbe: "unprobed",
  thresholdP50Ms: GATE_PERF_07_P50_THRESHOLD_MS,
  p50Ms: null,
  p95Ms: null,
  sampleCount: 0,
  autoDisabled: false,
  autoDisabledReason: null,
  lastLatencyMs: null,
  lastSkippedReason: null,
  loaded: false,
};

let telemetrySnapshot: EditorCompletionTelemetrySnapshot = DEFAULT_TELEMETRY_SNAPSHOT;
const telemetryListeners = new Set<() => void>();

function emitTelemetry(next: EditorCompletionTelemetrySnapshot): void {
  telemetrySnapshot = next;
  for (const listener of telemetryListeners) {
    listener();
  }
}

function subscribeTelemetry(listener: () => void): () => void {
  telemetryListeners.add(listener);
  return () => {
    telemetryListeners.delete(listener);
  };
}

function getTelemetrySnapshot(): EditorCompletionTelemetrySnapshot {
  return telemetrySnapshot;
}

export function useEditorCompletionTelemetry(): EditorCompletionTelemetrySnapshot {
  return useSyncExternalStore(subscribeTelemetry, getTelemetrySnapshot, getTelemetrySnapshot);
}

export function clearEditorCompletionTelemetryForTest(): void {
  emitTelemetry(DEFAULT_TELEMETRY_SNAPSHOT);
}

export function setEditorCompletionTelemetryForTest(
  patch: Partial<EditorCompletionTelemetrySnapshot>,
): void {
  emitTelemetry({
    ...telemetrySnapshot,
    ...patch,
  });
}

async function throwHttpError(status: number, body: string, fallback: string): Promise<never> {
  const parsed = await Effect.runPromise(decodeErrorResponse(body).pipe(Effect.option));
  if (parsed._tag === "Some") {
    const err = parsed.value.error;
    throw new EditorCompletionApiError({
      code: err.code,
      message: err.message,
      httpStatus: status,
      routeId: err.routeId,
    });
  }
  throw new EditorCompletionApiError({
    code: `HTTP_${status}`,
    message: `${fallback} (HTTP ${status}).`,
    httpStatus: status,
  });
}

export async function fetchEditorCompletionStatus(
  signal?: AbortSignal,
): Promise<EditorCompletionStatusResult> {
  const url = resolvePrimaryEnvironmentHttpUrl("/api/editor-ai/status");
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(url);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpError(response.status, body, "Unable to read local FIM status"),
        );
      }
      return yield* decodeStatusResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
  emitTelemetry({
    ...telemetrySnapshot,
    routeId: result.routeId,
    baseUrl: result.baseUrl,
    recommendedModel: result.recommendedModel,
    fimProbe: result.fimProbe,
    thresholdP50Ms: result.thresholdP50Ms,
    p50Ms: result.p50Ms,
    p95Ms: result.p95Ms,
    sampleCount: result.sampleCount,
    autoDisabled: result.autoDisabled,
    autoDisabledReason: result.autoDisabledReason,
    loaded: true,
  });
  return result;
}

export async function requestEditorFimCompletion(
  input: EditorFimCompletionInput,
  signal?: AbortSignal,
): Promise<EditorFimCompletionResult> {
  const payload = encodeFimInput(input);
  const url = resolvePrimaryEnvironmentHttpUrl("/api/editor-ai/fim");
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = yield* HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJson(payload));
      const response = yield* client.execute(request);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpError(response.status, body, "Local FIM completion failed"),
        );
      }
      return yield* decodeFimResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
  emitTelemetry({
    ...telemetrySnapshot,
    routeId: result.routeId,
    fimProbe: result.skippedReason ? telemetrySnapshot.fimProbe : "pass",
    p50Ms: result.p50Ms,
    p95Ms: result.p95Ms,
    sampleCount: result.sampleCount,
    autoDisabled: result.autoDisabled,
    autoDisabledReason: result.autoDisabledReason,
    lastLatencyMs: result.latencyMs,
    lastSkippedReason: result.skippedReason,
    loaded: true,
  });
  return result;
}

export async function requestEditorInlineEdit(
  input: EditorInlineEditInput,
  signal?: AbortSignal,
): Promise<EditorInlineEditResult> {
  const payload = encodeInlineEditInput(input);
  const url = resolvePrimaryEnvironmentHttpUrl("/api/editor-ai/inline-edit");
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const request = yield* HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJson(payload));
      const response = yield* client.execute(request);
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.promise(() =>
          throwHttpError(response.status, body, "Inline edit request failed"),
        );
      }
      return yield* decodeInlineEditResult(body);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
  emitTelemetry({
    ...telemetrySnapshot,
    lastLatencyMs: result.latencyMs,
    loaded: true,
  });
  return result;
}
