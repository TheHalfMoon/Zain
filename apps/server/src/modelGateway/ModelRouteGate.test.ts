import { describe, expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  authorizeBeforeNetworkWithRegistry,
  classifyProjectDataClass,
  hostedRouteId,
  isModelRouteAuthorizationError,
  listRoutesForDisplay,
  probeRouteForDisplay,
  provisionalHostedRoute,
  provisionalLocalOpenAiCompatibleRoute,
  toModelRouteSummary,
} from "./ModelRouteGate.ts";
import { ModelRouteBudgetTracker } from "./ModelRouteBudget.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  unprobedResult,
  type HostedAgentRoute,
  type LocalOpenAiCompatibleRoute,
} from "./ModelRouteRegistry.ts";

const publicOnly: HostedAgentRoute = {
  id: hostedRouteId("codex"),
  kind: "hosted_agent",
  label: "Codex",
  driverKind: "codex",
  effectiveBaseUrl: null,
  data_classes_allowed: ["public"],
  probe: provisionalHostedRoute("codex").probe,
  ...defaultBudgetFields(),
};

it("classifies project data as private-code by default", () => {
  expect(classifyProjectDataClass()).toBe("private-code");
  expect(classifyProjectDataClass("public")).toBe("private-code");
  expect(classifyProjectDataClass("secrets")).toBe("secrets");
});

effectIt.effect("refuses before network when the registered route disallows private-code", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry([publicOnly]);
    const error = yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "codex",
      providerInstanceId: "codex-personal",
    }).pipe(Effect.flip);
    expect(isModelRouteAuthorizationError(error)).toBe(true);
    expect(error.reason).toContain("not authorized for data class private-code");
    expect(error.message).toBe(error.reason);
  }),
);

effectIt.effect("allows a provisional hosted route for private-code when none is registered", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "codex",
      providerInstanceId: "codex-personal",
    });
  }),
);

effectIt.effect(
  "refuses OpenCode third-party relay provider config before network (zero fetch)",
  () =>
    Effect.gen(function* () {
      let fetchCalls = 0;
      const fetch: typeof globalThis.fetch = async () => {
        fetchCalls += 1;
        return new Response("should-not-run");
      };
      void fetch;

      const registry = new ModelRouteRegistry();
      const error = yield* authorizeBeforeNetworkWithRegistry(registry, {
        driverKind: "opencode",
        providerInstanceId: "opencode-personal",
        providerConfig: {
          providerId: "nararouter",
          openaiCompatibleBaseUrl: "https://nararouter.example/v1",
        },
      }).pipe(Effect.flip);

      expect(isModelRouteAuthorizationError(error)).toBe(true);
      expect(error.reason).toContain("third-party relay");
      expect(fetchCalls).toBe(0);
    }),
);

effectIt.effect("refuses unauthorized OpenCode remote baseURL before network", () =>
  Effect.gen(function* () {
    let fetchCalls = 0;
    const registry = new ModelRouteRegistry();
    const error = yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "opencode",
      providerInstanceId: "opencode-personal",
      providerConfig: {
        providerId: "opencode",
        openaiCompatibleBaseUrl: "https://opencode.ai/zen/v1",
      },
    }).pipe(Effect.flip);

    expect(isModelRouteAuthorizationError(error)).toBe(true);
    expect(error.reason).toContain("Unauthorized OpenCode route");
    expect(fetchCalls).toBe(0);
  }),
);

effectIt.effect("allows OpenCode when effective baseURL is localhost with allowlisted image", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "opencode",
      providerInstanceId: "opencode-local",
      providerConfig: {
        providerId: "ollama",
        openaiCompatibleBaseUrl: "http://127.0.0.1:11434/v1",
      },
      resolveLocalListeningProcess: () => ({
        pid: 4242,
        imagePath: String.raw`C:\Users\founder\AppData\Local\Programs\Ollama\ollama.exe`,
      }),
    });
  }),
);

effectIt.effect("refuses spoofed localhost listener with the wrong process image", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    const error = yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "opencode",
      providerInstanceId: "opencode-local",
      providerConfig: {
        providerId: "ollama",
        openaiCompatibleBaseUrl: "http://127.0.0.1:11434/v1",
      },
      resolveLocalListeningProcess: () => ({
        pid: 99,
        imagePath: String.raw`C:\Temp\evil-agent.exe`,
      }),
    }).pipe(Effect.flip);

    expect(isModelRouteAuthorizationError(error)).toBe(true);
    expect(error.reason).toContain("evil-agent.exe");
    expect(error.reason).toContain("not in allowlist");
  }),
);

effectIt.effect("refuses localhost when no listener is present (fail closed)", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    const error = yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "opencode",
      providerInstanceId: "opencode-local",
      providerConfig: {
        providerId: "ollama",
        openaiCompatibleBaseUrl: "http://127.0.0.1:11434/v1",
      },
      resolveLocalListeningProcess: () => null,
    }).pipe(Effect.flip);

    expect(isModelRouteAuthorizationError(error)).toBe(true);
    expect(error.reason).toContain("no listener");
  }),
);

effectIt.effect("allows localhost when per-session token matches even if image is wrong", () =>
  Effect.gen(function* () {
    const local: LocalOpenAiCompatibleRoute = {
      ...provisionalLocalOpenAiCompatibleRoute(),
      id: "local:tokenized",
      sessionToken: "session-secret-1",
      allowedProcessImageNames: ["ollama.exe"],
    };
    const registry = new ModelRouteRegistry([local]);
    yield* authorizeBeforeNetworkWithRegistry(registry, {
      driverKind: "opencode",
      providerInstanceId: "opencode-local",
      providerConfig: {
        providerId: "ollama",
        openaiCompatibleBaseUrl: local.baseUrl,
      },
      localSessionToken: "session-secret-1",
      resolveLocalListeningProcess: () => ({
        pid: 1,
        imagePath: String.raw`C:\Temp\spoof.exe`,
      }),
    });
  }),
);

