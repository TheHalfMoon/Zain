import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MAX_DURATION_MS,
  DEFAULT_MAX_TOKENS_PER_SESSION,
  ModelRouteBudgetTracker,
  defaultBudgetFields,
  resolveRouteBudget,
  sessionBudgetKey,
} from "./ModelRouteBudget.ts";

describe("Z-11 ModelRouteBudget", () => {
  it("exposes sensible default token and duration caps", () => {
    expect(defaultBudgetFields()).toEqual({
      maxTokensPerSession: DEFAULT_MAX_TOKENS_PER_SESSION,
      maxDurationMs: DEFAULT_MAX_DURATION_MS,
    });
    expect(DEFAULT_MAX_TOKENS_PER_SESSION).toBeGreaterThan(0);
    expect(DEFAULT_MAX_DURATION_MS).toBeGreaterThan(0);
  });

  it("resolves missing budget fields to defaults", () => {
    expect(resolveRouteBudget({ id: "r" })).toEqual(defaultBudgetFields());
    expect(resolveRouteBudget({ id: "r", maxTokensPerSession: 100, maxDurationMs: 1_000 })).toEqual(
      { maxTokensPerSession: 100, maxDurationMs: 1_000 },
    );
  });

  it("allows a session that is still under token and time budgets", () => {
    const tracker = new ModelRouteBudgetTracker();
    const route = { id: "hosted:codex", maxTokensPerSession: 10_000, maxDurationMs: 60_000 };
    const now = 5_000;
    tracker.ensureSession(sessionBudgetKey(route.id, "inst"), now);
    tracker.recordTokens(sessionBudgetKey(route.id, "inst"), 100, now);

    const result = tracker.check(route, "inst", now + 1_000);
    expect(result.ok).toBe(true);
  });

  it("refuses when token budget is exhausted", () => {
    const tracker = new ModelRouteBudgetTracker();
    const route = { id: "hosted:codex", maxTokensPerSession: 1_000, maxDurationMs: 60_000 };
    tracker.recordTokens(sessionBudgetKey(route.id, "inst"), 1_000);

    const result = tracker.check(route, "inst");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("token budget exhausted");
      expect(result.reason).toContain("1000/1000");
    }
  });

  it("refuses when time budget is exhausted", () => {
    const tracker = new ModelRouteBudgetTracker();
    const route = { id: "hosted:codex", maxTokensPerSession: 50_000, maxDurationMs: 5_000 };
    const startedAt = 10_000;
    tracker.ensureSession(sessionBudgetKey(route.id, "inst"), startedAt);

    const result = tracker.check(route, "inst", startedAt + 5_000);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("time budget exhausted");
      expect(result.reason).toContain("5000ms/5000ms");
    }
  });
});
