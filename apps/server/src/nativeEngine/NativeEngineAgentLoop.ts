import type { DeskGateCaller, DeskGateEffectAuth } from "@thehalfmoon/deskgate";
import type { HistoryMessage, SessionToolDefinition } from "@thehalfmoon/native-engine-client";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

import { isLocalhostEndpointUrl } from "../modelGateway/HostedEffectiveEndpoint.ts";
import {
  classifyProjectDataClass,
  hostedRouteId,
  ModelRouteAuthorizationError,
  ModelRouteGate,
  type AuthorizeBeforeNetworkInput,
} from "../modelGateway/ModelRouteGate.ts";
import { NativeEngineBrainService } from "./NativeEngineBrainService.ts";
import {
  buildIsolatedSystemPrompt,
  generateTurnIsolationNonce,
  sanitizeUntrustedToolText,
  wrapUntrustedData,
} from "./NativeEnginePromptIsolation.ts";
import {
  NativeEngineError,
  NativeEngineService,
  type MediatedToolExecutionRecord,
} from "./NativeEngineService.ts";

export interface NativeEngineFailoverCandidate {
  readonly routeId: string;
  readonly model: string;
  readonly provider: string;
  readonly apiMethod: string;
  readonly locality: "local" | "lan" | "remote";
  readonly available: boolean;
  readonly detail?: string | undefined;
}

export interface NativeEngineFailoverAdvisory {
  readonly decision: string;
  readonly shouldFailover: boolean;
  readonly markUnavailable: boolean;
  readonly credentialFailure: boolean;
  readonly retryAfterSecs: number | null;
  readonly recommendedRouteId: string | null;
  readonly rankedRouteIds: ReadonlyArray<string>;
  readonly blockedSilentRemoteFallback: boolean;
}

export interface NativeEngineAgentLoopInput {
  readonly sessionId: string;
  readonly userMessage: string;
  readonly systemPromptOverride?: string | undefined;
  readonly systemReminder?: string | undefined;
  readonly caller: DeskGateCaller;
  readonly auth?: DeskGateEffectAuth | undefined;
  readonly routeAuth: AuthorizeBeforeNetworkInput;
  readonly endpointUrl: string;
  readonly model: string;
  readonly providerLabel?: string | undefined;
  readonly schemaDialect?: string | undefined;
  readonly failoverCandidates?: ReadonlyArray<NativeEngineFailoverCandidate> | undefined;
  readonly allowRemoteFallback?: boolean | undefined;
  readonly bearerToken?: string | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly maxSteps?: number | undefined;
  readonly toolTimeoutMs?: number | undefined;
  readonly keepRecent?: number | undefined;
  readonly autoCompressToolsThresholdPct?: number | undefined;
  readonly autoCompactThresholdPct?: number | undefined;
  readonly persistCompactionCapsules?: boolean | undefined;
  readonly recallBrainCapsules?: boolean | undefined;
  readonly onTextDelta?: ((delta: string) => Effect.Effect<void> | void) | undefined;
  readonly onBeforeToolExecute?:
    | ((tool: { readonly callId: string; readonly name: string }) => Effect.Effect<void>)
    | undefined;
}

export interface NativeEngineLoopUsageTotals {
  readonly lastInputTokens: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly cacheHitRatioPct: number;
  readonly toolCallsByCategory: Readonly<Record<string, number>>;
  readonly testRunsDetected: number;
}

export interface NativeEngineInjectionSignalRecord {
  readonly toolName: string;
  readonly callId: string;
  readonly signals: ReadonlyArray<string>;
}

export interface NativeEngineAgentLoopResult {
  readonly sessionId: string;
  readonly finalText: string;
  readonly steps: number;
  readonly toolExecutions: ReadonlyArray<
    MediatedToolExecutionRecord & {
      readonly truncated: boolean;
      readonly omittedBytes: number;
    }
  >;
  readonly usage: NativeEngineLoopUsageTotals;
  readonly toolCompressions: number;
  readonly compactions: number;
  readonly schemaDialect?: string | undefined;
  readonly schemaRecoveries: number;
  readonly failoverAdvisory?: NativeEngineFailoverAdvisory | undefined;
  readonly capsulesPersisted: ReadonlyArray<string>;
  readonly injectionSignalsDetected: ReadonlyArray<NativeEngineInjectionSignalRecord>;
  readonly softInterruptsInjected: ReadonlyArray<{
    readonly point: string;
    readonly clientIds: ReadonlyArray<string>;
  }>;
}

interface ParsedToolCallDelta {
  id: string;
  name: string;
  argumentsJson: string;
}

