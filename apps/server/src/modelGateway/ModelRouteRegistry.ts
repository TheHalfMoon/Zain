/**
 * Z-11: typed model routes with data_classes_allowed, probe fields, and session budgets.
 * authorizeRoute fails closed for unknown classes or unmet probe needs.
 */

import { defaultBudgetFields, type ModelRouteBudgetLimits } from "./ModelRouteBudget.ts";

/** Founder-visible data classes (06-MODELS §2). `secrets` is never allowed on a route. */
export const KNOWN_DATA_CLASSES = ["public", "private-plan", "private-code", "secrets"] as const;
export type DataClass = (typeof KNOWN_DATA_CLASSES)[number];

/** Classes a route may be marked for. Secrets are stripped / never routed. */
export type AllowableDataClass = Exclude<DataClass, "secrets">;

export const ALLOWABLE_DATA_CLASSES = ["public", "private-plan", "private-code"] as const;

export type ProbeOutcome = "pass" | "fail" | "unprobed";

/** Measured locality of the endpoint (06-MODELS §2). */
export type RouteLocality = "local" | "lan" | "remote";

/**
 * Probe results filled by the probe runner — never assumed from the model name.
 * Fields mirror the capability record in 06-MODELS §2 / Z-11 deliverables.
 */
export type RouteProbeResult = {
  readonly tool_calls: ProbeOutcome;
  readonly json_schema: ProbeOutcome;
  readonly context_tokens: number | null;
  readonly fim: ProbeOutcome;
  readonly latency_p50_ms: number | null;
  readonly locality: RouteLocality;
};

export type ModelRouteKind = "local_openai_compatible" | "hosted_agent";

/** Raw OpenAI-compatible endpoint (Ollama, llama.cpp, LM Studio, authorized remote). */
export type LocalOpenAiCompatibleRoute = {
  readonly id: string;
  readonly kind: "local_openai_compatible";
  readonly label: string;
  /** Base URL for chat/completions (tool loop still runs via OpenCode worker). */
  readonly baseUrl: string;
  /** Owning process image path when pinned; null when using allowlist / session token. */
  readonly processImage: string | null;
  /**
   * Allowed listener image basenames (Windows-first), e.g. `ollama.exe`.
   * Empty → binding falls back to `processImage` basename or defaults at check time.
   */
  readonly allowedProcessImageNames: ReadonlyArray<string>;
  /**
   * Per-session token the runtime was started with. When set, a matching presented
   * token (header/query/gate input) authorizes without process-image match.
   */
  readonly sessionToken: string | null;
  readonly data_classes_allowed: ReadonlyArray<AllowableDataClass>;
  readonly probe: RouteProbeResult;
} & ModelRouteBudgetLimits;

/** Hosted agent CLI (Codex, ACP family) with its own T3 adapter. */
export type HostedAgentRoute = {
  readonly id: string;
  readonly kind: "hosted_agent";
  readonly label: string;
  /** Provider driver id (e.g. codex, acpRegistry, opencode). */
  readonly driverKind: string;
  /** Effective base URL when known; checked pre-session against authorization. */
  readonly effectiveBaseUrl: string | null;
  readonly data_classes_allowed: ReadonlyArray<AllowableDataClass>;
  readonly probe: RouteProbeResult;
} & ModelRouteBudgetLimits;

/** Re-export for callers constructing routes. */
export { defaultBudgetFields };

export type ModelRouteRecord = LocalOpenAiCompatibleRoute | HostedAgentRoute;

export type TaskCapabilityNeed = "tool_calls" | "json_schema" | "fim";

export type RouteAuthorizationRequest = {
  /** Caller-supplied class string; unknown values fail closed. */
  readonly dataClass: string;
  /** Capabilities the task requires (e.g. agent_edit → tool_calls). */
  readonly requiredCapabilities: ReadonlyArray<TaskCapabilityNeed>;
};

export type RouteAuthorizationOk = {
  readonly ok: true;
  readonly routeId: string;
};

export type RouteAuthorizationErr = {
  readonly ok: false;
  readonly reason: string;
};

export type RouteAuthorizationResult = RouteAuthorizationOk | RouteAuthorizationErr;

export type RouteSelectionRequest = RouteAuthorizationRequest & {
  readonly minContextTokens?: number;
  /** Default false: never silently fall back from local/LAN to remote/paid routes. */
  readonly allowRemoteFallback?: boolean;
  readonly excludeRouteIds?: ReadonlyArray<string>;
};

export type RouteSelectionOk = {
  readonly ok: true;
  readonly route: ModelRouteRecord;
  readonly rankedRouteIds: ReadonlyArray<string>;
  readonly fallbackUsed: boolean;
};

