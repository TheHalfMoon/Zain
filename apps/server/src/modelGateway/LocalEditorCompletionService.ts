// @effect-diagnostics nodeBuiltinImport:off
/**
 * Z-12: Local fill-in-the-middle (FIM) completion and Ctrl+K inline edit service.
 * Enforces Z-11 route data-class authorization, localhost process-image/token binding,
 * sensitive/ignored path exclusion, structured credential redaction, rolling p50/p95
 * latency tracking with GATE-PERF-07 (>600 ms p50) auto-disable, and request cancellation.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  GATE_PERF_07_P50_THRESHOLD_MS,
  RECOMMENDED_LOCAL_FIM_MODEL,
  type EditorCompletionStatusResult,
  type EditorFimCompletionInput,
  type EditorFimCompletionResult,
  type EditorInlineEditInput,
  type EditorInlineEditResult,
} from "@thehalfmoon/contracts";
import { redactStructuredCredentials } from "@thehalfmoon/shared/observability";
import { isNetworkPath } from "@thehalfmoon/shared/path";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { isWithinRoot, KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { isFilesystemRoot } from "../worktreesDirectory.ts";

import {
  discoverLocalModelId,
  probeLocalFimOnly,
  type ProbeFetch,
} from "./CapabilityProbeRunner.ts";
import {
  isLocalhostEndpointUrl,
  isRefusedThirdPartyRelayProviderId,
} from "./HostedEffectiveEndpoint.ts";
import {
  bindingPolicyFromLocalRoute,
  checkLocalEndpointBinding,
  type LocalListeningProcessResolver,
} from "./LocalEndpointBinding.ts";
import {
  sharedModelRouteBudgetTracker,
  sessionBudgetKey,
  type ModelRouteBudgetTracker,
} from "./ModelRouteBudget.ts";
import {
  provisionalLocalOpenAiCompatibleRoute,
  sharedModelRouteRegistry,
} from "./ModelRouteGate.ts";
import {
  authorizeRoute,
  ModelRouteRegistry,
  type LocalOpenAiCompatibleRoute,
  type ModelRouteRecord,
} from "./ModelRouteRegistry.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const MAX_PREFIX_CHARS = 4_000;
const MAX_SUFFIX_CHARS = 1_500;
const MAX_SELECTION_CHARS = 8_000;
const DEFAULT_FIM_MAX_TOKENS = 48;
const MAX_FIM_MAX_TOKENS = 128;
const DEFAULT_FIM_TIMEOUT_MS = 5_000;
const DEFAULT_INLINE_EDIT_TIMEOUT_MS = 15_000;
const DEFAULT_LATENCY_WINDOW_SIZE = 200;
const DEFAULT_AUTO_DISABLE_MIN_SAMPLES = 5;
const DEFAULT_LOCAL_BINDING_CACHE_TTL_MS = 15_000;
const DEFAULT_MODEL_DISCOVERY_CACHE_TTL_MS = 30_000;

export class EditorCompletionError extends Schema.TaggedError<EditorCompletionError>()(
  "EditorCompletionError",
  {
    code: Schema.String,
    detail: Schema.String,
    httpStatus: Schema.optional(Schema.Number),
    routeId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export interface LocalEditorCompletionOptions {
  readonly registry?: ModelRouteRegistry;
  readonly budgetTracker?: ModelRouteBudgetTracker;
  readonly fetch?: ProbeFetch;
  readonly resolveLocalListeningProcess?: LocalListeningProcessResolver;
  readonly localSessionToken?: string | null;
  readonly defaultCwd?: string;
  readonly assertAllowedWorkspace?: (realCwd: string) => Promise<boolean>;
  readonly fimTimeoutMs?: number;
  readonly inlineEditTimeoutMs?: number;
  readonly thresholdP50Ms?: number;
  readonly autoDisableMinSamples?: number;
  readonly latencyWindowSize?: number;
  readonly defaultModel?: string;
  readonly localBindingCacheTtlMs?: number;
  readonly modelDiscoveryCacheTtlMs?: number;
  /** Test-only mutation-control switches for negative guard verification. */
  readonly bypassForTest?: {
    readonly disableRouteAuthGuard?: boolean;
    readonly disableLocalBindingGuard?: boolean;
    readonly disableLatencyAutoDisableGuard?: boolean;
  };
}

export interface LocalEditorCompletionServiceShape {
  readonly getStatus: () => EditorCompletionStatusResult;
  readonly completeFim: (
    input: EditorFimCompletionInput,
    signal?: AbortSignal,
  ) => Promise<EditorFimCompletionResult>;
  readonly runInlineEdit: (
    input: EditorInlineEditInput,
    signal?: AbortSignal,
  ) => Promise<EditorInlineEditResult>;
}

export class LocalEditorCompletionService extends Context.Service<
  LocalEditorCompletionService,
  LocalEditorCompletionServiceShape
>()("zain/modelGateway/LocalEditorCompletionService") {}

const SENSITIVE_BASENAME_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|pfx|p12|jks|keystore|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|pypirc|netrc|git-credentials)$/i,
  /^(credentials|secrets?)\.(json|ya?ml|toml|ini|txt)$/i,
];

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.docker\/config\.json$/i,
];

