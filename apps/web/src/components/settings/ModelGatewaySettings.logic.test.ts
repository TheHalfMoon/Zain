import { describe, expect, it } from "vite-plus/test";

import {
  canProbeModelRoute,
  CLIENT_DEFAULT_MODEL_ROUTES,
  formatModelRouteProbeLine,
  formatModelRouteSourceNote,
} from "./ModelGatewaySettings.logic";

describe("ModelGatewaySettings.logic", () => {
  it("formats probe status for the settings list", () => {
    expect(formatModelRouteProbeLine(CLIENT_DEFAULT_MODEL_ROUTES[0]!.probe)).toContain(
      "tool_calls unprobed",
    );
    expect(formatModelRouteProbeLine(CLIENT_DEFAULT_MODEL_ROUTES[0]!.probe)).toContain("local");
  });

  it("documents provisional vs registry source", () => {
    expect(formatModelRouteSourceNote("provisional")).toContain("Provisional");
    expect(formatModelRouteSourceNote("registry")).toContain("registry");
  });

  it("allows Probe only for local OpenAI-compatible routes", () => {
    expect(canProbeModelRoute(CLIENT_DEFAULT_MODEL_ROUTES[0]!)).toBe(true);
    expect(canProbeModelRoute(CLIENT_DEFAULT_MODEL_ROUTES[1]!)).toBe(false);
  });
});
