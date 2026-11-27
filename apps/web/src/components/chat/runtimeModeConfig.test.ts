import { DEFAULT_RUNTIME_MODE as CONTRACT_DEFAULT_RUNTIME_MODE } from "@thehalfmoon/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_RUNTIME_MODE } from "~/types";
import { resolveCompatibleRuntimeMode, runtimeModeOptions } from "./runtimeModeConfig";

describe("F-07 / UI-01: runtimeModeConfig", () => {
  it("defaults to Supervised and excludes Full access from selectable options", () => {
    expect(CONTRACT_DEFAULT_RUNTIME_MODE).toBe("approval-required");
    expect(DEFAULT_RUNTIME_MODE).toBe("approval-required");
    expect(runtimeModeOptions).toEqual(["approval-required", "auto-accept-edits", "auto"]);
    expect(runtimeModeOptions).not.toContain("full-access");
  });

  it("clamps legacy full-access modes down to Supervised", () => {
    const withAll = resolveCompatibleRuntimeMode("full-access", [
      "approval-required",
      "auto-accept-edits",
      "full-access",
    ]);
    expect(withAll.modes).toEqual(["approval-required", "auto-accept-edits"]);
    expect(withAll.mode).toBe("approval-required");

    const withEmpty = resolveCompatibleRuntimeMode("full-access", []);
    expect(withEmpty.mode).toBe("approval-required");
  });
});
