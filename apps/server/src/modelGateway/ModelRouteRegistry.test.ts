import { describe, expect, it } from "vite-plus/test";

import {
  authorizeRoute,
  defaultBudgetFields,
  ModelRouteRegistry,
  raiseDataClass,
  unprobedResult,
  type HostedAgentRoute,
  type LocalOpenAiCompatibleRoute,
} from "./ModelRouteRegistry.ts";

const localUnprobed: LocalOpenAiCompatibleRoute = {
  id: "local-ollama-qwen",
  kind: "local_openai_compatible",
  label: "Ollama Qwen (local)",
  baseUrl: "http://127.0.0.1:11434/v1",
  processImage: null,
  allowedProcessImageNames: ["ollama.exe"],
  sessionToken: null,
  data_classes_allowed: ["public", "private-plan", "private-code"],
  probe: unprobedResult("local"),
  ...defaultBudgetFields(),
};

const hostedPublicOnly: HostedAgentRoute = {
  id: "hosted-codex",
  kind: "hosted_agent",
  label: "Codex",
  driverKind: "codex",
  effectiveBaseUrl: "https://chatgpt.com/backend-api",
  data_classes_allowed: ["public"],
  probe: {
    tool_calls: "pass",
    json_schema: "pass",
    context_tokens: 128_000,
    fim: "fail",
    latency_p50_ms: 400,
    locality: "remote",
  },
  ...defaultBudgetFields(),
};

describe("Z-11 ModelRouteRegistry", () => {
  it("refuses an unknown data class (fail closed)", () => {
    const result = authorizeRoute(localUnprobed, {
      dataClass: "classified-mystery",
      requiredCapabilities: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("Unknown data class refused");
    }
  });

  it("refuses when tool_calls is required but the probe failed", () => {
    const route: LocalOpenAiCompatibleRoute = {
      ...localUnprobed,
      probe: {
        ...unprobedResult("local"),
        tool_calls: "fail",
        json_schema: "pass",
      },
    };
    const result = authorizeRoute(route, {
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/tool_calls required but probe fail/);
    }
  });

  it("refuses when tool_calls is required but still unprobed", () => {
    const result = authorizeRoute(localUnprobed, {
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/tool_calls required but probe unprobed/);
    }
  });

  it("refuses private-code on a public-only hosted route", () => {
    const result = authorizeRoute(hostedPublicOnly, {
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("not authorized for data class private-code");
    }
  });

  it("allows a local route when data class and probes pass", () => {
    const route: LocalOpenAiCompatibleRoute = {
      ...localUnprobed,
      probe: {
        tool_calls: "pass",
        json_schema: "pass",
        context_tokens: 32_768,
        fim: "pass",
        latency_p50_ms: 120,
        locality: "local",
      },
    };
    const result = authorizeRoute(route, {
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls", "json_schema"],
    });
    expect(result).toEqual({ ok: true, routeId: "local-ollama-qwen" });
  });

  it("raiseDataClass never lowers below the workspace floor", () => {
    expect(raiseDataClass("private-code", "public")).toBe("private-code");
    expect(raiseDataClass("private-code", "private-plan")).toBe("private-code");
    expect(raiseDataClass("private-code", "secrets")).toBe("secrets");
    expect(raiseDataClass("private-code", "not-a-class")).toBeNull();
  });

  it("registry.authorize fails closed for an unknown route id", () => {
    const registry = new ModelRouteRegistry([hostedPublicOnly]);
    const result = registry.authorize("missing", {
      dataClass: "public",
      requiredCapabilities: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("Unknown route refused");
    }
  });
});
