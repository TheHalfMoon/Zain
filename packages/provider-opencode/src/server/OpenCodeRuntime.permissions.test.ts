import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

describe("toOpenCodePermissionReply", () => {
  it.each([
    ["accept", "once"],
    ["acceptForSession", "once"],
    ["acceptAlways", "once"],
    ["decline", "reject"],
  ] as const)("maps %s to %s under C-24 Core-only grant policy", (decision, reply) => {
    NodeAssert.equal(OpenCodeRuntime.toOpenCodePermissionReply(decision), reply);
  });

  it("exposes single-guard mutation control when mutationAllowAlwaysReply is enabled", () => {
    NodeAssert.equal(
      OpenCodeRuntime.toOpenCodePermissionReply("acceptForSession", {
        mutationAllowAlwaysReply: true,
      }),
      "always",
    );
  });
});
