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
  /** When true, also POST a fill-in-the-middle /completions probe. */
  readonly checkFim?: boolean;
  /** Model id sent to /chat/completions; local servers usually ignore or require one. */
  readonly model?: string;
};

const DEFAULT_TIMEOUT_MS = 2_500;

const TOOL_NAME = "probe_ping";

function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/chat/completions`;
}

function completionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/completions`;
}

function modelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/models`;
}

async function postChatCompletions(
  endpointUrl: string,
  body: Record<string, unknown>,
  options: {
    readonly timeoutMs: number;
    readonly fetch: ProbeFetch;
  },
): Promise<{ readonly ok: true; readonly json: unknown } | { readonly ok: false }> {
  try {
    const response = await options.fetch(endpointUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      redirect: "error",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) return { ok: false };
    const json: unknown = await response.json();
    return { ok: true, json };
  } catch {
    // Network, timeout, abort, or non-JSON — fail closed.
    return { ok: false };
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

function hasValidFimCompletion(json: unknown): boolean {
  if (json === null || typeof json !== "object") return false;
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const first = choices[0];
  if (first === null || typeof first !== "object") return false;
  const text = (first as { text?: unknown }).text;
  return typeof text === "string" && text.trim().length > 0;
}

function fimProbeBody(model: string): Record<string, unknown> {
  return {
    model,
    prompt: "export function add(a: number, b: number): number {\n  return ",
    suffix: ";\n}\n",
    max_tokens: 16,
    temperature: 0,
    stop: ["\n\n"],
  };
}

export async function discoverLocalModelId(
  baseUrl: string,
  options: { readonly timeoutMs?: number; readonly fetch?: ProbeFetch } = {},
): Promise<string | null> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 1_200;
  try {
    const response = await fetchImpl(modelsUrl(baseUrl), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const json: unknown = await response.json();
    if (json === null || typeof json !== "object") return null;
    const data = (json as { data?: unknown }).data;
    if (!Array.isArray(data)) return null;
    const ids = data
      .map((entry) =>
        entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
          ? (entry as { id: string }).id
          : null,
      )
      .filter((id): id is string => id !== null && !id.toLowerCase().includes("embed"));
    if (ids.length === 0) return null;
    return ids.find((id) => id.toLowerCase().includes("coder")) ?? ids[0] ?? null;
  } catch {
    return null;
  }
}

export async function probeLocalFimOnly(
  baseUrl: string,
  options: {
    readonly timeoutMs?: number;
    readonly fetch?: ProbeFetch;
    readonly model?: string;
  } = {},
): Promise<{ readonly fim: ProbeOutcome; readonly latencyMs: number | null }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const model =
    options.model ??
    (await discoverLocalModelId(baseUrl, {
      timeoutMs: Math.min(timeoutMs, 1_200),
      fetch: fetchImpl,
    })) ??
    "probe-model";
  const started = performance.now();
  const fimResult = await postChatCompletions(completionsUrl(baseUrl), fimProbeBody(model), {
    timeoutMs,
    fetch: fetchImpl,
  });
  const ok = fimResult.ok && hasValidFimCompletion(fimResult.json);
  return {
    fim: ok ? "pass" : "fail",
    latencyMs: ok ? Math.round(performance.now() - started) : null,
  };
}

/**
 * Probe a local OpenAI-compatible baseURL for tool_calls (required) and
 * optionally json_schema / fim. Any transport or parse failure → fail (never unprobed
 * after a run attempt).
 */
export async function probeLocalOpenAiCompatible(
  baseUrl: string,
  options: CapabilityProbeOptions = {},
): Promise<Pick<RouteProbeResult, "tool_calls" | "json_schema" | "fim" | "latency_p50_ms">> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const resolvedModel =
    options.model ??
    (options.checkFim
      ? await discoverLocalModelId(baseUrl, {
          timeoutMs: Math.min(timeoutMs, 1_000),
          fetch: fetchImpl,
        })
      : null) ??
    "probe-model";
  const started = performance.now();

  const toolResult = await postChatCompletions(
    chatCompletionsUrl(baseUrl),
    toolCallsProbeBody(resolvedModel),
    {
      timeoutMs,
      fetch: fetchImpl,
    },
  );
  const tool_calls: ProbeOutcome =
    toolResult.ok && hasForcedToolCall(toolResult.json) ? "pass" : "fail";

  let json_schema: ProbeOutcome = "unprobed";
  if (options.checkJsonSchema) {
    const schemaResult = await postChatCompletions(
      chatCompletionsUrl(baseUrl),
      jsonSchemaProbeBody(resolvedModel),
      {
        timeoutMs,
        fetch: fetchImpl,
      },
    );
    json_schema = schemaResult.ok && hasValidJsonSchemaPayload(schemaResult.json) ? "pass" : "fail";
  }

  let fim: ProbeOutcome = "unprobed";
  let fimLatencyMs: number | null = null;
  if (options.checkFim) {
    const fimStarted = performance.now();
    const fimResult = await postChatCompletions(
      completionsUrl(baseUrl),
      fimProbeBody(resolvedModel),
      {
        timeoutMs,
        fetch: fetchImpl,
      },
    );
    const fimOk = fimResult.ok && hasValidFimCompletion(fimResult.json);
    fim = fimOk ? "pass" : "fail";
    if (fimOk) {
      fimLatencyMs = Math.round(performance.now() - fimStarted);
    }
  }

  const latency_p50_ms =
    tool_calls === "pass" ? Math.round(performance.now() - started) : fimLatencyMs;

  return { tool_calls, json_schema, fim, latency_p50_ms };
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
    ...(measured.fim !== "unprobed" ? { fim: measured.fim } : {}),
    latency_p50_ms: measured.latency_p50_ms,
  });
}

/** Convenience: probe from a route record without a registry lookup. */
export async function probeLocalRoute(
  route: LocalOpenAiCompatibleRoute,
  options: CapabilityProbeOptions = {},
): Promise<Pick<RouteProbeResult, "tool_calls" | "json_schema" | "fim" | "latency_p50_ms">> {
  return probeLocalOpenAiCompatible(route.baseUrl, {
    ...options,
    model: options.model ?? route.id,
  });
}