function expandOptionalDoubleStarVariants(pattern: string): ReadonlyArray<string> {
  const collapsed = pattern.replace(/\*{3,}/gu, "**").replace(/(?:\/\*\*)+(?=\/|$)/gu, "/**");
  const parts = collapsed.split("/**/");
  if (parts.length <= 1 || parts.length > 4) {
    return [collapsed];
  }
  let acc: Array<string> = [parts[0]!];
  for (let i = 1; i < parts.length; i += 1) {
    const nextPart = parts[i]!;
    const next: Array<string> = [];
    for (const prefix of acc) {
      next.push(`${prefix}/**/${nextPart}`);
      next.push(`${prefix}/${nextPart}`);
    }
    acc = next;
  }
  return acc;
}

/**
 * Linear-time two-pointer glob matcher supporting `*`, `**`, and `?` without ReDoS backtracking.
 */
function matchWildcardSegment(pattern: string, text: string, singleSegmentStar: boolean): boolean {
  let pIdx = 0;
  let tIdx = 0;
  let starPatIdx = -1;
  let starTextIdx = 0;
  const pLower = pattern.toLowerCase();
  const tLower = text.toLowerCase();

  while (tIdx < tLower.length) {
    const pCh = pLower[pIdx];
    const tCh = tLower[tIdx]!;
    if (pIdx < pLower.length && (pCh === tCh || (pCh === "?" && tCh !== "/"))) {
      pIdx += 1;
      tIdx += 1;
    } else if (pIdx < pLower.length && pCh === "*") {
      const isDoubleStar = pLower[pIdx + 1] === "*";
      if (!isDoubleStar && singleSegmentStar && tCh === "/") {
        if (starPatIdx !== -1 && (!singleSegmentStar || tLower[starTextIdx] !== "/")) {
          pIdx = starPatIdx + 1;
          starTextIdx += 1;
          tIdx = starTextIdx;
        } else {
          return false;
        }
      } else {
        starPatIdx = pIdx;
        starTextIdx = tIdx;
        pIdx += isDoubleStar ? 2 : 1;
      }
    } else if (starPatIdx !== -1) {
      const starWasDouble = pLower[starPatIdx + 1] === "*";
      if (!starWasDouble && singleSegmentStar && tLower[starTextIdx] === "/") {
        return false;
      }
      pIdx = starPatIdx + (starWasDouble ? 2 : 1);
      starTextIdx += 1;
      tIdx = starTextIdx;
    } else {
      return false;
    }
  }

  while (pIdx < pLower.length && pLower[pIdx] === "*") {
    pIdx += 1;
  }
  return pIdx === pLower.length;
}

function compileIgnoreRule(rawLine: string): ((posixRelPath: string) => boolean) | null {
  const line = rawLine.trim();
  if (line.length === 0 || line.startsWith("#") || line.startsWith("!") || line.length > 256) {
    return null;
  }
  const normalized = line
    .replaceAll("\\", "/")
    .replace(/\*{3,}/gu, "**")
    .replace(/(?:\/\*\*)+(?=\/|$)/gu, "/**");
  const dirOnly = normalized.endsWith("/");
  const core = dirOnly ? normalized.slice(0, -1) : normalized;
  const anchored = core.startsWith("/");
  const cleaned = anchored ? core.slice(1) : core;
  if (cleaned.length === 0) return null;

  const hasSlash = anchored || cleaned.includes("/");
  const cleanedVariants = expandOptionalDoubleStarVariants(cleaned);

  return (posixRelPath: string) => {
    const target = posixRelPath.replace(/^\/+/u, "");
    if (!hasSlash) {
      // Unanchored single-segment pattern (e.g. "ignored-dir/", "ignored-dir", "*.secret")
      // matches root-level files/directories and arbitrarily nested occurrences.
      for (const variant of cleanedVariants) {
        if (matchWildcardSegment(variant, target, true)) return true;
        if (matchWildcardSegment(`${variant}/**`, target, false)) return true;
        if (!dirOnly && matchWildcardSegment(`**/${variant}`, target, false)) return true;
        if (matchWildcardSegment(`**/${variant}/**`, target, false)) return true;
      }
      return false;
    }
    for (const variant of cleanedVariants) {
      if (matchWildcardSegment(variant, target, false)) return true;
      if (matchWildcardSegment(`${variant}/**`, target, false)) return true;
    }
    return false;
  };
}

function matchesZainIgnore(cwd: string, posixRelPath: string): boolean {
  const ignoreFile = NodePath.join(cwd, ".zainignore");
  if (!NodeFS.existsSync(ignoreFile)) return false;
  let content = "";
  try {
    content = NodeFS.readFileSync(ignoreFile, "utf8");
  } catch {
    return false;
  }
  const lines = content.split(/\r?\n/u).slice(0, 500);
  for (const rawLine of lines) {
    const matcher = compileIgnoreRule(rawLine);
    if (matcher && matcher(posixRelPath)) {
      return true;
    }
  }
  return false;
}

async function isGitIgnoredPath(cwd: string, posixRelPath: string): Promise<boolean> {
  if (!cwd || !NodeFS.existsSync(cwd)) return false;
  try {
    await execFileAsync("git", ["-C", cwd, "check-ignore", "-q", "--", posixRelPath], {
      timeout: 1_500,
      windowsHide: true,
    });
    // Exit code 0 explicitly means ignored by git rules.
    return true;
  } catch {
    return false;
  }
}

