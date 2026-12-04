import * as Schema from "effect/Schema";

import { ModelRouteProbeOutcome } from "./modelGateway.ts";

/** GATE-PERF-07 provisional CPU latency cap (milliseconds) for local FIM tab completion. */
export const GATE_PERF_07_P50_THRESHOLD_MS = 600;

/** Recommended local code-FIM model on founder CPU hardware (06-MODELS §1). */
export const RECOMMENDED_LOCAL_FIM_MODEL = "qwen2.5-coder:1.5b";

export const EditorFimCompletionInput = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  relativePath: Schema.String,
  languageId: Schema.String,
  prefix: Schema.String,
  suffix: Schema.String,
  maxTokens: Schema.optionalKey(Schema.Number),
  routeId: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  allowAboveThreshold: Schema.optionalKey(Schema.Boolean),
});
export type EditorFimCompletionInput = typeof EditorFimCompletionInput.Type;

export const EditorFimCompletionResult = Schema.Struct({
  suggestion: Schema.String,
  skippedReason: Schema.NullOr(Schema.String),
  latencyMs: Schema.Number,
  p50Ms: Schema.NullOr(Schema.Number),
  p95Ms: Schema.NullOr(Schema.Number),
  sampleCount: Schema.Number,
  autoDisabled: Schema.Boolean,
  autoDisabledReason: Schema.NullOr(Schema.String),
  routeId: Schema.String,
  model: Schema.String,
});
export type EditorFimCompletionResult = typeof EditorFimCompletionResult.Type;

export const EditorInlineEditInput = Schema.Struct({
  projectId: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  relativePath: Schema.String,
  languageId: Schema.String,
  prefix: Schema.String,
  selection: Schema.String,
  suffix: Schema.String,
  instruction: Schema.String,
  routeId: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
});
export type EditorInlineEditInput = typeof EditorInlineEditInput.Type;

export const EditorInlineEditResult = Schema.Struct({
  replacement: Schema.String,
  latencyMs: Schema.Number,
  routeId: Schema.String,
  model: Schema.String,
});
export type EditorInlineEditResult = typeof EditorInlineEditResult.Type;

export const EditorCompletionStatusResult = Schema.Struct({
  routeId: Schema.NullOr(Schema.String),
  baseUrl: Schema.NullOr(Schema.String),
  recommendedModel: Schema.String,
  fimProbe: ModelRouteProbeOutcome,
  thresholdP50Ms: Schema.Number,
  p50Ms: Schema.NullOr(Schema.Number),
  p95Ms: Schema.NullOr(Schema.Number),
  sampleCount: Schema.Number,
  autoDisabled: Schema.Boolean,
  autoDisabledReason: Schema.NullOr(Schema.String),
});
export type EditorCompletionStatusResult = typeof EditorCompletionStatusResult.Type;