export type RouteSelectionErr = {
  readonly ok: false;
  readonly reason: string;
  readonly blockedRemoteRouteIds: ReadonlyArray<string>;
};

export type RouteSelectionResult = RouteSelectionOk | RouteSelectionErr;

function localityRank(locality: RouteLocality): number {
  switch (locality) {
    case "local":
      return 0;
    case "lan":
      return 1;
    case "remote":
      return 2;
  }
}

function compareCodePoint(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function finiteOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null;
}

function compareRankedRoutes(a: ModelRouteRecord, b: ModelRouteRecord): number {
  const locDiff = localityRank(a.probe.locality) - localityRank(b.probe.locality);
  if (locDiff !== 0) return locDiff;

  const latA = finiteOrNull(a.probe.latency_p50_ms);
  const latB = finiteOrNull(b.probe.latency_p50_ms);
  if (latA !== null && latB !== null && latA !== latB) return latA - latB;
  if (latA !== null && latB === null) return -1;
  if (latA === null && latB !== null) return 1;

  const ctxA = finiteOrNull(a.probe.context_tokens);
  const ctxB = finiteOrNull(b.probe.context_tokens);
  if (ctxA !== null && ctxB !== null && ctxA !== ctxB) return ctxB - ctxA;
  if (ctxA !== null && ctxB === null) return -1;
  if (ctxA === null && ctxB !== null) return 1;

  return compareCodePoint(a.id, b.id);
}

/**
 * Deterministic local-first candidate selection (`local -> lan -> remote`).
 * Never silently falls back to `remote` unless `allowRemoteFallback === true`.
 */
export function selectBestRoute(
  routes: ReadonlyArray<ModelRouteRecord>,
  request: RouteSelectionRequest,
): RouteSelectionResult {
  if (!isKnownDataClass(request.dataClass)) {
    return {
      ok: false,
      reason: `Unknown data class refused: ${JSON.stringify(request.dataClass)}`,
      blockedRemoteRouteIds: [],
    };
  }
  if (request.dataClass === "secrets") {
    return {
      ok: false,
      reason: "Data class secrets is never allowed on a model route",
      blockedRemoteRouteIds: [],
    };
  }
  if (
    request.minContextTokens !== undefined &&
    (!Number.isFinite(request.minContextTokens) || request.minContextTokens < 0)
  ) {
    return {
      ok: false,
      reason: `INVALID_MIN_CONTEXT_TOKENS: minContextTokens must be a non-negative finite number`,
      blockedRemoteRouteIds: [],
    };
  }

  const excluded = new Set(request.excludeRouteIds ?? []);
  const eligible: ModelRouteRecord[] = [];
  for (const route of routes) {
    if (excluded.has(route.id)) continue;
    const auth = authorizeRoute(route, request);
    if (!auth.ok) continue;
    const ctxTokens = finiteOrNull(route.probe.context_tokens);
    if (
      request.minContextTokens !== undefined &&
      (ctxTokens === null || ctxTokens < request.minContextTokens)
    ) {
      continue;
    }
    eligible.push(route);
  }

  const ranked = [...eligible].sort(compareRankedRoutes);
  const nonRemote = ranked.filter((route) => route.probe.locality !== "remote");
  if (nonRemote.length > 0) {
    const selected = nonRemote[0]!;
    const rankedVisible =
      request.allowRemoteFallback === true ? ranked.map((r) => r.id) : nonRemote.map((r) => r.id);
    return {
      ok: true,
      route: selected,
      rankedRouteIds: rankedVisible,
      fallbackUsed: false,
    };
  }

  const remoteCandidates = ranked.filter((route) => route.probe.locality === "remote");
  if (remoteCandidates.length > 0) {
    if (request.allowRemoteFallback !== true) {
      return {
        ok: false,
        reason: `LOCAL_FIRST_NO_REMOTE_FALLBACK: no authorized local or LAN route matched; ${remoteCandidates.length} remote route(s) withheld unless allowRemoteFallback=true`,
        blockedRemoteRouteIds: remoteCandidates.map((r) => r.id),
      };
    }
    return {
      ok: true,
      route: remoteCandidates[0]!,
      rankedRouteIds: remoteCandidates.map((r) => r.id),
      fallbackUsed: true,
    };
  }

  return {
    ok: false,
    reason: `NO_AUTHORIZED_ROUTE: no route satisfied dataClass=${request.dataClass} and required capabilities [${request.requiredCapabilities.join(", ")}]`,
    blockedRemoteRouteIds: [],
  };
}

const KNOWN_DATA_CLASS_SET: ReadonlySet<string> = new Set(KNOWN_DATA_CLASSES);

export function isKnownDataClass(value: string): value is DataClass {
  return KNOWN_DATA_CLASS_SET.has(value);
}

