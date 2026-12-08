import type { DeskGateCaller, DeskGateEffectAuth } from "@thehalfmoon/deskgate";
import type { HistoryMessage, SessionToolDefinition } from "@thehalfmoon/native-engine-client";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

import {
  classifyProjectDataClass,
  hostedRouteId,
  ModelRouteAuthorizationError,
  ModelRouteGate,
  type AuthorizeBeforeNetworkInput,
} from "../modelGateway/ModelRouteGate.ts";
import {
  NativeEngineError,
  NativeEngineService,
  type MediatedToolExecutionRecord,
} from "./NativeEngineService.ts";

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
  readonly bearerToken?: string | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly maxSteps?: number | undefined;
  readonly toolTimeoutMs?: number | undefined;
  readonly keepRecent?: number | undefined;
  readonly autoCompactThresholdPct?: number | undefined;
  readonly onTextDelta?: ((delta: string) => Effect.Effect<void> | void) | undefined;
  readonly onBeforeToolExecute?:
    | ((tool: { readonly callId: string; readonly name: string }) => Effect.Effect<void>)
    | undefined;
}

export interface NativeEngineLoopUsageTotals {
  readonly lastInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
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
  readonly compactions: number;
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
  systemPrompt?: string,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (typeof systemPrompt === "string" && systemPrompt.trim().length > 0) {
    out.push({ role: "system", content: systemPrompt });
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
      out.push({
        role: "tool",
        tool_call_id: row.tool.id,
        content: row.content,
      });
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

const streamOpenAiSseCompletion = Effect.fn("NativeEngineAgentLoop.streamOpenAiSseCompletion")(
  function* (input: {
    readonly endpointUrl: string;
    readonly bearerToken?: string | undefined;
    readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
    readonly body: Record<string, unknown>;
    readonly onTextDelta?: ((delta: string) => Effect.Effect<void> | void) | undefined;
  }): Effect.fn.Return<SseStreamOutcome, NativeEngineError, HttpClient.HttpClient> {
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

    const response = yield* httpClient.execute(req).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError(
        (err) =>
          new NativeEngineError(
            "protocol_error",
            `LLM SSE request to '${input.endpointUrl}' failed: ${String(err)}`,
            err,
          ),
      ),
    );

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
      assistantText: state.text,
      toolCalls,
      finishReason: state.finishReason,
      usage: state.usage,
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
  const maxSteps = Math.max(1, input.maxSteps ?? 8);

  const toolExecutions: Array<
    MediatedToolExecutionRecord & { readonly truncated: boolean; readonly omittedBytes: number }
  > = [];
  const softInterruptsInjected: Array<{
    readonly point: string;
    readonly clientIds: ReadonlyArray<string>;
  }> = [];

  let compactions = 0;
  let lastInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let finalText = "";
  let steps = 0;
  let turnFinishedCleanly = false;

  const loopBody = Effect.gen(function* () {
    let prep = yield* engine.runtimeCommand({
      sessionId: input.sessionId,
      command: "context",
      args: [
        "prepare_turn",
        encodeJsonString({
          content: input.userMessage,
          ...(input.systemReminder !== undefined ? { system_reminder: input.systemReminder } : {}),
          ...(input.keepRecent !== undefined ? { keep_recent: input.keepRecent } : {}),
          ...(input.autoCompactThresholdPct !== undefined
            ? { auto_compact_threshold_pct: input.autoCompactThresholdPct }
            : {}),
        }),
      ],
    });
    if (isRecord(prep.data.compacted) && prep.data.compacted.compacted === true) {
      compactions += 1;
    }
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

      // Mandatory fail-closed network authorization and URL binding before every outbound model call.
      yield* routeGate.authorizeBeforeNetwork(input.routeAuth);
      yield* assertEndpointBoundToRouteAuth(input.endpointUrl, input.routeAuth);

      const history = Array.isArray(prep.data.messages)
        ? (prep.data.messages as ReadonlyArray<HistoryMessage>)
        : [];
      const engineSystemPrompt =
        typeof prep.data.system_prompt === "string" ? prep.data.system_prompt : undefined;
      const tools = Array.isArray(prep.data.tools)
        ? (prep.data.tools as ReadonlyArray<SessionToolDefinition>)
        : [];

      const sse = yield* streamOpenAiSseCompletion({
        endpointUrl: input.endpointUrl,
        bearerToken: input.bearerToken,
        extraHeaders: input.extraHeaders,
        body: {
          model: input.model,
          stream: true,
          stream_options: { include_usage: true },
          messages: toOpenAiMessages(history, input.systemPromptOverride ?? engineSystemPrompt),
          ...(tools.length > 0 ? { tools: toOpenAiTools(tools) } : {}),
        },
        onTextDelta: input.onTextDelta,
      });

      if (sse.usage !== null) {
        lastInputTokens = sse.usage.input;
        totalOutputTokens += sse.usage.output;
        totalCacheReadTokens += sse.usage.cacheReadInput ?? 0;
        yield* engine.runtimeCommand({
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
          yield* engine.runtimeCommand({
            sessionId: input.sessionId,
            command: "context",
            args: ["finish_turn", encodeJsonString({})],
          });
          turnFinishedCleanly = true;
          return {
            sessionId: input.sessionId,
            finalText,
            steps,
            toolExecutions,
            usage: {
              lastInputTokens,
              totalOutputTokens,
              totalCacheReadTokens,
            },
            compactions,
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
            ...(input.keepRecent !== undefined ? { keep_recent: input.keepRecent } : {}),
            ...(input.autoCompactThresholdPct !== undefined
              ? { auto_compact_threshold_pct: input.autoCompactThresholdPct }
              : {}),
          }),
        ],
      });
      if (isRecord(prep.data.compacted) && prep.data.compacted.compacted === true) {
        compactions += 1;
      }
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