interface SseStreamOutcome {
  readonly assistantText: string;
  readonly toolCalls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly rawArguments: string;
  }>;
  readonly finishReason: string | null;
  readonly usage: {
    readonly input: number;
    readonly output: number;
    readonly cacheReadInput?: number | undefined;
  } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toOpenAiMessages(
  history: ReadonlyArray<HistoryMessage>,
  options: {
    readonly systemPrompt?: string | undefined;
    readonly isolationNonce: string;
    readonly recordedInjectionKeys: Set<string>;
    readonly injectionSignalsDetected: Array<NativeEngineInjectionSignalRecord>;
  },
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const isolatedSystem = buildIsolatedSystemPrompt(options.systemPrompt);
  if (isolatedSystem.trim().length > 0) {
    out.push({ role: "system", content: isolatedSystem });
  }
  for (const row of history) {
    if (row.role === "tool" && row.tool) {
      const argsCopy = isRecord(row.tool.input) ? { ...row.tool.input } : {};
      delete argsCopy._zain_advisory_risk;
      out.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: row.tool.id,
            type: "function",
            function: {
              name: row.tool.name,
              arguments: encodeJsonString(argsCopy),
            },
          },
        ],
      });
      const isolated = wrapUntrustedData({
        source: "tool_output",
        toolName: row.tool.name,
        content: row.content,
        nonce: options.isolationNonce,
      });
      const sigKey = `${row.tool.id}:${row.tool.name}`;
      if (isolated.signals.length > 0 && !options.recordedInjectionKeys.has(sigKey)) {
        options.recordedInjectionKeys.add(sigKey);
        options.injectionSignalsDetected.push({
          toolName: row.tool.name,
          callId: row.tool.id,
          signals: isolated.signals,
        });
      }
      out.push({
        role: "tool",
        tool_call_id: row.tool.id,
        content: isolated.wrapped,
      });
    } else if (row.role === "tool") {
      const isolated = wrapUntrustedData({
        source: "tool_output",
        toolName: "tool",
        content: row.content,
        nonce: options.isolationNonce,
      });
      if (isolated.signals.length > 0 && !options.recordedInjectionKeys.has("unattributed:tool")) {
        options.recordedInjectionKeys.add("unattributed:tool");
        options.injectionSignalsDetected.push({
          toolName: "tool",
          callId: "unattributed",
          signals: isolated.signals,
        });
      }
      out.push({ role: "user", content: isolated.wrapped });
    } else if (row.role === "assistant") {
      out.push({ role: "assistant", content: row.content });
    } else {
      out.push({ role: "user", content: row.content });
    }
  }
  return out;
}

function toOpenAiTools(
  tools: ReadonlyArray<SessionToolDefinition>,
): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters:
        tool.parameters && Object.keys(tool.parameters).length > 0
          ? tool.parameters
          : { type: "object", properties: {} },
    },
  }));
}

function safeParseToolArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  const decoded = decodeJsonOption(trimmed);
  if (Option.isSome(decoded)) {
    return isRecord(decoded.value) ? decoded.value : { value: decoded.value };
  }
  return { raw: trimmed };
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function normalizeUrlPath(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

function assertEndpointBoundToRouteAuth(
  endpointUrl: string,
  routeAuth: AuthorizeBeforeNetworkInput,
): Effect.Effect<void, ModelRouteAuthorizationError> {
  const dataClass = classifyProjectDataClass(routeAuth.callerDataClass);
  const routeId = routeAuth.routeIdOverride ?? hostedRouteId(routeAuth.driverKind);
  let target: URL;
  try {
    target = new URL(endpointUrl);
  } catch {
    return Effect.fail(
      new ModelRouteAuthorizationError({
        routeId,
        dataClass,
        reason: `Refused invalid endpointUrl '${endpointUrl}'`,
      }),
    );
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return Effect.fail(
      new ModelRouteAuthorizationError({
        routeId,
        dataClass,
        reason: `Refused unsupported endpoint protocol '${target.protocol}'`,
      }),
    );
  }
  const authorizedBase =
    routeAuth.providerConfig?.openaiCompatibleBaseUrl ?? routeAuth.providerConfig?.baseUrl;
  if (typeof authorizedBase !== "string" || authorizedBase.trim().length === 0) {
    return Effect.fail(
      new ModelRouteAuthorizationError({
        routeId,
        dataClass,
        reason: "Refused outbound call: routeAuth.providerConfig base URL is required",
      }),
    );
  }
  let base: URL;
  try {
    base = new URL(authorizedBase);
  } catch {
    return Effect.fail(
      new ModelRouteAuthorizationError({
        routeId,
        dataClass,
        reason: `Refused invalid authorized base URL '${authorizedBase}'`,
      }),
    );
  }
  const basePath = normalizeUrlPath(base.pathname);
  const targetPath = normalizeUrlPath(target.pathname);
  const pathMatches =
    basePath === "/" ? true : targetPath === basePath || targetPath.startsWith(`${basePath}/`);
  if (target.origin !== base.origin || !pathMatches) {
    return Effect.fail(
      new ModelRouteAuthorizationError({
        routeId,
        dataClass,
        reason: `Refused endpointUrl '${endpointUrl}': does not match authorized route base '${authorizedBase}'`,
      }),
    );
  }
  return Effect.void;
}

function parseSseDataPayload(
  payload: string,
  state: {
    text: string;
    finishReason: string | null;
    usage: SseStreamOutcome["usage"];
    done: boolean;
  },
  toolCallsByIndex: Map<number, ParsedToolCallDelta>,
): string | null {
  if (payload === "[DONE]") {
    state.done = true;
    return null;
  }
  const decoded = decodeJsonOption(payload);
  if (Option.isNone(decoded) || !isRecord(decoded.value)) return null;
  const parsed = decoded.value;

  if (isRecord(parsed.usage)) {
    const promptTokens = Number(parsed.usage.prompt_tokens ?? 0);
    const completionTokens = Number(parsed.usage.completion_tokens ?? 0);
    const details = isRecord(parsed.usage.prompt_tokens_details)
      ? parsed.usage.prompt_tokens_details
      : null;
    const cached = details !== null ? Number(details.cached_tokens ?? 0) : 0;
    state.usage = {
      input: Number.isFinite(promptTokens) ? promptTokens : 0,
      output: Number.isFinite(completionTokens) ? completionTokens : 0,
      ...(cached > 0 ? { cacheReadInput: cached } : {}),
    };
  }

  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : null;
  if (!firstChoice) return null;

  if (typeof firstChoice.finish_reason === "string") {
    state.finishReason = firstChoice.finish_reason;
  }

  const delta = isRecord(firstChoice.delta) ? firstChoice.delta : null;
  if (!delta) return null;

  if (Array.isArray(delta.tool_calls)) {
    for (const entry of delta.tool_calls) {
      if (!isRecord(entry)) continue;
      const idx = typeof entry.index === "number" ? entry.index : 0;
      const existing = toolCallsByIndex.get(idx) ?? {
        id: `call-${idx}`,
        name: "",
        argumentsJson: "",
      };
      if (typeof entry.id === "string" && entry.id.length > 0) {
        existing.id = entry.id;
      }
      if (isRecord(entry.function)) {
        if (typeof entry.function.name === "string" && entry.function.name.length > 0) {
          existing.name += entry.function.name;
        }
        if (typeof entry.function.arguments === "string") {
          existing.argumentsJson += entry.function.arguments;
        }
      }
      toolCallsByIndex.set(idx, existing);
    }
  }

  if (typeof delta.content === "string" && delta.content.length > 0) {
    state.text += delta.content;
    return delta.content;
  }
  return null;
}

function isLocalOrLanEndpointUrl(rawUrl: string): boolean {
  if (isLocalhostEndpointUrl(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host.endsWith(".local") || host.endsWith(".lan")) return true;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 10 || a === 127) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 169 && b === 254) return true;
    }
    if (
      host.includes(":") &&
      (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd"))
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

type SseStreamAttemptResult =
  | { readonly ok: true; readonly stream: SseStreamOutcome }
  | {
      readonly ok: false;
      readonly status: number;
      readonly bodyText: string;
      readonly retryAfterHeader: string | null;
    };

const streamOpenAiSseCompletion = Effect.fn("NativeEngineAgentLoop.streamOpenAiSseCompletion")(
  function* (input: {
    readonly endpointUrl: string;
    readonly bearerToken?: string | undefined;
    readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
    readonly body: Record<string, unknown>;
    readonly onTextDelta?: ((delta: string) => Effect.Effect<void> | void) | undefined;
  }): Effect.fn.Return<SseStreamAttemptResult, NativeEngineError, HttpClient.HttpClient> {
    const httpClient = yield* HttpClient.HttpClient;
    let req = HttpClientRequest.post(input.endpointUrl).pipe(
      HttpClientRequest.setHeader("accept", "text/event-stream"),
      HttpClientRequest.bodyJsonUnsafe(input.body),
    );
    if (input.bearerToken !== undefined && input.bearerToken.length > 0) {
      req = req.pipe(HttpClientRequest.bearerToken(input.bearerToken));
    }
    if (input.extraHeaders !== undefined) {
      for (const [k, v] of Object.entries(input.extraHeaders)) {
        req = req.pipe(HttpClientRequest.setHeader(k, v));
      }
    }

    const response = yield* httpClient
      .execute(req)
      .pipe(
        Effect.mapError(
          (err) =>
            new NativeEngineError(
              "protocol_error",
              `LLM SSE request to '${input.endpointUrl}' failed: ${String(err)}`,
              err,
            ),
        ),
      );

    if (response.status < 200 || response.status >= 300) {
      const byteChunks: Array<Uint8Array> = [];
      let totalBytes = 0;
      yield* response.stream.pipe(
        Stream.map((chunk) => {
          const remaining = 8_192 - totalBytes;
          const sliced = remaining > 0 ? chunk.subarray(0, remaining) : new Uint8Array(0);
          totalBytes += sliced.byteLength;
          return sliced;
        }),
        Stream.takeUntil(() => totalBytes >= 8_192),
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            if (chunk.byteLength > 0) byteChunks.push(chunk);
          }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of byteChunks) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
      const bodyText = new TextDecoder().decode(merged);
      const rawRetryAfter = response.headers["retry-after"];
      const retryAfterHeader =
        typeof rawRetryAfter === "string" && rawRetryAfter.trim().length > 0
          ? rawRetryAfter.trim()
          : null;
      return {
        ok: false as const,
        status: response.status,
        bodyText,
        retryAfterHeader,
      };
    }

    let lineBuffer = "";
    const state: {
      text: string;
      finishReason: string | null;
      usage: SseStreamOutcome["usage"];
      done: boolean;
    } = {
      text: "",
      finishReason: null,
      usage: null,
      done: false,
    };
    const toolCallsByIndex = new Map<number, ParsedToolCallDelta>();

    const processLine = Effect.fn("NativeEngineAgentLoop.processSseLine")(function* (
      rawLine: string,
    ) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0 || line.startsWith(":")) return;
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      const textDelta = parseSseDataPayload(payload, state, toolCallsByIndex);
      if (textDelta !== null && input.onTextDelta !== undefined) {
        const maybeEffect = input.onTextDelta(textDelta);
        if (Effect.isEffect(maybeEffect)) {
          yield* maybeEffect;
        }
      }
    });

    yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          if (state.done) return;
          lineBuffer += chunk;
          let nlIdx = lineBuffer.indexOf("\n");
          while (nlIdx !== -1) {
            const line = lineBuffer.slice(0, nlIdx);
            lineBuffer = lineBuffer.slice(nlIdx + 1);
            yield* processLine(line);
            nlIdx = lineBuffer.indexOf("\n");
          }
        }),
      ),
      Effect.mapError(
        (err) =>
          new NativeEngineError("protocol_error", `Failed reading SSE stream: ${String(err)}`, err),
      ),
    );

    if (!state.done && lineBuffer.trim().length > 0) {
      yield* processLine(lineBuffer);
    }

    const toolCalls = [...toolCallsByIndex.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => ({
        id: call.id,
        name: call.name,
        rawArguments: call.argumentsJson,
      }))
      .filter((call) => call.name.length > 0);

    return {
      ok: true as const,
      stream: {
        assistantText: state.text,
        toolCalls,
        finishReason: state.finishReason,
        usage: state.usage,
      },
    };
  },
);