export async function isSensitiveOrIgnoredEditorPath(
  relativePath: string,
  cwd?: string,
): Promise<boolean> {
  const rawTrimmed = relativePath.trim();
  const slashReplaced = rawTrimmed.replaceAll("\\", "/");
  if (
    slashReplaced.length === 0 ||
    slashReplaced.length > 1024 ||
    /[\u0000-\u001f]/u.test(slashReplaced) ||
    slashReplaced.startsWith("/") ||
    slashReplaced.endsWith("/") ||
    isNetworkPath(rawTrimmed) ||
    /^[a-z]:/iu.test(slashReplaced)
  ) {
    return true;
  }
  const posix = NodePath.posix.normalize(slashReplaced);
  if (
    posix.length === 0 ||
    posix === "." ||
    posix === ".." ||
    posix.startsWith("../") ||
    posix.startsWith("/")
  ) {
    return true;
  }
  const segments = posix.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes("..")) {
    return true;
  }
  const basename = segments[segments.length - 1] ?? "";
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(basename))) {
    return true;
  }
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(posix))) {
    return true;
  }
  if (cwd && NodeFS.existsSync(cwd)) {
    if (matchesZainIgnore(cwd, posix)) return true;
    if (await isGitIgnoredPath(cwd, posix)) return true;
  }
  return false;
}

export function sanitizePromptSegment(text: string, maxChars: number, fromEnd: boolean): string {
  const bounded =
    text.length <= maxChars
      ? text
      : fromEnd
        ? text.slice(text.length - maxChars)
        : text.slice(0, maxChars);
  const scrubbed = redactStructuredCredentials(bounded);
  return typeof scrubbed === "string" ? scrubbed : String(scrubbed);
}

/**
 * Strips any trailing overlap where the end of `completion` duplicates the leading
 * characters of `suffix` (common with FIM stop conditions).
 */
export function trimFimSuffixOverlap(completion: string, suffix: string): string {
  if (completion.length === 0 || suffix.length === 0) {
    return completion;
  }
  const maxOverlap = Math.min(completion.length, suffix.length, 256);
  for (let len = maxOverlap; len >= 1; len -= 1) {
    if (completion.endsWith(suffix.slice(0, len))) {
      return completion.slice(0, completion.length - len);
    }
  }
  return completion;
}

/**
 * Strips optional markdown code fences returned by local chat models during inline edits.
 */
export function extractInlineEditReplacement(rawContent: string): string {
  const trimmed = rawContent.replace(/^\r?\n/u, "").replace(/\r?\n$/u, "");
  const fenceMatch = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/u.exec(trimmed.trim());
  if (fenceMatch && typeof fenceMatch[1] === "string") {
    return fenceMatch[1];
  }
  return rawContent;
}

function computeNearestRankPercentile(
  sortedAsc: ReadonlyArray<number>,
  quantile: number,
): number | null {
  if (sortedAsc.length === 0) return null;
  const rank = Math.max(1, Math.min(sortedAsc.length, Math.ceil(quantile * sortedAsc.length)));
  return Math.round(sortedAsc[rank - 1]! * 10) / 10;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function resolveCandidateRoute(
  registry: ModelRouteRegistry,
  requestedRouteId?: string,
): ModelRouteRecord {
  const explicit = requestedRouteId?.trim();
  if (explicit && explicit.length > 0) {
    const existing = registry.get(explicit);
    if (existing) return existing;
    const provisional = provisionalLocalOpenAiCompatibleRoute();
    if (explicit === provisional.id && registry.list().length === 0) {
      registry.upsert(provisional);
      return provisional;
    }
    throw new EditorCompletionError({
      code: "UNKNOWN_MODEL_ROUTE",
      detail: `Model route '${explicit}' is not registered; refusing silent fallback.`,
      httpStatus: 403,
      routeId: explicit,
    });
  }

  const routes = registry.list();
  if (routes.length === 0) {
    const provisional = provisionalLocalOpenAiCompatibleRoute();
    registry.upsert(provisional);
    return provisional;
  }

  const defaultLocal = registry.get("local:openai-compatible:default");
  if (defaultLocal) return defaultLocal;

  const firstLocal = routes.find((r) => r.kind === "local_openai_compatible");
  if (firstLocal) return firstLocal;

  return routes[0]!;
}

function composeFetchAbortSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
  } else {
    callerSignal.addEventListener("abort", onAbort, { once: true });
    timeoutSignal.addEventListener("abort", () => controller.abort(timeoutSignal.reason), {
      once: true,
    });
  }
  return controller.signal;
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return true;
  }
  return false;
}

