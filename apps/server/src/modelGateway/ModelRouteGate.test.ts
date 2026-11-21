import { expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  authorizeBeforeNetworkWithRegistry,
  classifyProjectDataClass,
  hostedRouteId,
  isModelRouteAuthorizationError,
  listRoutesForDisplay,
  provisionalHostedRoute,
  toModelRouteSummary,
} from "./ModelRouteGate.ts";
import { ModelRouteRegistry, type HostedAgentRoute } from "./ModelRouteRegistry.ts";

const publicOnly: HostedAgentRoute = {
  id: hostedRouteId("codex"),
  kind: "hosted_agent",
  label: "Codex",
  driverKind: "codex",
  effectiveBaseUrl: null,
  data_classes_allowed: ["public"],
  probe: provisionalHostedRoute("codex").probe,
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
