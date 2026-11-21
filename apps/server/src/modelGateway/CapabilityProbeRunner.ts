/**
 * Z-11: first capability probe sketch for local OpenAI-compatible routes.
 * Measures tool_calls (and optionally json_schema); fail closed on network/error.
 */

import {
  ModelRouteRegistry,
  type LocalOpenAiCompatibleRoute,
  type ProbeOutcome,
  type RouteProbeResult,
} from "./ModelRouteRegistry.ts";

export type ProbeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type CapabilityProbeOptions = {
  /** Default 2_500ms — probes must not hang the gateway. */
  readonly timeoutMs?: number;
  /** Injected for unit tests; defaults to global fetch. */
  readonly fetch?: ProbeFetch;
  /** When true, also POST a json_schema structured-output probe. */
  readonly checkJsonSchema?: boolean;
  /** Model id sent to /chat/completions; local servers usually ignore or require one. */
  readonly model?: string;
};

const DEFAULT_TIMEOUT_MS = 2_500;

const TOOL_NAME = "probe_ping";

function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/chat/completions`;
}

async function postChatCompletions(
  baseUrl: string,
  body: Record<string, unknown>,
  options: {
    readonly timeoutMs: number;
    readonly fetch: ProbeFetch;
  },
): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetch(chatCompletionsUrl(baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false };
    const json: unknown = await response.json();
    return { ok: true, json };
  } catch {
    // Network, timeout, abort, or non-JSON — fail closed.
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

function messageFromCompletion(json: unknown): Record<string, unknown> | null {
  if (json === null || typeof json !== "object") return null;
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (first === null || typeof first !== "object") return null;
  const message = (first as { message?: unknown }).message;
  if (message === null || typeof message !== "object") return null;
  return message as Record<string, unknown>;
}

function hasForcedToolCall(json: unknown): boolean {
  const message = messageFromCompletion(json);
  if (!message) return false;
  const toolCalls = message.tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return false;
  return toolCalls.some((call) => {
    if (call === null || typeof call !== "object") return false;
    const fn = (call as { function?: unknown }).function;
    if (fn === null || typeof fn !== "object") return false;
    return (fn as { name?: unknown }).name === TOOL_NAME;
  });
}

function hasValidJsonSchemaPayload(json: unknown): boolean {
  const message = messageFromCompletion(json);
  if (!message) return false;
  const content = message.content;
  if (typeof content !== "string" || content.trim().length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(content);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof (parsed as { ok?: unknown }).ok === "boolean"
    );
  } catch {
    return false;
  }
}

function toolCallsProbeBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: "user", content: "Call the probe_ping tool with message hello." }],
    tools: [
      {
        type: "function",
        function: {
          name: TOOL_NAME,
          description: "Z-11 capability probe: echo a message.",
          parameters: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
          },
        },
      },
    ],
    tool_choice: { type: "function", function: { name: TOOL_NAME } },
  };
}

function jsonSchemaProbeBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: "user", content: 'Reply with JSON matching the schema: {"ok": true}.' }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "probe_result",
        strict: true,
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      },
    },
  };
}

/**
 * Probe a local OpenAI-compatible baseURL for tool_calls (required) and
 * optionally json_schema. Any transport or parse failure → fail (never unprobed
 * after a run attempt).
 */
export async function probeLocalOpenAiCompatible(
  baseUrl: string,
  options: CapabilityProbeOptions = {},
): Promise<Pick<RouteProbeResult, "tool_calls" | "json_schema" | "latency_p50_ms">> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const model = options.model ?? "probe-model";
  const started = Date.now();

  const toolResult = await postChatCompletions(baseUrl, toolCallsProbeBody(model), {
    timeoutMs,
    fetch: fetchImpl,
  });
  const tool_calls: ProbeOutcome =
    toolResult.ok && hasForcedToolCall(toolResult.json) ? "pass" : "fail";

  let json_schema: ProbeOutcome = "unprobed";
  if (options.checkJsonSchema) {
    const schemaResult = await postChatCompletions(baseUrl, jsonSchemaProbeBody(model), {
      timeoutMs,
      fetch: fetchImpl,
    });
    json_schema = schemaResult.ok && hasValidJsonSchemaPayload(schemaResult.json) ? "pass" : "fail";
  }

  const latency_p50_ms = tool_calls === "pass" ? Date.now() - started : null;

  return { tool_calls, json_schema, latency_p50_ms };
}

/**
 * Run probes for a local route and write measured fields into the registry.
 * Returns the updated probe record, or null if the route is missing / wrong kind.
 */
export async function probeAndRecordLocalRoute(
  registry: ModelRouteRegistry,
  routeId: string,
  options: CapabilityProbeOptions = {},
): Promise<RouteProbeResult | null> {
  const route = registry.get(routeId);
  if (!route || route.kind !== "local_openai_compatible") return null;

  const measured = await probeLocalOpenAiCompatible(route.baseUrl, options);
  return registry.recordProbe(routeId, {
    tool_calls: measured.tool_calls,
    json_schema: measured.json_schema,
    latency_p50_ms: measured.latency_p50_ms,
  });
}

/** Convenience: probe from a route record without a registry lookup. */
export async function probeLocalRoute(
  route: LocalOpenAiCompatibleRoute,
  options: CapabilityProbeOptions = {},
): Promise<Pick<RouteProbeResult, "tool_calls" | "json_schema" | "latency_p50_ms">> {
  return probeLocalOpenAiCompatible(route.baseUrl, {
    ...options,
    model: options.model ?? route.id,
  });
}
