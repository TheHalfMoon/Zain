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

export type LocalRuntimeKind = "ollama" | "llama_cpp" | "mlx" | "openai_compatible" | "unknown";

export type LocalRuntimeMetadata = {
  readonly runtimeKind: LocalRuntimeKind;
  readonly contextTokens: number | null;
  readonly discoveredModel: string | null;
};

export type CapabilityProbeOptions = {
  /** Default 2_500ms — probes must not hang the gateway. */
  readonly timeoutMs?: number;
  /** Injected for unit tests; defaults to global fetch. */
  readonly fetch?: ProbeFetch;
  /** When true, also POST a json_schema structured-output probe. */
  readonly checkJsonSchema?: boolean;
  /** When true, also POST a fill-in-the-middle /completions probe. */
  readonly checkFim?: boolean;
  /**
   * When true, probe local runtime endpoints (/api/show, /props, /v1/models) even if
   * tool_calls/fim failed. Defaults to running automatically whenever tool_calls or fim passes.
   */
  readonly detectContextTokens?: boolean;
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

function originRootUrl(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function validContextTokens(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    return value >= 256 && value <= 4_194_304 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isInteger(parsed) && parsed >= 256 && parsed <= 4_194_304 ? parsed : null;
  }
  return null;
}

function parseOllamaShowMetadata(json: unknown): number | null {
  if (json === null || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  if (typeof obj.parameters === "string") {
    const match = /\bnum_ctx\s+(\d+)\b/i.exec(obj.parameters);
    if (match?.[1]) {
      const fromParam = validContextTokens(match[1]);
      if (fromParam !== null) return fromParam;
    }
  }
  const modelInfo = obj.model_info;
  if (modelInfo !== null && typeof modelInfo === "object") {
    for (const [key, val] of Object.entries(modelInfo as Record<string, unknown>)) {
      if (key.toLowerCase().endsWith(".context_length") || key.toLowerCase() === "context_length") {
        const parsed = validContextTokens(val);
        if (parsed !== null) return parsed;
      }
    }
  }
  return null;
}

function parseLlamaCppPropsMetadata(json: unknown): number | null {
  if (json === null || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const defaults = obj.default_generation_settings;
  if (defaults !== null && typeof defaults === "object") {
    const nested = validContextTokens((defaults as { n_ctx?: unknown }).n_ctx);
    if (nested !== null) return nested;
  }
  return validContextTokens(obj.n_ctx ?? obj.context_length);
}

function pickModelsEntryMetadata(
  json: unknown,
  preferredModel: string | null,
  serverHeader: string | null,
): {
  readonly modelId: string | null;
  readonly contextTokens: number | null;
  readonly isMlx: boolean;
} {
  if (json === null || typeof json !== "object") {
    return { modelId: null, contextTokens: null, isMlx: false };
  }
  const data = (json as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) {
    return { modelId: null, contextTokens: null, isMlx: false };
  }
  const entries = data.filter(
    (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
  );
  const preferredLower = preferredModel?.trim().toLowerCase() ?? null;
  const chosen =
    (preferredLower
      ? entries.find(
          (entry) =>
            typeof entry.id === "string" && entry.id.trim().toLowerCase() === preferredLower,
        )
      : undefined) ??
    entries.find(
      (entry) => typeof entry.id === "string" && !entry.id.toLowerCase().includes("embed"),
    ) ??
    entries[0];

  if (!chosen) {
    return { modelId: null, contextTokens: null, isMlx: false };
  }

  const modelId = typeof chosen.id === "string" ? chosen.id : null;
  const meta =
    chosen.meta !== null && typeof chosen.meta === "object"
      ? (chosen.meta as Record<string, unknown>)
      : null;
  const contextTokens =
    validContextTokens(chosen.context_length) ??
    validContextTokens(chosen.max_model_len) ??
    validContextTokens(chosen.max_context_length) ??
    validContextTokens(chosen.n_ctx) ??
    validContextTokens(meta?.n_ctx_train) ??
    validContextTokens(meta?.context_length);
  const ownedBy = typeof chosen.owned_by === "string" ? chosen.owned_by.toLowerCase() : "";
  const idLower = modelId?.toLowerCase() ?? "";
  const serverLower = serverHeader?.toLowerCase() ?? "";
  const isMlx = ownedBy.includes("mlx") || idLower.includes("mlx") || serverLower.includes("mlx");

  return { modelId, contextTokens, isMlx };
}

async function fetchJsonWithHeader(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
): Promise<{ readonly json: unknown; readonly serverHeader: string | null } | null> {
  try {
    const response = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const serverHeader = response.headers.get("server");
    const json: unknown = await response.json();
    return { json, serverHeader };
  } catch {
    return null;
  }
}

/**
 * Introspect a local OpenAI-compatible runtime (Ollama `/api/show`, llama.cpp `/props`,
 * or MLX/OpenAI `/v1/models`) to discover `context_tokens` (`num_ctx` / `n_ctx`) and runtime kind.
 * Fails closed to `{ runtimeKind: "unknown", contextTokens: null, discoveredModel: null }`.
 */
export async function detectLocalRuntimeMetadata(
  baseUrl: string,
  options: {
    readonly timeoutMs?: number;
    readonly fetch?: ProbeFetch;
    readonly model?: string | null;
  } = {},
): Promise<LocalRuntimeMetadata> {
  const rawTimeout = options.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.trunc(rawTimeout), 1_500)
      : 1_500;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const origin = originRootUrl(baseUrl);
  if (!origin) {
    return { runtimeKind: "unknown", contextTokens: null, discoveredModel: null };
  }
  const explicitModel =
    typeof options.model === "string" && options.model.trim().length > 0
      ? options.model.trim()
      : null;

  const tryOllamaShow = async (modelName: string): Promise<number | null> => {
    if (!origin) return null;
    const res = await fetchJsonWithHeader(
      `${origin}/api/show`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ model: modelName }),
      },
      timeoutMs,
      fetchImpl,
    );
    return res ? parseOllamaShowMetadata(res.json) : null;
  };

  if (explicitModel) {
    const ollamaCtx = await tryOllamaShow(explicitModel);
    if (ollamaCtx !== null) {
      return {
        runtimeKind: "ollama",
        contextTokens: ollamaCtx,
        discoveredModel: explicitModel,
      };
    }
  }

  if (origin) {
    const propsRes = await fetchJsonWithHeader(
      `${origin}/props`,
      {
        method: "GET",
        headers: { accept: "application/json" },
      },
      timeoutMs,
      fetchImpl,
    );
    const llamaCtx = propsRes ? parseLlamaCppPropsMetadata(propsRes.json) : null;
    if (llamaCtx !== null) {
      return {
        runtimeKind: "llama_cpp",
        contextTokens: llamaCtx,
        discoveredModel: explicitModel,
      };
    }
  }

  const modelsRes = await fetchJsonWithHeader(
    modelsUrl(baseUrl),
    {
      method: "GET",
      headers: { accept: "application/json" },
    },
    timeoutMs,
    fetchImpl,
  );
  if (modelsRes) {
    const parsedModels = pickModelsEntryMetadata(
      modelsRes.json,
      explicitModel,
      modelsRes.serverHeader,
    );
    if (parsedModels.contextTokens !== null) {
      return {
        runtimeKind: parsedModels.isMlx ? "mlx" : "openai_compatible",
        contextTokens: parsedModels.contextTokens,
        discoveredModel: parsedModels.modelId ?? explicitModel,
      };
    }
    if (!explicitModel && parsedModels.modelId) {
      const ollamaCtx = await tryOllamaShow(parsedModels.modelId);
      if (ollamaCtx !== null) {
        return {
          runtimeKind: "ollama",
          contextTokens: ollamaCtx,
          discoveredModel: parsedModels.modelId,
        };
      }
      return {
        runtimeKind: parsedModels.isMlx ? "mlx" : "openai_compatible",
        contextTokens: null,
        discoveredModel: parsedModels.modelId,
      };
    }
  }

  return {
    runtimeKind: "unknown",
    contextTokens: null,
    discoveredModel: explicitModel,
  };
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
): Promise<
  Pick<
    RouteProbeResult,
    "tool_calls" | "json_schema" | "fim" | "context_tokens" | "latency_p50_ms"
  > & { readonly runtimeKind: LocalRuntimeKind }
