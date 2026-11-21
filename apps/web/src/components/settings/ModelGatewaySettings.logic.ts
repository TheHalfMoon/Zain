import type {
  ModelGatewayListRoutesSource,
  ModelRouteProbe,
  ModelRouteSummary,
} from "@thehalfmoon/contracts";

/** Client-local provisional defaults when the RPC is unreachable. */
export const CLIENT_DEFAULT_MODEL_ROUTES: ReadonlyArray<ModelRouteSummary> = [
  {
    id: "local:openai-compatible:default",
    kind: "local_openai_compatible",
    label: "Local OpenAI-compatible",
    data_classes_allowed: ["public", "private-plan", "private-code"],
    probe: {
      tool_calls: "unprobed",
      json_schema: "unprobed",
      context_tokens: null,
      fim: "unprobed",
      latency_p50_ms: null,
      locality: "local",
    },
    maxTokensPerSession: 500_000,
    maxDurationMs: 1_800_000,
    baseUrl: "http://127.0.0.1:11434/v1",
  },
  {
    id: "hosted:codex",
    kind: "hosted_agent",
    label: "codex",
    data_classes_allowed: ["public", "private-plan", "private-code"],
    probe: {
      tool_calls: "unprobed",
      json_schema: "unprobed",
      context_tokens: null,
      fim: "unprobed",
      latency_p50_ms: null,
      locality: "remote",
    },
    maxTokensPerSession: 500_000,
    maxDurationMs: 1_800_000,
    driverKind: "codex",
  },
];

export function formatModelRouteProbeLine(probe: ModelRouteProbe): string {
  const latency =
    probe.latency_p50_ms === null ? "latency n/a" : `latency_p50 ${probe.latency_p50_ms}ms`;
  const context = probe.context_tokens === null ? "context n/a" : `context ${probe.context_tokens}`;
  return `tool_calls ${probe.tool_calls} · json_schema ${probe.json_schema} · fim ${probe.fim} · ${context} · ${latency} · ${probe.locality}`;
}

export function formatModelRouteSourceNote(source: ModelGatewayListRoutesSource): string {
  return source === "registry"
    ? "Loaded from the server in-memory route registry."
    : "Provisional in-memory defaults: founder-configured routes are not persisted yet.";
}

/** Settings Probe is local OpenAI-compatible only; hosted fails closed on the server. */
export function canProbeModelRoute(route: Pick<ModelRouteSummary, "kind">): boolean {
  return route.kind === "local_openai_compatible";
}