export function createLocalEditorCompletionService(
  options: LocalEditorCompletionOptions = {},
): LocalEditorCompletionServiceShape {
  const registry = options.registry ?? sharedModelRouteRegistry;
  const budgetTracker = options.budgetTracker ?? sharedModelRouteBudgetTracker;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const fimTimeoutMs = options.fimTimeoutMs ?? DEFAULT_FIM_TIMEOUT_MS;
  const inlineEditTimeoutMs = options.inlineEditTimeoutMs ?? DEFAULT_INLINE_EDIT_TIMEOUT_MS;
  const thresholdP50Ms = options.thresholdP50Ms ?? GATE_PERF_07_P50_THRESHOLD_MS;
  const autoDisableMinSamples = options.autoDisableMinSamples ?? DEFAULT_AUTO_DISABLE_MIN_SAMPLES;
  const latencyWindowSize = options.latencyWindowSize ?? DEFAULT_LATENCY_WINDOW_SIZE;
  const defaultModel = options.defaultModel ?? RECOMMENDED_LOCAL_FIM_MODEL;
  const localBindingCacheTtlMs =
    options.localBindingCacheTtlMs ?? DEFAULT_LOCAL_BINDING_CACHE_TTL_MS;
  const modelDiscoveryCacheTtlMs =
    options.modelDiscoveryCacheTtlMs ?? DEFAULT_MODEL_DISCOVERY_CACHE_TTL_MS;

  const fimLatenciesMs: Array<number> = [];
  const bindingCache = new Map<string, { readonly expiresAt: number }>();
  const inFlightBindings = new Map<string, Promise<void>>();
  const discoveredModelCache = new Map<
    string,
    { readonly model: string; readonly expiresAt: number }
  >();

  const getTelemetrySnapshot = () => {
    const sorted = [...fimLatenciesMs].sort((a, b) => a - b);
    const sampleCount = sorted.length;
    const p50Ms = computeNearestRankPercentile(sorted, 0.5);
    const p95Ms = computeNearestRankPercentile(sorted, 0.95);
    const autoDisabled =
      options.bypassForTest?.disableLatencyAutoDisableGuard !== true &&
      sampleCount >= autoDisableMinSamples &&
      p50Ms !== null &&
      p50Ms > thresholdP50Ms;
    const autoDisabledReason = autoDisabled
      ? `Local FIM p50 latency (${p50Ms} ms) exceeds GATE-PERF-07 threshold (${thresholdP50Ms} ms).`
      : null;
    return {
      sampleCount,
      p50Ms,
      p95Ms,
      autoDisabled,
      autoDisabledReason,
    };
  };

  const resolveLocalRouteForFim = (requestedRouteId?: string): LocalOpenAiCompatibleRoute => {
    const route = resolveCandidateRoute(registry, requestedRouteId);
    if (route.kind !== "local_openai_compatible") {
      throw new EditorCompletionError({
        code: "LOCAL_ROUTE_REQUIRED",
        detail: `Local FIM completion only runs on local OpenAI-compatible routes (refused '${route.id}').`,
        httpStatus: 403,
        routeId: route.id,
      });
    }
    if (!isLocalhostEndpointUrl(route.baseUrl)) {
      throw new EditorCompletionError({
        code: "NON_LOCALHOST_FIM_REFUSED",
        detail: `Local FIM route '${route.id}' points to non-localhost URL '${route.baseUrl}'; refusing external egress.`,
        httpStatus: 403,
        routeId: route.id,
      });
    }
    return route;
  };

  const localBindingCacheKey = (route: LocalOpenAiCompatibleRoute): string =>
    [
      route.id,
      route.baseUrl,
      route.processImage ?? "",
      (route.allowedProcessImageNames ?? []).join(","),
      route.sessionToken ?? "",
      options.localSessionToken ?? "",
    ].join("\u0000");

  const invalidateRouteCaches = (route: LocalOpenAiCompatibleRoute) => {
    const idPrefix = `${route.id}\u0000`;
    for (const key of bindingCache.keys()) {
      if (key.startsWith(idPrefix)) {
        bindingCache.delete(key);
      }
    }
    discoveredModelCache.delete(route.baseUrl.replace(/\/+$/u, ""));
  };

  const verifyLocalEndpointProcessBinding = async (route: LocalOpenAiCompatibleRoute) => {
    if (options.bypassForTest?.disableLocalBindingGuard === true) {
      return;
    }
    if (!isLocalhostEndpointUrl(route.baseUrl)) {
      return;
    }

    // Never cache injected resolvers so tests simulating spoofed or hijacked ports take effect immediately.
    const canCache =
      options.resolveLocalListeningProcess === undefined && localBindingCacheTtlMs > 0;
    const cacheKey = localBindingCacheKey(route);
    if (canCache) {
      const cached = bindingCache.get(cacheKey);
      if (cached && performance.now() < cached.expiresAt) {
        return;
      }
      const inFlight = inFlightBindings.get(cacheKey);
      if (inFlight) {
        await inFlight;
        return;
      }
    }

    const verifyPromise = (async () => {
      const binding = await checkLocalEndpointBinding({
        baseUrl: route.baseUrl,
        policy: bindingPolicyFromLocalRoute(route),
        ...(options.localSessionToken !== undefined
          ? { presentedSessionToken: options.localSessionToken }
          : {}),
        ...(options.resolveLocalListeningProcess !== undefined
          ? { resolveListeningProcess: options.resolveLocalListeningProcess }
          : {}),
      });
      if (!binding.ok) {
        bindingCache.delete(cacheKey);
        throw new EditorCompletionError({
          code: "LOCAL_ENDPOINT_BINDING_REFUSED",
          detail: binding.reason,
          httpStatus: 403,
          routeId: route.id,
        });
      }
      if (canCache) {
        bindingCache.set(cacheKey, {
          expiresAt: performance.now() + localBindingCacheTtlMs,
        });
      }
    })();

    if (canCache) {
      inFlightBindings.set(cacheKey, verifyPromise);
    }
    try {
      await verifyPromise;
    } finally {
      if (inFlightBindings.get(cacheKey) === verifyPromise) {
        inFlightBindings.delete(cacheKey);
      }
    }
  };

  const resolveCachedLocalModelId = async (
    baseUrl: string,
    timeoutMs: number,
  ): Promise<string | null> => {
    const cacheKey = baseUrl.replace(/\/+$/u, "");
    if (modelDiscoveryCacheTtlMs > 0) {
      const cached = discoveredModelCache.get(cacheKey);
      if (cached && performance.now() < cached.expiresAt) {
        return cached.model;
      }
    }
    const discovered = await discoverLocalModelId(baseUrl, {
      timeoutMs,
      fetch: fetchImpl,
    });
    if (discovered && modelDiscoveryCacheTtlMs > 0) {
      discoveredModelCache.set(cacheKey, {
        model: discovered,
        expiresAt: performance.now() + modelDiscoveryCacheTtlMs,
      });
    }
    return discovered;
  };

  const getStatus: LocalEditorCompletionServiceShape["getStatus"] = () => {
    const stats = getTelemetrySnapshot();
    let route: LocalOpenAiCompatibleRoute | null = null;
    try {
      const candidate = resolveCandidateRoute(registry);
      if (candidate.kind === "local_openai_compatible") {
        route = candidate;
      }
    } catch {
      route = null;
    }
    return {
      routeId: route?.id ?? null,
      baseUrl: route?.baseUrl ?? null,
      recommendedModel: defaultModel,
      fimProbe: route?.probe.fim ?? "unprobed",
      thresholdP50Ms,
      p50Ms: stats.p50Ms,
      p95Ms: stats.p95Ms,
      sampleCount: stats.sampleCount,
      autoDisabled: stats.autoDisabled,
      autoDisabledReason: stats.autoDisabledReason,
    };
  };

  const validateEffectiveWorkspace = async (
    rawCwd: string | undefined,
  ): Promise<
    | { readonly ok: true; readonly cwd: string | undefined }
    | { readonly ok: false; readonly reason: string }
  > => {
    const candidate = rawCwd ?? options.defaultCwd;
    if (candidate !== undefined) {
      const trimmed = candidate.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > 1024 ||
        /[\u0000-\u001f]/u.test(trimmed) ||
        isNetworkPath(trimmed) ||
        !NodePath.isAbsolute(trimmed)
      ) {
        return { ok: false, reason: "workspace_outside_boundary" };
      }
      if (!NodeFS.existsSync(trimmed)) {
        return { ok: false, reason: "workspace_outside_boundary" };
      }
      let realCwd: string;
      try {
        realCwd = NodeFS.realpathSync(trimmed);
      } catch {
        return { ok: false, reason: "workspace_outside_boundary" };
      }
      if (isNetworkPath(realCwd)) {
        return { ok: false, reason: "workspace_outside_boundary" };
      }
      if (options.assertAllowedWorkspace) {
        const allowed = await options.assertAllowedWorkspace(realCwd).catch(() => false);
        if (!allowed) {
          return { ok: false, reason: "workspace_outside_boundary" };
        }
      }
      return { ok: true, cwd: realCwd };
    }

    if (options.assertAllowedWorkspace) {
      // Fail closed when boundary enforcement is active and no allowed default workspace exists
      // (for example, packaged Desktop mode where ServerConfig.cwd is $HOME).
      return { ok: false, reason: "workspace_outside_boundary" };
    }
    return { ok: true, cwd: undefined };
  };

  const completeFim: LocalEditorCompletionServiceShape["completeFim"] = async (input, signal) => {
    if (signal?.aborted) {
      throw new EditorCompletionError({
        code: "REQUEST_ABORTED",
        detail: "FIM completion request was cancelled before start.",
        httpStatus: 499,
      });
    }

    const preStats = getTelemetrySnapshot();
    const workspaceCheck = await validateEffectiveWorkspace(input.cwd);
    if (!workspaceCheck.ok) {
      return {
        suggestion: "",
        skippedReason: workspaceCheck.reason,
        latencyMs: 0,
        p50Ms: preStats.p50Ms,
        p95Ms: preStats.p95Ms,
        sampleCount: preStats.sampleCount,
        autoDisabled: preStats.autoDisabled,
        autoDisabledReason: preStats.autoDisabledReason,
        routeId: input.routeId ?? "local:openai-compatible:default",
        model: input.model?.trim() || defaultModel,
      };
    }

    if (await isSensitiveOrIgnoredEditorPath(input.relativePath, workspaceCheck.cwd)) {
      return {
        suggestion: "",
        skippedReason: "ignored_or_sensitive_path",
        latencyMs: 0,
        p50Ms: preStats.p50Ms,
        p95Ms: preStats.p95Ms,
        sampleCount: preStats.sampleCount,
        autoDisabled: preStats.autoDisabled,
        autoDisabledReason: preStats.autoDisabledReason,
        routeId: input.routeId ?? "local:openai-compatible:default",
        model: input.model?.trim() || defaultModel,
      };
    }

    const route = resolveLocalRouteForFim(input.routeId);
    const requestedModel = input.model?.trim();

    if (options.bypassForTest?.disableRouteAuthGuard !== true) {
      const dataAuth = authorizeRoute(route, {
        dataClass: "private-code",
        requiredCapabilities: [],
      });
      if (!dataAuth.ok) {
        throw new EditorCompletionError({
          code: "ROUTE_UNAUTHORIZED",
          detail: dataAuth.reason,
          httpStatus: 403,
          routeId: route.id,
        });
      }
    }

    const completionStarted = performance.now();
    await verifyLocalEndpointProcessBinding(route);

    if (preStats.autoDisabled && input.allowAboveThreshold !== true) {
      return {
        suggestion: "",
        skippedReason: "auto_disabled_latency",
        latencyMs: 0,
        p50Ms: preStats.p50Ms,
        p95Ms: preStats.p95Ms,
        sampleCount: preStats.sampleCount,
        autoDisabled: true,
        autoDisabledReason: preStats.autoDisabledReason,
        routeId: route.id,
        model: requestedModel || defaultModel,
      };
    }

    if (signal?.aborted) {
      throw new EditorCompletionError({
        code: "REQUEST_ABORTED",
        detail: "FIM completion request was cancelled.",
        httpStatus: 499,
      });
    }

    if (route.probe.fim !== "unprobed" && options.bypassForTest?.disableRouteAuthGuard !== true) {
      const preCapAuth = authorizeRoute(route, {
        dataClass: "private-code",
        requiredCapabilities: ["fim"],
      });
      if (!preCapAuth.ok) {
        throw new EditorCompletionError({
          code: "FIM_CAPABILITY_UNAUTHORIZED",
          detail: preCapAuth.reason,
          httpStatus: 403,
          routeId: route.id,
        });
      }
    }

    const resolvedModel =
      requestedModel && requestedModel.length > 0
        ? requestedModel
        : ((await resolveCachedLocalModelId(route.baseUrl, Math.min(fimTimeoutMs, 1_200))) ??
          defaultModel);

    let coldProbeMs = 0;
    if (route.probe.fim === "unprobed") {
      const probeStarted = performance.now();
      const probeOutcome = await probeLocalFimOnly(route.baseUrl, {
        model: resolvedModel,
        timeoutMs: fimTimeoutMs,
        fetch: fetchImpl,
      });
      coldProbeMs = performance.now() - probeStarted;
      registry.recordProbe(route.id, { fim: probeOutcome.fim });
    }

    const maybeRefreshed = registry.get(route.id);
    const refreshedRoute: LocalOpenAiCompatibleRoute =
      maybeRefreshed && maybeRefreshed.kind === "local_openai_compatible" ? maybeRefreshed : route;
    if (options.bypassForTest?.disableRouteAuthGuard !== true) {
      const capAuth = authorizeRoute(refreshedRoute, {
        dataClass: "private-code",
        requiredCapabilities: ["fim"],
      });
      if (!capAuth.ok) {
        throw new EditorCompletionError({
          code: "FIM_CAPABILITY_UNAUTHORIZED",
          detail: capAuth.reason,
          httpStatus: 403,
          routeId: refreshedRoute.id,
        });
      }
    }

    const budgetSessionId = "editor:fim";
    const budgetCheck = budgetTracker.check(refreshedRoute, budgetSessionId);
    if (!budgetCheck.ok) {
      throw new EditorCompletionError({
        code: "BUDGET_EXHAUSTED",
        detail: budgetCheck.reason,
        httpStatus: 429,
        routeId: refreshedRoute.id,
      });
    }

    const cleanPrefix = sanitizePromptSegment(input.prefix, MAX_PREFIX_CHARS, true);
    const cleanSuffix = sanitizePromptSegment(input.suffix, MAX_SUFFIX_CHARS, false);
    const requestedMaxTokens =
      typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens)
        ? input.maxTokens
        : DEFAULT_FIM_MAX_TOKENS;
    const maxTokens = Math.max(8, Math.min(MAX_FIM_MAX_TOKENS, Math.round(requestedMaxTokens)));

    const trimmedBase = refreshedRoute.baseUrl.replace(/\/+$/u, "");
    let response: Response;
    try {
      response = await fetchImpl(`${trimmedBase}/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        redirect: "error",
        body: JSON.stringify({
          model: resolvedModel,
          prompt: cleanPrefix,
          suffix: cleanSuffix,
          max_tokens: maxTokens,
          temperature: 0,
          stop: ["\n\n", "\r\n\r\n"],
        }),
        signal: composeFetchAbortSignal(signal, fimTimeoutMs),
      });
    } catch (error) {
      if (isAbortLikeError(error) || signal?.aborted) {
        throw new EditorCompletionError({
          code: "REQUEST_ABORTED",
          detail: "FIM completion request was cancelled or timed out.",
          httpStatus: 499,
          routeId: refreshedRoute.id,
        });
      }
      invalidateRouteCaches(refreshedRoute);
      throw new EditorCompletionError({
        code: "FIM_TRANSPORT_FAILED",
        detail: error instanceof Error ? error.message : String(error),
        httpStatus: 502,
        routeId: refreshedRoute.id,
      });
    }

    if (!response.ok) {
      if (response.status >= 500) {
        invalidateRouteCaches(refreshedRoute);
      }
      throw new EditorCompletionError({
        code: "FIM_UPSTREAM_ERROR",
        detail: `Local FIM endpoint returned HTTP ${response.status}`,
        httpStatus: 502,
        routeId: refreshedRoute.id,
      });
    }

    const payload = (await response.json()) as {
      choices?: ReadonlyArray<{ text?: unknown }>;
      usage?: { total_tokens?: unknown };
    };
    const elapsedMs = roundTenth(Math.max(0, performance.now() - completionStarted - coldProbeMs));

    const rawText =
      Array.isArray(payload.choices) &&
      payload.choices.length > 0 &&
      typeof payload.choices[0]?.text === "string"
        ? payload.choices[0].text
        : "";
    const suggestion = trimFimSuffixOverlap(rawText, cleanSuffix);

    const totalTokens =
      typeof payload.usage?.total_tokens === "number" && Number.isFinite(payload.usage.total_tokens)
        ? payload.usage.total_tokens
        : Math.max(1, Math.ceil((cleanPrefix.length + suggestion.length) / 4));
    budgetTracker.recordTokens(sessionBudgetKey(refreshedRoute.id, budgetSessionId), totalTokens);

    fimLatenciesMs.push(elapsedMs);
    if (fimLatenciesMs.length > latencyWindowSize) {
      fimLatenciesMs.shift();
    }
    const postStats = getTelemetrySnapshot();
    if (postStats.sampleCount === 1 || postStats.sampleCount % 5 === 0 || postStats.autoDisabled) {
      registry.recordProbe(refreshedRoute.id, {
        latency_p50_ms: postStats.p50Ms !== null ? Math.round(postStats.p50Ms) : null,
      });
    }

    return {
      suggestion,
      skippedReason: suggestion.length === 0 ? "empty_completion" : null,
      latencyMs: elapsedMs,
      p50Ms: postStats.p50Ms,
      p95Ms: postStats.p95Ms,
      sampleCount: postStats.sampleCount,
      autoDisabled: postStats.autoDisabled,
      autoDisabledReason: postStats.autoDisabledReason,
      routeId: refreshedRoute.id,
      model: resolvedModel,
    };
  };

  const runInlineEdit: LocalEditorCompletionServiceShape["runInlineEdit"] = async (
    input,
    signal,
  ) => {
    if (signal?.aborted) {
      throw new EditorCompletionError({
        code: "REQUEST_ABORTED",
        detail: "Inline edit request was cancelled before start.",
        httpStatus: 499,
      });
    }
    if (input.instruction.trim().length === 0) {
      throw new EditorCompletionError({
        code: "EMPTY_INSTRUCTION",
        detail: "Inline edit instruction cannot be empty.",
        httpStatus: 400,
      });
    }

    const workspaceCheck = await validateEffectiveWorkspace(input.cwd);
    if (!workspaceCheck.ok) {
      throw new EditorCompletionError({
        code: "WORKSPACE_OUTSIDE_BOUNDARY",
        detail: `Refused inline edit outside allowed workspace boundary ('${input.cwd ?? ""}').`,
        httpStatus: 403,
      });
    }

    if (await isSensitiveOrIgnoredEditorPath(input.relativePath, workspaceCheck.cwd)) {
      throw new EditorCompletionError({
        code: "SENSITIVE_OR_IGNORED_PATH",
        detail: `Refused inline edit on sensitive or ignored file '${input.relativePath}'.`,
        httpStatus: 403,
      });
    }

    const route = resolveCandidateRoute(registry, input.routeId);
    if (route.kind !== "local_openai_compatible") {
      if (
        isRefusedThirdPartyRelayProviderId(route.driverKind) ||
        isRefusedThirdPartyRelayProviderId(route.id)
      ) {
        throw new EditorCompletionError({
          code: "RELAY_REFUSED",
          detail: `Refused unauthorized third-party relay '${route.id}'.`,
          httpStatus: 403,
          routeId: route.id,
        });
      }
      throw new EditorCompletionError({
        code: "UNSUPPORTED_INLINE_EDIT_ROUTE",
        detail: `Editor inline edit requires an authorized OpenAI-compatible route (refused '${route.id}').`,
        httpStatus: 403,
        routeId: route.id,
      });
    }

    if (options.bypassForTest?.disableRouteAuthGuard !== true) {
      const auth = authorizeRoute(route, {
        dataClass: "private-code",
        requiredCapabilities: [],
      });
      if (!auth.ok) {
        throw new EditorCompletionError({
          code: "ROUTE_UNAUTHORIZED",
          detail: auth.reason,
          httpStatus: 403,
          routeId: route.id,
        });
      }
    }

    if (!isLocalhostEndpointUrl(route.baseUrl)) {
      throw new EditorCompletionError({
        code: "ENDPOINT_UNAUTHORIZED",
        detail: `Local OpenAI-compatible route '${route.id}' points to non-localhost URL '${route.baseUrl}'; refusing external egress.`,
        httpStatus: 403,
        routeId: route.id,
      });
    }
    await verifyLocalEndpointProcessBinding(route);

    const budgetSessionId = "editor:inline-edit";
    const budgetCheck = budgetTracker.check(route, budgetSessionId);
    if (!budgetCheck.ok) {
      throw new EditorCompletionError({
        code: "BUDGET_EXHAUSTED",
        detail: budgetCheck.reason,
        httpStatus: 429,
        routeId: route.id,
      });
    }

    const requestedModel = input.model?.trim();
    const resolvedModel =
      requestedModel && requestedModel.length > 0
        ? requestedModel
        : ((isLocalhostEndpointUrl(route.baseUrl)
            ? await resolveCachedLocalModelId(route.baseUrl, 1_200)
            : null) ?? defaultModel);

    const cleanPrefix = sanitizePromptSegment(input.prefix, MAX_PREFIX_CHARS, true);
    const cleanSelection = sanitizePromptSegment(input.selection, MAX_SELECTION_CHARS, false);
    const cleanSuffix = sanitizePromptSegment(input.suffix, MAX_SUFFIX_CHARS, false);
    const cleanInstruction = sanitizePromptSegment(input.instruction.trim(), 1_000, false);

    const trimmedBase = route.baseUrl.replace(/\/+$/u, "");
    const started = performance.now();
    let response: Response;
    try {
      response = await fetchImpl(`${trimmedBase}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        redirect: "error",
        body: JSON.stringify({
          model: resolvedModel,
          temperature: 0,
          max_tokens: 1_024,
          messages: [
            {
              role: "system",
              content:
                "You are Zain's inline code editor. Return ONLY the replacement code for the <SELECTION> block matching the surrounding indentation and style. Do not wrap in markdown fences or add commentary.",
            },
            {
              role: "user",
              content: [
                `File: ${input.relativePath} (${input.languageId})`,
                `Instruction: ${cleanInstruction}`,
                `<PREFIX>\n${cleanPrefix}\n</PREFIX>`,
                `<SELECTION>\n${cleanSelection}\n</SELECTION>`,
                `<SUFFIX>\n${cleanSuffix}\n</SUFFIX>`,
              ].join("\n"),
            },
          ],
        }),
        signal: composeFetchAbortSignal(signal, inlineEditTimeoutMs),
      });
    } catch (error) {
      if (isAbortLikeError(error) || signal?.aborted) {
        throw new EditorCompletionError({
          code: "REQUEST_ABORTED",
          detail: "Inline edit request was cancelled or timed out.",
          httpStatus: 499,
          routeId: route.id,
        });
      }
      invalidateRouteCaches(route);
      throw new EditorCompletionError({
        code: "INLINE_EDIT_TRANSPORT_FAILED",
        detail: error instanceof Error ? error.message : String(error),
        httpStatus: 502,
        routeId: route.id,
      });
    }

    if (!response.ok) {
      if (response.status >= 500) {
        invalidateRouteCaches(route);
      }
      throw new EditorCompletionError({
        code: "INLINE_EDIT_UPSTREAM_ERROR",
        detail: `Inline edit endpoint returned HTTP ${response.status}`,
        httpStatus: 502,
        routeId: route.id,
      });
    }

    const payload = (await response.json()) as {
      choices?: ReadonlyArray<{ message?: { content?: unknown } }>;
      usage?: { total_tokens?: unknown };
    };
    const elapsedMs = roundTenth(performance.now() - started);

    const rawContent =
      Array.isArray(payload.choices) &&
      payload.choices.length > 0 &&
      typeof payload.choices[0]?.message?.content === "string"
        ? payload.choices[0].message.content
        : "";
    const replacement = extractInlineEditReplacement(rawContent);

    const totalTokens =
      typeof payload.usage?.total_tokens === "number" && Number.isFinite(payload.usage.total_tokens)
        ? payload.usage.total_tokens
        : Math.max(
            1,
            Math.ceil((cleanSelection.length + replacement.length + cleanInstruction.length) / 4),
          );
    budgetTracker.recordTokens(sessionBudgetKey(route.id, budgetSessionId), totalTokens);

    return {
      replacement,
      latencyMs: elapsedMs,
      routeId: route.id,
      model: resolvedModel,
    };
  };

  return {
    getStatus,
    completeFim,
    runInlineEdit,
  };
}