/**
 * Workspace content is at least private-code; callers may only raise the class.
 * Unknown input fails closed (returns null — authorize refuses).
 */
export function raiseDataClass(
  workspaceFloor: AllowableDataClass,
  callerClass: string,
): DataClass | null {
  if (!isKnownDataClass(callerClass)) return null;
  if (callerClass === "secrets") return "secrets";

  const rank: Record<AllowableDataClass, number> = {
    public: 0,
    "private-plan": 1,
    "private-code": 2,
  };
  const floorRank = rank[workspaceFloor];
  const callerRank = rank[callerClass as AllowableDataClass];
  if (callerRank === undefined) return null;
  return callerRank >= floorRank ? callerClass : workspaceFloor;
}

function probeFor(probe: RouteProbeResult, need: TaskCapabilityNeed): ProbeOutcome {
  switch (need) {
    case "tool_calls":
      return probe.tool_calls;
    case "json_schema":
      return probe.json_schema;
    case "fim":
      return probe.fim;
  }
}

/**
 * Fail-closed authorization against a single route record.
 * Does not pick among candidates — that lands in a later Z-11 increment.
 */
export function authorizeRoute(
  route: ModelRouteRecord,
  request: RouteAuthorizationRequest,
): RouteAuthorizationResult {
  if (!isKnownDataClass(request.dataClass)) {
    return {
      ok: false,
      reason: `Unknown data class refused: ${JSON.stringify(request.dataClass)}`,
    };
  }

  if (request.dataClass === "secrets") {
    return {
      ok: false,
      reason: "Data class secrets is never allowed on a model route",
    };
  }

  if (!route.data_classes_allowed.includes(request.dataClass)) {
    return {
      ok: false,
      reason: `Route ${route.id} is not authorized for data class ${request.dataClass}`,
    };
  }

  for (const need of request.requiredCapabilities) {
    const outcome = probeFor(route.probe, need);
    if (outcome !== "pass") {
      return {
        ok: false,
        reason: `Capability ${need} required but probe ${outcome} on route ${route.id}`,
      };
    }
  }

  return { ok: true, routeId: route.id };
}

/** In-memory registry; pair with ModelRoutePersistence for founder-configured durability. */
export class ModelRouteRegistry {
  readonly #routes: Map<string, ModelRouteRecord>;
  #onMutate: (() => void) | null = null;

  constructor(routes: ReadonlyArray<ModelRouteRecord> = []) {
    this.#routes = new Map(routes.map((route) => [route.id, route]));
  }

  /** Invoked after upsert / remove / replaceAll / recordProbe (not get/list/authorize). */
  setOnMutate(handler: (() => void) | null): void {
    this.#onMutate = handler;
  }

  list(): ReadonlyArray<ModelRouteRecord> {
    return [...this.#routes.values()];
  }

  get(id: string): ModelRouteRecord | undefined {
    return this.#routes.get(id);
  }

  upsert(route: ModelRouteRecord): void {
    this.#routes.set(route.id, route);
    this.#onMutate?.();
  }

  remove(id: string): boolean {
    const deleted = this.#routes.delete(id);
    if (deleted) this.#onMutate?.();
    return deleted;
  }

  /** Replace all routes without per-entry mutate callbacks (single callback at end). */
  replaceAll(routes: ReadonlyArray<ModelRouteRecord>): void {
    this.#routes.clear();
    for (const route of routes) {
      this.#routes.set(route.id, route);
    }
    this.#onMutate?.();
  }

  /**
   * Merge measured probe fields into an existing route. Missing keys keep prior values.
   * Returns the updated probe, or null if the route id is unknown.
   */
  recordProbe(routeId: string, update: Partial<RouteProbeResult>): RouteProbeResult | null {
    const route = this.#routes.get(routeId);
    if (!route) return null;
    const probe: RouteProbeResult = { ...route.probe, ...update };
    this.#routes.set(routeId, { ...route, probe });
    this.#onMutate?.();
    return probe;
  }

  authorize(routeId: string, request: RouteAuthorizationRequest): RouteAuthorizationResult {
    const route = this.#routes.get(routeId);
    if (!route) {
      return { ok: false, reason: `Unknown route refused: ${routeId}` };
    }
    return authorizeRoute(route, request);
  }

  selectBestRoute(request: RouteSelectionRequest): RouteSelectionResult {
    return selectBestRoute(this.list(), request);
  }
}

/** Default probe: unmeasured — must fail closed until probes run. */
export function unprobedResult(locality: RouteLocality): RouteProbeResult {
  return {
    tool_calls: "unprobed",
    json_schema: "unprobed",
    context_tokens: null,
    fim: "unprobed",
    latency_p50_ms: null,
    locality,
  };
}
