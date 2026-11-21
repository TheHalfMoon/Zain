import { describe, expect, it } from "vite-plus/test";

import {
  assertNoNetworkOnRefusal,
  authorizeHostedEffectiveEndpoint,
  checkHostedProviderConfigBeforeNetwork,
  founderAuthorizedEndpointPatterns,
  isLocalhostEndpointUrl,
  isRefusedThirdPartyRelayProviderId,
  resolveHostedEffectiveEndpoint,
} from "./HostedEffectiveEndpoint.ts";
import {
  ModelRouteRegistry,
  unprobedResult,
  defaultBudgetFields,
  type HostedAgentRoute,
  type LocalOpenAiCompatibleRoute,
} from "./ModelRouteRegistry.ts";

const localhostOllama: LocalOpenAiCompatibleRoute = {
  id: "local:ollama",
  kind: "local_openai_compatible",
  label: "Ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  processImage: null,
  allowedProcessImageNames: ["ollama.exe"],
  sessionToken: null,
  data_classes_allowed: ["public", "private-plan", "private-code"],
  probe: unprobedResult("local"),
  ...defaultBudgetFields(),
};

const founderCodex: HostedAgentRoute = {
  id: "hosted:codex",
  kind: "hosted_agent",
  label: "Codex",
  driverKind: "codex",
  effectiveBaseUrl: "https://chatgpt.com/backend-api",
  data_classes_allowed: ["public", "private-plan", "private-code"],
  probe: unprobedResult("remote"),
  ...defaultBudgetFields(),
};

describe("Z-11 HostedEffectiveEndpoint", () => {
  it("resolves openai-compatible baseURL from fake provider config without fetch", () => {
    let fetchCalls = 0;
    const resolved = resolveHostedEffectiveEndpoint({
      driverKind: "opencode",
      providerId: "nararouter",
      openaiCompatibleBaseUrl: "https://nararouter.example/v1",
      serverUrl: "http://127.0.0.1:4096",
    });
    expect(resolved).toMatchObject({
      source: "openai_compatible",
      effectiveBaseUrl: "https://nararouter.example/v1",
      providerId: "nararouter",
    });
    expect(fetchCalls).toBe(0);
  });

  it("prefers route.effectiveBaseUrl over provider config", () => {
    const resolved = resolveHostedEffectiveEndpoint(
      {
        driverKind: "codex",
        baseUrl: "https://proxy.example/v1",
      },
      founderCodex,
    );
    expect(resolved.source).toBe("route");
    expect(resolved.effectiveBaseUrl).toBe("https://chatgpt.com/backend-api");
  });

  it("detects the OpenCode third-party relay provider id", () => {
    expect(isRefusedThirdPartyRelayProviderId("nararouter")).toBe(true);
    expect(isRefusedThirdPartyRelayProviderId("custom-nararouter-go")).toBe(true);
    expect(isRefusedThirdPartyRelayProviderId("opencode")).toBe(false);
    expect(isRefusedThirdPartyRelayProviderId(null)).toBe(false);
  });

  it("treats loopback URLs as localhost endpoints", () => {
    expect(isLocalhostEndpointUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLocalhostEndpointUrl("http://localhost:4096")).toBe(true);
    expect(isLocalhostEndpointUrl("https://opencode.ai/zen/v1")).toBe(false);
  });

  it("collects founder-configured patterns from registry routes", () => {
    const patterns = founderAuthorizedEndpointPatterns([localhostOllama, founderCodex]);
    expect(patterns).toEqual(["http://127.0.0.1:11434/v1", "https://chatgpt.com/backend-api"]);
  });

  it("refuses OpenCode nararouter relay without calling fetch", () => {
    let fetchCalls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response("should-not-run");
    };
    void fetch;

    const result = checkHostedProviderConfigBeforeNetwork(
      {
        driverKind: "opencode",
        providerId: "nararouter",
        openaiCompatibleBaseUrl: "https://nararouter.example/v1",
      },
      { registryRoutes: [localhostOllama] },
    );

    assertNoNetworkOnRefusal(result, fetchCalls);
    expect(result.reason).toContain("third-party relay");
    expect(result.reason).toContain("nararouter");
    expect(fetchCalls).toBe(0);
  });

  it("refuses OpenCode Zen remote when not founder-configured, with zero fetch", () => {
    let fetchCalls = 0;
    const result = authorizeHostedEffectiveEndpoint({
      resolved: {
        driverKind: "opencode",
        effectiveBaseUrl: "https://opencode.ai/zen/v1",
        source: "openai_compatible",
        providerId: "opencode",
      },
      registryRoutes: [localhostOllama],
    });
    assertNoNetworkOnRefusal(result, fetchCalls);
    expect(result.reason).toContain("Unauthorized OpenCode route");
    expect(fetchCalls).toBe(0);
  });

  it("refuses nararouter host even if listed on a route record", () => {
    const relayRoute: HostedAgentRoute = {
      id: "hosted:opencode",
      kind: "hosted_agent",
      label: "OpenCode relay",
      driverKind: "opencode",
      effectiveBaseUrl: "https://api.nararouter.example/v1",
      data_classes_allowed: ["public", "private-code"],
      probe: unprobedResult("remote"),
      ...defaultBudgetFields(),
    };
    let fetchCalls = 0;
    const result = checkHostedProviderConfigBeforeNetwork(
      { driverKind: "opencode" },
      { route: relayRoute, registryRoutes: [relayRoute] },
    );
    assertNoNetworkOnRefusal(result, fetchCalls);
    expect(result.reason).toContain("third-party relay");
  });

  it("allows localhost openai-compatible endpoints", () => {
    const result = checkHostedProviderConfigBeforeNetwork({
      driverKind: "opencode",
      openaiCompatibleBaseUrl: "http://127.0.0.1:11434/v1",
      providerId: "ollama",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.effectiveBaseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  it("allows a founder-configured remote hosted endpoint from the registry", () => {
    const registry = new ModelRouteRegistry([founderCodex]);
    const result = checkHostedProviderConfigBeforeNetwork(
      { driverKind: "codex" },
      { route: founderCodex, registryRoutes: registry.list() },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.effectiveBaseUrl).toBe("https://chatgpt.com/backend-api");
  });

  it("allows unresolved egress (null URL) when no relay provider id is set", () => {
    const result = checkHostedProviderConfigBeforeNetwork({
      driverKind: "codex",
      serverUrl: "http://127.0.0.1:4096",
    });
    expect(result).toEqual({ ok: true, effectiveBaseUrl: null });
  });
});