> {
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

  let context_tokens: number | null = null;
  let runtimeKind: LocalRuntimeKind = "unknown";
  if (tool_calls === "pass" || fim === "pass" || options.detectContextTokens === true) {
    const meta = await detectLocalRuntimeMetadata(baseUrl, {
      timeoutMs: Math.min(timeoutMs, 1_500),
      fetch: fetchImpl,
      model: options.model ?? (resolvedModel !== "probe-model" ? resolvedModel : null),
    });
    context_tokens = meta.contextTokens;
    runtimeKind = meta.runtimeKind;
  }

  const latency_p50_ms =
    tool_calls === "pass" ? Math.round(performance.now() - started) : fimLatencyMs;

  return { tool_calls, json_schema, fim, context_tokens, latency_p50_ms, runtimeKind };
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
    ...(measured.context_tokens !== null ? { context_tokens: measured.context_tokens } : {}),
    latency_p50_ms: measured.latency_p50_ms,
  });
}

/** Convenience: probe from a route record without a registry lookup. */
export async function probeLocalRoute(
  route: LocalOpenAiCompatibleRoute,
  options: CapabilityProbeOptions = {},
): Promise<
  Pick<
    RouteProbeResult,
    "tool_calls" | "json_schema" | "fim" | "context_tokens" | "latency_p50_ms"
  > & { readonly runtimeKind: LocalRuntimeKind }
> {
  return probeLocalOpenAiCompatible(route.baseUrl, {
    ...options,
    model: options.model ?? route.id,
  });
}
