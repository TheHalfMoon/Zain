/**
 * Z-11: resolve and authorize a hosted agent's effective base URL / provider config
 * before any network. Fail closed for OpenCode third-party relays and unauthorized remotes.
 */

import type { HostedAgentRoute, ModelRouteRecord } from "./ModelRouteRegistry.ts";

/** Provider settings / catalog fields used to resolve the effective model endpoint. */
export type HostedProviderConfig = {
  readonly driverKind: string;
  /**
   * Upstream OpenAI-compatible (or similar) base URL from package settings / env.
   * This is the model traffic destination — not the local OpenCode worker URL.
   */
  readonly baseUrl?: string | null;
  /** Alias for openai-compatible `settings.baseURL`. */
  readonly openaiCompatibleBaseUrl?: string | null;
  /** OpenCode local worker URL (spawned or configured); never treated as model egress. */
  readonly serverUrl?: string | null;
  /** Provider / integration id from OpenCode catalog (e.g. `nararouter`, `opencode`). */
  readonly providerId?: string | null;
};

export type ResolvedHostedEndpoint = {
  readonly driverKind: string;
  /** Model-traffic base URL when known; null means unresolved (no known egress URL). */
  readonly effectiveBaseUrl: string | null;
  readonly source: "route" | "provider_config" | "openai_compatible" | "none";
  readonly providerId: string | null;
};

export type HostedEndpointAuthorizationOk = {
  readonly ok: true;
  readonly effectiveBaseUrl: string | null;
};

export type HostedEndpointAuthorizationErr = {
  readonly ok: false;
  readonly reason: string;
};

export type HostedEndpointAuthorizationResult =
  | HostedEndpointAuthorizationOk
  | HostedEndpointAuthorizationErr;

/** Explicitly refused OpenCode third-party relays (DEC-01 / DEC-08). */
const REFUSED_PROVIDER_ID_MARKERS = ["nararouter"] as const;

function trimOrNull(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Resolve the effective model base URL from route record + provider config.
 * Prefers explicit route.effectiveBaseUrl, then openai-compatible / baseUrl settings.
 * Does not perform network I/O.
 */
export function resolveHostedEffectiveEndpoint(
  config: HostedProviderConfig,
  route?: HostedAgentRoute | null,
): ResolvedHostedEndpoint {
  const providerId = trimOrNull(config.providerId);
  const fromRoute = trimOrNull(route?.effectiveBaseUrl ?? null);
  if (fromRoute) {
    return {
      driverKind: config.driverKind,
      effectiveBaseUrl: fromRoute,
      source: "route",
      providerId,
    };
  }

  const fromOpenai = trimOrNull(config.openaiCompatibleBaseUrl);
  if (fromOpenai) {
    return {
      driverKind: config.driverKind,
      effectiveBaseUrl: fromOpenai,
      source: "openai_compatible",
      providerId,
    };
  }

  const fromBase = trimOrNull(config.baseUrl);
  if (fromBase) {
    return {
      driverKind: config.driverKind,
      effectiveBaseUrl: fromBase,
      source: "provider_config",
      providerId,
    };
  }

  return {
    driverKind: config.driverKind,
    effectiveBaseUrl: null,
    source: "none",
    providerId,
  };
}

export function isRefusedThirdPartyRelayProviderId(providerId: string | null | undefined): boolean {
  const id = (providerId ?? "").trim().toLowerCase();
  if (id.length === 0) return false;
  return REFUSED_PROVIDER_ID_MARKERS.some((marker) => id.includes(marker));
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
}

/** True when the URL is http(s) to localhost / loopback. */
export function isLocalhostEndpointUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function normalizeBaseUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    // Drop trailing slash for stable prefix / equality checks.
    const href = parsed.href.replace(/\/+$/, "");
    return href.length === 0 ? null : href;
  } catch {
    return null;
  }
}

/**
 * Build founder-configured authorized endpoint patterns from the registry:
 * local OpenAI-compatible baseUrl values and non-null hosted effectiveBaseUrl values.
 */
export function founderAuthorizedEndpointPatterns(
  routes: ReadonlyArray<ModelRouteRecord>,
): ReadonlyArray<string> {
  const patterns: string[] = [];
  for (const route of routes) {
    if (route.kind === "local_openai_compatible") {
      const normalized = normalizeBaseUrl(route.baseUrl);
      if (normalized) patterns.push(normalized);
      continue;
    }
    const hosted = trimOrNull(route.effectiveBaseUrl);
    if (hosted) {
      const normalized = normalizeBaseUrl(hosted);
      if (normalized) patterns.push(normalized);
    }
  }
  return patterns;
}