/**
 * Host-mediated streaming LLM + tool loop backed by `zain-engine` context/usage/compaction/
 * truncation state, `ModelRouteGate` network authorization, and `CoreBridgeService`/`DeskGateHost`
 * fail-closed tool execution.
 */
export const runNativeEngineAgentLoop = Effect.fn("NativeEngineAgentLoop.run")(function* (
  input: NativeEngineAgentLoopInput,
): Effect.fn.Return<
  NativeEngineAgentLoopResult,
  NativeEngineError | ModelRouteAuthorizationError,
  NativeEngineService | ModelRouteGate | HttpClient.HttpClient
> {
  const engine = yield* NativeEngineService;
  const routeGate = yield* ModelRouteGate;
  const brainServiceOpt = yield* Effect.serviceOption(NativeEngineBrainService);
  const maxSteps = Math.max(1, input.maxSteps ?? 8);
  const isolationNonce = generateTurnIsolationNonce();

  const toolExecutions: Array<
    MediatedToolExecutionRecord & { readonly truncated: boolean; readonly omittedBytes: number }
  > = [];
  const softInterruptsInjected: Array<{
    readonly point: string;
    readonly clientIds: ReadonlyArray<string>;
  }> = [];
  const capsulesPersisted: Array<string> = [];
  const persistedCapsuleIds = new Set<string>();
  const injectionSignalsDetected: Array<NativeEngineInjectionSignalRecord> = [];
  const recordedInjectionKeys = new Set<string>();

  let toolCompressions = 0;
  let compactions = 0;
  let schemaRecoveries = 0;
  let resolvedDialectId: string | undefined;
  const requestedDialect =
    input.schemaDialect?.trim() || input.providerLabel?.trim() || input.routeAuth.driverKind;
  let lastInputTokens = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let cacheHitRatioPct = 0;
  let toolCallsByCategory: Record<string, number> = {};
  let testRunsDetected = 0;
  let finalText = "";
  let steps = 0;
  let turnFinishedCleanly = false;

  const updateUsageFromContextSnapshot = (ctx: unknown) => {
    if (!isRecord(ctx)) return;
    if (typeof ctx.total_input_tokens === "number" && Number.isFinite(ctx.total_input_tokens)) {
      totalInputTokens = Math.max(totalInputTokens, ctx.total_input_tokens);
    }
    if (typeof ctx.total_output_tokens === "number" && Number.isFinite(ctx.total_output_tokens)) {
      totalOutputTokens = Math.max(totalOutputTokens, ctx.total_output_tokens);
    }
    if (
      typeof ctx.total_cache_read_tokens === "number" &&
      Number.isFinite(ctx.total_cache_read_tokens)
    ) {
      totalCacheReadTokens = Math.max(totalCacheReadTokens, ctx.total_cache_read_tokens);
    }
    if (typeof ctx.cache_hit_ratio_pct === "number" && Number.isFinite(ctx.cache_hit_ratio_pct)) {
      cacheHitRatioPct = ctx.cache_hit_ratio_pct;
    }
    if (isRecord(ctx.tool_calls_by_category)) {
      const nextCategories: Record<string, number> = {};
      for (const [key, val] of Object.entries(ctx.tool_calls_by_category)) {
        if (typeof val === "number" && Number.isFinite(val)) {
          nextCategories[key] = val;
        }
      }
      toolCallsByCategory = nextCategories;
    }
    if (typeof ctx.test_runs_detected === "number" && Number.isFinite(ctx.test_runs_detected)) {
      testRunsDetected = Math.max(testRunsDetected, ctx.test_runs_detected);
    }
  };

  const handlePrepareTurnOutcomes = Effect.fn("NativeEngineAgentLoop.handlePrepareTurnOutcomes")(
    function* (data: Record<string, unknown>) {
      updateUsageFromContextSnapshot(data.context);

      if (isRecord(data.tool_compression)) {
        const count = Number(data.tool_compression.compressed_count ?? 0);
        if (Number.isFinite(count) && count > 0) {
          toolCompressions += 1;
        }
      }

      if (isRecord(data.compacted) && data.compacted.compacted === true) {
        compactions += 1;
        if (
          input.persistCompactionCapsules !== false &&
          input.caller.clientKind !== "outside-mcp" &&
          Option.isSome(brainServiceOpt) &&
          isRecord(data.compacted.capsule)
        ) {
          const capsule = data.compacted.capsule;
          const capsuleId = typeof capsule.capsule_id === "string" ? capsule.capsule_id.trim() : "";
          const compactionIndex = Number(capsule.compaction_index ?? compactions);
          if (capsuleId.length > 0 && !persistedCapsuleIds.has(capsuleId)) {
            const preservedAnchors = asStringArray(capsule.preserved_anchors);
            const referencedFiles = asStringArray(capsule.referenced_files);
            const completedTools = asStringArray(capsule.completed_tools);
            const rawSummary = typeof capsule.summary_text === "string" ? capsule.summary_text : "";
            const capsuleLines: Array<string> = [
              `Compaction Capsule #${compactionIndex} (${capsuleId})`,
              `dropped=${Number(capsule.dropped_messages ?? 0)} tokens=${Number(capsule.tokens_before ?? 0)}->${Number(capsule.tokens_after ?? 0)}`,
            ];
            if (preservedAnchors.length > 0) {
              capsuleLines.push("Anchors:", ...preservedAnchors.map((a) => `- ${a}`));
            }
            if (completedTools.length > 0) {
              capsuleLines.push(
                "Completed Work:",
                ...completedTools.map((t) => `- ${sanitizeUntrustedToolText(t)}`),
              );
            }
            if (referencedFiles.length > 0) {
              capsuleLines.push(`Files: ${referencedFiles.join(", ")}`);
            }
            if (rawSummary.length > 0) {
              capsuleLines.push(
                "Sanitized Summary:",
                sanitizeUntrustedToolText(rawSummary).slice(0, 2_000),
              );
            }
            const savedExit = yield* Effect.result(
              brainServiceOpt.value.upsertMemory({
                id: capsuleId,
                projectId: input.caller.projectId,
                category: "compaction_capsule",
                trust: "system_verified",
                content: capsuleLines.join("\n"),
                tags: [
                  "compaction_capsule",
                  `session:${input.sessionId}`,
                  ...(input.caller.missionId.trim().length > 0
                    ? [`mission:${input.caller.missionId.trim()}`]
                    : []),
                  ...referencedFiles.slice(0, 12),
                ],
                source: `native-engine:compaction:${input.sessionId}:${compactionIndex}`,
              }),
            );
            if (savedExit._tag === "Success") {
              persistedCapsuleIds.add(capsuleId);
              capsulesPersisted.push(capsuleId);
            }
          }
        }
      }
    },
  );

  const loopBody = Effect.gen(function* () {
    let initialReminder = input.systemReminder;
    if (input.recallBrainCapsules !== false && Option.isSome(brainServiceOpt)) {
      const recentResult = yield* Effect.result(
        brainServiceOpt.value.listRecentMemories({
          projectId: input.caller.projectId,
          category: "compaction_capsule",
          limit: 25,
        }),
      );
      if (recentResult._tag === "Success") {
        const sessionTag = `session:${input.sessionId}`.toLowerCase();
        const missionTag =
          input.caller.missionId.trim().length > 0
            ? `mission:${input.caller.missionId.trim()}`.toLowerCase()
            : null;
        const matching = recentResult.success
          .filter((hit) =>
            hit.tags.some((t) => {
              const lower = t.toLowerCase();
              return lower === sessionTag || (missionTag !== null && lower === missionTag);
            }),
          )
          .slice(0, 2);
        if (matching.length > 0) {
          const recalledBlock = matching
            .map(
              (hit) =>
                wrapUntrustedData({
                  source: "brain_capsule",
                  path: hit.id,
                  content: hit.content,
                  nonce: isolationNonce,
                }).wrapped,
            )
            .join("\n\n");
          initialReminder =
            typeof initialReminder === "string" && initialReminder.trim().length > 0
              ? `${initialReminder.trim()}\n\nRecalled Brain Compaction Capsules:\n${recalledBlock}`
              : `Recalled Brain Compaction Capsules:\n${recalledBlock}`;
        }
      }
    }

    let prep = yield* engine.runtimeCommand({
      sessionId: input.sessionId,
      command: "context",
      args: [
        "prepare_turn",
        encodeJsonString({
          content: input.userMessage,
          dialect: requestedDialect,
          ...(initialReminder !== undefined ? { system_reminder: initialReminder } : {}),
          ...(input.keepRecent !== undefined ? { keep_recent: input.keepRecent } : {}),
          ...(input.autoCompressToolsThresholdPct !== undefined
            ? { auto_compress_tools_threshold_pct: input.autoCompressToolsThresholdPct }
            : {}),
          ...(input.autoCompactThresholdPct !== undefined
            ? { auto_compact_threshold_pct: input.autoCompactThresholdPct }
            : {}),
        }),
      ],
    });
    if (typeof prep.data.schema_dialect === "string" && prep.data.schema_dialect.length > 0) {
      resolvedDialectId = prep.data.schema_dialect;
    }
    yield* handlePrepareTurnOutcomes(prep.data);
    const turnStartCount = Number(prep.data.drained_count ?? 0);
    const turnStartIds = asStringArray(prep.data.drained_client_ids);
    if (
      turnStartCount > 0 ||
      turnStartIds.length > 0 ||
      (typeof prep.data.drained_content === "string" && prep.data.drained_content.length > 0)
    ) {
      softInterruptsInjected.push({ point: "turn_start", clientIds: turnStartIds });
    }

    for (let step = 0; step < maxSteps; step += 1) {
      steps = step + 1;

      const history = Array.isArray(prep.data.messages)
        ? (prep.data.messages as ReadonlyArray<HistoryMessage>)
        : [];
      const engineSystemPrompt =
        typeof prep.data.system_prompt === "string" ? prep.data.system_prompt : undefined;
      let tools = Array.isArray(prep.data.tools)
        ? (prep.data.tools as ReadonlyArray<SessionToolDefinition>)
        : [];

      const invokeModelOnce = Effect.fn("NativeEngineAgentLoop.invokeModelOnce")(function* (
        activeTools: ReadonlyArray<SessionToolDefinition>,
      ) {
        // Mandatory fail-closed network authorization and URL binding before every outbound model call.
        yield* routeGate.authorizeBeforeNetwork(input.routeAuth);
        yield* assertEndpointBoundToRouteAuth(input.endpointUrl, input.routeAuth);
        return yield* streamOpenAiSseCompletion({
          endpointUrl: input.endpointUrl,
          bearerToken: input.bearerToken,
          extraHeaders: input.extraHeaders,
          body: {
            model: input.model,
            stream: true,
            stream_options: { include_usage: true },
            messages: toOpenAiMessages(history, {
              systemPrompt: input.systemPromptOverride ?? engineSystemPrompt,
              isolationNonce,
              recordedInjectionKeys,
              injectionSignalsDetected,
            }),
            ...(activeTools.length > 0 ? { tools: toOpenAiTools(activeTools) } : {}),
          },
          onTextDelta: input.onTextDelta,
        });
      });

      let attempt = yield* invokeModelOnce(tools);
      if (!attempt.ok && attempt.status === 400 && tools.length > 0) {
        const recoverRes = yield* engine.runtimeCommand({
          sessionId: input.sessionId,
          command: "swarm",
          args: [
            "schema_recover",
            encodeJsonString({
              dialect: resolvedDialectId ?? requestedDialect,
              error_message: attempt.bodyText,
            }),
          ],
        });
        if (typeof recoverRes.data.dialect_id === "string") {
          resolvedDialectId = recoverRes.data.dialect_id;
        }
        if (recoverRes.data.should_retry === true) {
          const normalizedRes = yield* engine.runtimeCommand({
            sessionId: input.sessionId,
            command: "swarm",
            args: [
              "schema_normalize",
              encodeJsonString({
                dialect: resolvedDialectId ?? requestedDialect,
                tools: tools.map((t) => ({
                  name: t.name,
                  parameters: t.parameters ?? { type: "object", properties: {} },
                })),
              }),
            ],
          });
          const rawNormalizedTools = Array.isArray(normalizedRes.data.tools)
            ? normalizedRes.data.tools
            : null;
          if (rawNormalizedTools) {
            const byName = new Map<string, Record<string, unknown>>();
            for (const item of rawNormalizedTools) {
              if (isRecord(item) && typeof item.name === "string" && isRecord(item.parameters)) {
                byName.set(item.name, item.parameters);
              }
            }
            tools = tools.map((tool) => {
              const nextParams = byName.get(tool.name);
              return nextParams ? { ...tool, parameters: nextParams } : tool;
            });
          }
          schemaRecoveries += 1;
          attempt = yield* invokeModelOnce(tools);
        }
      }

      if (!attempt.ok) {
        const currentIsLocalOrLan = isLocalOrLanEndpointUrl(input.endpointUrl);
        const candidates = input.failoverCandidates ?? [];
        let blockedSilentRemoteFallback = false;
        const filteredCandidates = candidates.filter((candidate) => {
          if (
            currentIsLocalOrLan &&
            input.allowRemoteFallback !== true &&
            candidate.locality === "remote"
          ) {
            blockedSilentRemoteFallback = true;
            return false;
          }
          return true;
        });

        let failoverAdvisory: NativeEngineFailoverAdvisory | undefined;
        if (
          attempt.status === 401 ||
          attempt.status === 403 ||
          attempt.status === 429 ||
          attempt.status >= 500
        ) {
          const failoverRes = yield* Effect.result(
            engine.runtimeCommand({
              sessionId: input.sessionId,
              command: "swarm",
              args: [
                "failover_recommend",
                encodeJsonString({
                  error_message:
                    attempt.bodyText.length > 0
                      ? `HTTP ${attempt.status}: ${attempt.bodyText}`
                      : `HTTP ${attempt.status}`,
                  current_model: input.model,
                  current_provider: input.providerLabel ?? input.routeAuth.driverKind,
                  current_api_method: input.routeAuth.driverKind,
                  ...(attempt.retryAfterHeader !== null
                    ? { retry_after_header: attempt.retryAfterHeader }
                    : {}),
                  ...(attempt.bodyText.length > 0 ? { retry_after_body: attempt.bodyText } : {}),
                  candidates: filteredCandidates.map((c) => ({
                    route_id: c.routeId,
                    model: c.model,
                    provider: c.provider,
                    api_method: c.apiMethod,
                    available: c.available,
                    ...(c.detail !== undefined ? { detail: c.detail } : {}),
                  })),
                }),
              ],
            }),
          );
          if (failoverRes._tag === "Success" && isRecord(failoverRes.success.data)) {
            const data = failoverRes.success.data;
            failoverAdvisory = {
              decision: typeof data.decision === "string" ? data.decision : "none",
              shouldFailover: data.should_failover === true,
              markUnavailable: data.mark_unavailable === true,
              credentialFailure: data.credential_failure === true,
              retryAfterSecs:
                typeof data.retry_after_secs === "number" && Number.isFinite(data.retry_after_secs)
                  ? data.retry_after_secs
                  : null,
              recommendedRouteId:
                typeof data.recommended_route_id === "string" ? data.recommended_route_id : null,
              rankedRouteIds: asStringArray(data.ranked_route_ids),
              blockedSilentRemoteFallback,
            };
          }
        }

        const advisoryNote = failoverAdvisory
          ? ` [failover=${failoverAdvisory.decision} recommended=${failoverAdvisory.recommendedRouteId ?? "none"} retryAfterSecs=${failoverAdvisory.retryAfterSecs ?? "none"} blockedSilentRemoteFallback=${failoverAdvisory.blockedSilentRemoteFallback}]`
          : "";
        return yield* Effect.fail(
          new NativeEngineError(
            "protocol_error",
            `LLM SSE request to '${input.endpointUrl}' failed with HTTP ${attempt.status}${advisoryNote}: ${attempt.bodyText.slice(0, 512)}`,
            {
              httpStatus: attempt.status,
              bodyText: attempt.bodyText,
              retryAfterHeader: attempt.retryAfterHeader,
              failoverAdvisory,
            },
          ),
        );
      }

      const sse = attempt.stream;

      if (sse.usage !== null) {
        lastInputTokens = sse.usage.input;
        totalOutputTokens += sse.usage.output;
        totalCacheReadTokens += sse.usage.cacheReadInput ?? 0;
        const usageRes = yield* engine.runtimeCommand({
          sessionId: input.sessionId,
          command: "context",
          args: [
            "record_usage",
            encodeJsonString({
              input: sse.usage.input,
              output: sse.usage.output,
              ...(sse.usage.cacheReadInput !== undefined
                ? { cache_read_input: sse.usage.cacheReadInput }
                : {}),
              provider: input.providerLabel ?? input.routeAuth.driverKind,
              model: input.model,
            }),
          ],
        });
        updateUsageFromContextSnapshot(usageRes.data);
      }

      if (sse.assistantText.length > 0) {
        finalText = sse.assistantText;
        yield* engine.runtimeCommand({
          sessionId: input.sessionId,
          command: "context",
          args: [
            "append_assistant",
            encodeJsonString({ content: sse.assistantText, emit_events: true }),
          ],
        });
      }

      if (sse.toolCalls.length > 0) {
        let urgentInterruptSkipped = false;
        for (let i = 0; i < sse.toolCalls.length; i += 1) {
          const call = sse.toolCalls[i]!;
          const rawArgs = safeParseToolArguments(call.rawArguments);
          const execRecord = yield* engine.mediateToolCall({
            sessionId: input.sessionId,
            caller: input.caller,
            callId: call.id,
            name: call.name,
            rawArgs,
            auth: input.auth,
            ...(input.toolTimeoutMs !== undefined ? { toolTimeoutMs: input.toolTimeoutMs } : {}),
            ...(input.onBeforeToolExecute !== undefined
              ? {
                  onBeforeToolExecute: () =>
                    input.onBeforeToolExecute!({ callId: call.id, name: call.name }),
                }
              : {}),
          });
          toolExecutions.push(execRecord);

          const remaining = sse.toolCalls.length - (i + 1);
          const urgentDrain = yield* engine.runtimeCommand({
            sessionId: input.sessionId,
            command: "context",
            args: [
              "drain_soft_interrupts",
              encodeJsonString({
                point: "C",
                urgent_only: true,
                ...(remaining > 0 ? { tools_skipped: remaining } : {}),
              }),
            ],
          });
          const urgentCount = Number(urgentDrain.data.drained_count ?? 0);
          const urgentIds = asStringArray(urgentDrain.data.client_ids);
          if (
            urgentCount > 0 ||
            urgentIds.length > 0 ||
            (typeof urgentDrain.data.injected_content === "string" &&
              urgentDrain.data.injected_content.length > 0)
          ) {
            softInterruptsInjected.push({ point: "C", clientIds: urgentIds });
            urgentInterruptSkipped = true;
            break;
          }
        }

        if (!urgentInterruptSkipped) {
          const batchDrain = yield* engine.runtimeCommand({
            sessionId: input.sessionId,
            command: "context",
            args: ["drain_soft_interrupts", encodeJsonString({ point: "D" })],
          });
          const batchCount = Number(batchDrain.data.drained_count ?? 0);
          const batchIds = asStringArray(batchDrain.data.client_ids);
          if (
            batchCount > 0 ||
            batchIds.length > 0 ||
            (typeof batchDrain.data.injected_content === "string" &&
              batchDrain.data.injected_content.length > 0)
          ) {
            softInterruptsInjected.push({ point: "D", clientIds: batchIds });
          }
        }
      } else {
        const endDrain = yield* engine.runtimeCommand({
          sessionId: input.sessionId,
          command: "context",
          args: ["drain_soft_interrupts", encodeJsonString({ point: "B" })],
        });
        const endCount = Number(endDrain.data.drained_count ?? 0);
        const endIds = asStringArray(endDrain.data.client_ids);
        if (
          endCount > 0 ||
          endIds.length > 0 ||
          (typeof endDrain.data.injected_content === "string" &&
            endDrain.data.injected_content.length > 0)
        ) {
          softInterruptsInjected.push({ point: "B", clientIds: endIds });
        } else {
          const finishRes = yield* engine.runtimeCommand({
            sessionId: input.sessionId,
            command: "context",
            args: ["finish_turn", encodeJsonString({})],
          });
          updateUsageFromContextSnapshot(finishRes.data.context);
          turnFinishedCleanly = true;
          return {
            sessionId: input.sessionId,
            finalText,
            steps,
            toolExecutions,
            usage: {
              lastInputTokens,
              totalInputTokens,
              totalOutputTokens,
              totalCacheReadTokens,
              cacheHitRatioPct,
              toolCallsByCategory,
              testRunsDetected,
            },
            toolCompressions,
            compactions,
            schemaDialect: resolvedDialectId,
            schemaRecoveries,
            capsulesPersisted,
            injectionSignalsDetected,
            softInterruptsInjected,
          };
        }
      }

      prep = yield* engine.runtimeCommand({
        sessionId: input.sessionId,
        command: "context",
        args: [
          "prepare_turn",
          encodeJsonString({
            dialect: requestedDialect,
            ...(input.keepRecent !== undefined ? { keep_recent: input.keepRecent } : {}),
            ...(input.autoCompressToolsThresholdPct !== undefined
              ? { auto_compress_tools_threshold_pct: input.autoCompressToolsThresholdPct }
              : {}),
            ...(input.autoCompactThresholdPct !== undefined
              ? { auto_compact_threshold_pct: input.autoCompactThresholdPct }
              : {}),
          }),
        ],
      });
      yield* handlePrepareTurnOutcomes(prep.data);
    }

    yield* engine.runtimeCommand({
      sessionId: input.sessionId,
      command: "context",
      args: [
        "finish_turn",
        encodeJsonString({ error_message: `agent loop reached maxSteps (${maxSteps})` }),
      ],
    });
    turnFinishedCleanly = true;
    return yield* Effect.fail(
      new NativeEngineError(
        "protocol_error",
        `NativeEngineAgentLoop exceeded maxSteps (${maxSteps})`,
      ),
    );
  });

  return yield* loopBody.pipe(
    Effect.onExit((exit) => {
      if (turnFinishedCleanly || Exit.isSuccess(exit)) {
        return Effect.void;
      }
      return engine
        .runtimeCommand({
          sessionId: input.sessionId,
          command: "context",
          args: [
            "finish_turn",
            encodeJsonString({
              interrupted: true,
              error_message: "agent loop terminated abnormally",
            }),
          ],
        })
        .pipe(Effect.ignore);
    }),
  );
});