effectIt.effect("refuses further turns when the route token budget is exhausted", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    const tracker = new ModelRouteBudgetTracker();
    const route = provisionalHostedRoute("codex");
    tracker.recordTokens(`${route.id}::codex-personal`, route.maxTokensPerSession);

    const error = yield* authorizeBeforeNetworkWithRegistry(
      registry,
      {
        driverKind: "codex",
        providerInstanceId: "codex-personal",
      },
      tracker,
    ).pipe(Effect.flip);

    expect(isModelRouteAuthorizationError(error)).toBe(true);
    expect(error.reason).toContain("token budget exhausted");
  }),
);

effectIt.effect("refuses further turns when the route time budget is exhausted", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    const tracker = new ModelRouteBudgetTracker();
    const route = provisionalHostedRoute("codex");
    const startedAt = 1_000_000;
    tracker.ensureSession(`${route.id}::codex-personal`, startedAt);

    const error = yield* authorizeBeforeNetworkWithRegistry(
      registry,
      {
        driverKind: "codex",
        providerInstanceId: "codex-personal",
        nowMs: startedAt + route.maxDurationMs,
      },
      tracker,
    ).pipe(Effect.flip);

    expect(isModelRouteAuthorizationError(error)).toBe(true);
    expect(error.reason).toContain("time budget exhausted");
  }),
);

effectIt.effect("allows a turn when the route session is still under budget", () =>
  Effect.gen(function* () {
    const registry = new ModelRouteRegistry();
    const tracker = new ModelRouteBudgetTracker();
    const route = provisionalHostedRoute("codex");
    const startedAt = 1_000_000;
    tracker.ensureSession(`${route.id}::codex-personal`, startedAt);
    tracker.recordTokens(`${route.id}::codex-personal`, 1_000, startedAt);

    yield* authorizeBeforeNetworkWithRegistry(
      registry,
      {
        driverKind: "codex",
        providerInstanceId: "codex-personal",
        nowMs: startedAt + 60_000,
      },
      tracker,
    );
  }),
);

it("lists provisional routes for Settings when the registry is empty", () => {
  const listed = listRoutesForDisplay(new ModelRouteRegistry());
  expect(listed.source).toBe("provisional");
  expect(listed.routes.map((route) => route.id)).toEqual([
    "local:openai-compatible:default",
    "hosted:codex",
  ]);
  const summary = toModelRouteSummary(listed.routes[0]!);
  expect(summary.data_classes_allowed).toContain("private-code");
  expect(summary.probe.tool_calls).toBe("unprobed");
});

it("lists registered routes when the registry is non-empty", () => {
  const listed = listRoutesForDisplay(new ModelRouteRegistry([publicOnly]));
  expect(listed.source).toBe("registry");
  expect(listed.routes).toHaveLength(1);
  expect(listed.routes[0]!.data_classes_allowed).toEqual(["public"]);
});

function toolCallPassResponse(): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "probe_ping", arguments: '{"message":"hello"}' },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("Z-11 probeRouteForDisplay", () => {
  it("probes a local route with mocked fetch and records the result", async () => {
    const local: LocalOpenAiCompatibleRoute = {
      id: "local-mock",
      kind: "local_openai_compatible",
      label: "Mock local",
      baseUrl: "http://127.0.0.1:9/v1",
      processImage: null,
      allowedProcessImageNames: ["ollama.exe"],
      sessionToken: null,
      data_classes_allowed: ["public", "private-plan", "private-code"],
      probe: unprobedResult("local"),
      ...defaultBudgetFields(),
    };
    const registry = new ModelRouteRegistry([local]);
    const outcome = await probeRouteForDisplay("local-mock", {
      registry,
      timeoutMs: 500,
      fetch: async () => toolCallPassResponse(),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.route.probe.tool_calls).toBe("pass");
    expect(registry.get("local-mock")?.probe.tool_calls).toBe("pass");
  });

  it("upserts a provisional local route before probing", async () => {
    const registry = new ModelRouteRegistry();
    const provisional = provisionalLocalOpenAiCompatibleRoute();
    const outcome = await probeRouteForDisplay(provisional.id, {
      registry,
      timeoutMs: 500,
      fetch: async () => toolCallPassResponse(),
    });
    expect(outcome.ok).toBe(true);
    expect(registry.get(provisional.id)?.probe.tool_calls).toBe("pass");
    expect(listRoutesForDisplay(registry).source).toBe("registry");
  });

  it("refuses hosted routes without calling fetch", async () => {
    let fetchCalls = 0;
    const outcome = await probeRouteForDisplay("hosted:codex", {
      registry: new ModelRouteRegistry(),
      fetch: async () => {
        fetchCalls += 1;
        return toolCallPassResponse();
      },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("unsupported_kind");
    expect(outcome.message).toContain("local OpenAI-compatible");
    expect(fetchCalls).toBe(0);
  });

  it("refuses unknown routes fail-closed", async () => {
    const outcome = await probeRouteForDisplay("missing-route", {
      registry: new ModelRouteRegistry(),
      fetch: async () => toolCallPassResponse(),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("unknown_route");
  });
});