function matchesAuthorizedPattern(effectiveBaseUrl: string, pattern: string): boolean {
  const url = normalizeBaseUrl(effectiveBaseUrl);
  const allowed = normalizeBaseUrl(pattern);
  if (!url || !allowed) return false;
  return url === allowed || url.startsWith(`${allowed}/`);
}

export type AuthorizeHostedEndpointInput = {
  readonly resolved: ResolvedHostedEndpoint;
  /** Extra founder patterns (tests / future UI); merged with registry-derived patterns. */
  readonly authorizedPatterns?: ReadonlyArray<string>;
  readonly registryRoutes?: ReadonlyArray<ModelRouteRecord>;
};

/**
 * Fail-closed authorization of a resolved hosted endpoint.
 * Allows localhost / loopback and founder-configured patterns only.
 * Refuses OpenCode third-party relays (e.g. nararouter) and any other remote.
 * Performs no network I/O.
 */
export function authorizeHostedEffectiveEndpoint(
  input: AuthorizeHostedEndpointInput,
): HostedEndpointAuthorizationResult {
  const { resolved } = input;

  if (isRefusedThirdPartyRelayProviderId(resolved.providerId)) {
    return {
      ok: false,
      reason: `OpenCode third-party relay refused: provider ${JSON.stringify(resolved.providerId)} is not authorized`,
    };
  }

  const effective = trimOrNull(resolved.effectiveBaseUrl);
  if (!effective) {
    // Unresolved egress: no known unauthorized remote URL — data-class gate still applies.
    // OpenCode without a resolvable URL still fails closed when a relay provider id is set above.
    return { ok: true, effectiveBaseUrl: null };
  }

  let host = "";
  try {
    host = new URL(effective).hostname.toLowerCase();
  } catch {
    return {
      ok: false,
      reason: `Unauthorized hosted endpoint refused: invalid URL ${JSON.stringify(effective)}`,
    };
  }

  // Third-party relay hosts are never authorized (DEC-01), even if listed on a route record.
  if (host.includes("nararouter")) {
    return {
      ok: false,
      reason: `OpenCode third-party relay refused: endpoint host ${JSON.stringify(host)} is not authorized`,
    };
  }

  if (isLocalhostEndpointUrl(effective)) {
    return { ok: true, effectiveBaseUrl: effective };
  }

  const patterns = [
    ...founderAuthorizedEndpointPatterns(input.registryRoutes ?? []),
    ...(input.authorizedPatterns ?? []),
  ];

  for (const pattern of patterns) {
    if (matchesAuthorizedPattern(effective, pattern)) {
      return { ok: true, effectiveBaseUrl: effective };
    }
  }

  if (resolved.driverKind === "opencode") {
    return {
      ok: false,
      reason: `Unauthorized OpenCode route refused: ${JSON.stringify(effective)} is not localhost or founder-configured`,
    };
  }

  return {
    ok: false,
    reason: `Unauthorized hosted endpoint refused: ${JSON.stringify(effective)} is not localhost or founder-configured`,
  };
}

/** Convenience: resolve + authorize in one step (no fetch). */
export function checkHostedProviderConfigBeforeNetwork(
  config: HostedProviderConfig,
  options: {
    readonly route?: HostedAgentRoute | null;
    readonly registryRoutes?: ReadonlyArray<ModelRouteRecord>;
    readonly authorizedPatterns?: ReadonlyArray<string>;
  } = {},
): HostedEndpointAuthorizationResult {
  const resolved = resolveHostedEffectiveEndpoint(config, options.route);
  return authorizeHostedEffectiveEndpoint({
    resolved,
    ...(options.registryRoutes !== undefined ? { registryRoutes: options.registryRoutes } : {}),
    ...(options.authorizedPatterns !== undefined
      ? { authorizedPatterns: options.authorizedPatterns }
      : {}),
  });
}

/** Test helper: prove a refusal path never invokes fetch. */
export function assertNoNetworkOnRefusal(
  result: HostedEndpointAuthorizationResult,
  fetchCalls: number,
): asserts result is HostedEndpointAuthorizationErr {
  if (result.ok) {
    throw new Error("expected hosted endpoint refusal");
  }
  if (fetchCalls !== 0) {
    throw new Error(`expected zero network calls on refusal, got ${fetchCalls}`);
  }
}