export const layer = Layer.effect(
  LocalEditorCompletionService,
  Effect.gen(function* () {
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const knownWorkspacesOpt = yield* Effect.serviceOption(KnownWorkspaces);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    const homeOpt = yield* Effect.serviceOption(HostProcess.HomeDirectory);
    const services = yield* Effect.context<never>();
    const runWithContext = Effect.runPromiseWith(services);

    const configuredCwd = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.cwd : undefined;
    const realHomeDir =
      Option.isSome(homeOpt) && !isNetworkPath(homeOpt.value) && NodeFS.existsSync(homeOpt.value)
        ? NodeFS.realpathSync(homeOpt.value)
        : undefined;
    const realServerCwd =
      configuredCwd && !isNetworkPath(configuredCwd) && NodeFS.existsSync(configuredCwd)
        ? NodeFS.realpathSync(configuredCwd)
        : undefined;
    const canUseServerCwdFallback =
      Option.isSome(serverConfigOpt) &&
      Option.isSome(pathOpt) &&
      serverConfigOpt.value.mode !== "desktop" &&
      realServerCwd !== undefined &&
      !isFilesystemRoot(realServerCwd, pathOpt.value) &&
      realServerCwd !== realHomeDir;

    // Always fail closed if no KnownWorkspaces or non-home server cwd boundary authorizes a candidate.
    const assertAllowedWorkspace = async (realCwd: string): Promise<boolean> => {
      if (isNetworkPath(realCwd)) return false;
      if (Option.isSome(knownWorkspacesOpt)) {
        const containsEffect = Option.isSome(homeOpt)
          ? knownWorkspacesOpt.value
              .contains(realCwd)
              .pipe(Effect.provideService(HostProcess.HomeDirectory, homeOpt.value))
          : knownWorkspacesOpt.value.contains(realCwd).pipe(Effect.orElseSucceed(() => false));
        const known = await runWithContext(containsEffect).catch(() => false);
        if (known) return true;
      }
      if (canUseServerCwdFallback && realServerCwd && Option.isSome(pathOpt)) {
        return isWithinRoot(pathOpt.value, realCwd, realServerCwd);
      }
      return false;
    };

    return LocalEditorCompletionService.of(
      createLocalEditorCompletionService({
        ...(canUseServerCwdFallback && realServerCwd !== undefined
          ? { defaultCwd: realServerCwd }
          : {}),
        assertAllowedWorkspace,
      }),
    );
  }),
);

export function layerFromOptions(
  options: LocalEditorCompletionOptions,
): Layer.Layer<LocalEditorCompletionService> {
  return Layer.sync(LocalEditorCompletionService, () =>
    LocalEditorCompletionService.of(createLocalEditorCompletionService(options)),
  );
}
