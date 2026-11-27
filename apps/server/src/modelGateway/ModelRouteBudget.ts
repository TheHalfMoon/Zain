/**
 * Z-11: per-route token and time budgets.
 * Fail closed when a session exhausts the route caps — refuse further turns with a visible reason.
 */

import * as DateTime from "effect/DateTime";

/** Default session token cap (generous but finite; founder can lower per route). */
export const DEFAULT_MAX_TOKENS_PER_SESSION = 500_000;

/** Default session wall-clock cap (30 minutes). */
export const DEFAULT_MAX_DURATION_MS = 30 * 60 * 1000;

export type ModelRouteBudgetLimits = {
  readonly maxTokensPerSession: number;
  readonly maxDurationMs: number;
};

/** Spread onto new route records. */
export function defaultBudgetFields(): ModelRouteBudgetLimits {
  return {
    maxTokensPerSession: DEFAULT_MAX_TOKENS_PER_SESSION,
    maxDurationMs: DEFAULT_MAX_DURATION_MS,
  };
}

export type RouteWithBudget = {
  readonly id: string;
  readonly maxTokensPerSession?: number;
  readonly maxDurationMs?: number;
};

/** Resolve caps with defaults when a persisted route omits them. */
export function resolveRouteBudget(route: RouteWithBudget): ModelRouteBudgetLimits {
  return {
    maxTokensPerSession: route.maxTokensPerSession ?? DEFAULT_MAX_TOKENS_PER_SESSION,
    maxDurationMs: route.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
  };
}

export type SessionBudgetUsage = {
  tokensUsed: number;
  startedAtMs: number;
};

export type BudgetCheckOk = { readonly ok: true };
export type BudgetCheckErr = { readonly ok: false; readonly reason: string };
export type BudgetCheckResult = BudgetCheckOk | BudgetCheckErr;

export function sessionBudgetKey(routeId: string, providerInstanceId: string): string {
  return `${routeId}::${providerInstanceId}`;
}

/**
 * In-memory per-session usage against a route's token / duration caps.
 * Process-local; pairs with ModelRouteGate authorize after data-class / endpoint checks.
 */
export class ModelRouteBudgetTracker {
  readonly #sessions = new Map<string, SessionBudgetUsage>();

  getUsage(key: string): SessionBudgetUsage | undefined {
    const usage = this.#sessions.get(key);
    return usage === undefined ? undefined : { ...usage };
  }

  /** Start (or return) a session clock. First authorize creates the session. */
  ensureSession(
    key: string,
    nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  ): SessionBudgetUsage {
    let usage = this.#sessions.get(key);
    if (usage === undefined) {
      usage = { tokensUsed: 0, startedAtMs: nowMs };
      this.#sessions.set(key, usage);
    }
    return usage;
  }

  /** Accumulate token usage for a session (call after a completed turn / response). */
  recordTokens(
    key: string,
    tokens: number,
    nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  ): void {
    const usage = this.ensureSession(key, nowMs);
    if (tokens > 0) usage.tokensUsed += tokens;
  }

  clear(key?: string): void {
    if (key === undefined) {
      this.#sessions.clear();
      return;
    }
    this.#sessions.delete(key);
  }

  /**
   * Fail closed when tokens or elapsed wall time meet/exceed the route caps.
   * Ensures the session exists so duration starts on first successful check path.
   */
  check(
    route: RouteWithBudget,
    providerInstanceId: string,
    nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  ): BudgetCheckResult {
    const limits = resolveRouteBudget(route);
    const key = sessionBudgetKey(route.id, providerInstanceId);
    const usage = this.ensureSession(key, nowMs);

    if (usage.tokensUsed >= limits.maxTokensPerSession) {
      return {
        ok: false,
        reason: `Route ${route.id} token budget exhausted (${usage.tokensUsed}/${limits.maxTokensPerSession} tokens)`,
      };
    }

    const elapsedMs = nowMs - usage.startedAtMs;
    if (elapsedMs >= limits.maxDurationMs) {
      return {
        ok: false,
        reason: `Route ${route.id} time budget exhausted (${elapsedMs}ms/${limits.maxDurationMs}ms)`,
      };
    }

    return { ok: true };
  }
}

/** Process-wide tracker shared by turn-start auth (tests may construct their own). */
export const sharedModelRouteBudgetTracker = new ModelRouteBudgetTracker();
