import { expect, it } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  authorizeBeforeNetworkWithRegistry,
  classifyProjectDataClass,
  hostedRouteId,
  isModelRouteAuthorizationError,
  provisionalHostedRoute,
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
