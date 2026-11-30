import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { defaultCoreDataRoot, openCoreRuntime } from "./openCoreRuntime.ts";

const debugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";

describe("coreBridge/openCoreRuntime", () => {
  it("defaults core-data root under ~/.zain-ide and honors ZAIN_HOME", () => {
    const home = NodePath.join("C:", "Users", "example");
    expect(defaultCoreDataRoot(home)).toBe(NodePath.join(home, ".zain-ide", "core-data"));
    expect(defaultCoreDataRoot(home, {})).toBe(NodePath.join(home, ".zain-ide", "core-data"));
    const zainHome = NodePath.join("D:", "isolated-zain-home");
    expect(defaultCoreDataRoot(home, { ZAIN_HOME: zainHome })).toBe(
      NodePath.join(zainHome, "core-data"),
    );
  });

  it("starts framed session and nested effect-spike client when Core is present", async () => {
    if (!NodeFS.existsSync(debugCorePath)) {
      return;
    }
    const dataRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-runtime-"));
    const runtime = await openCoreRuntime({
      env: { ZAIN_CORE_PATH: debugCorePath },
      platform: "win32",
      dataRoot,
      timeoutMs: 8_000,
    });
    try {
      expect(runtime.session.state).toBe("running");
      const health = await runtime.session.health();
      expect(health.status).toBe("healthy");
      expect(runtime.effectClient).not.toBeNull();
      const ping = await runtime.effectClient!.request({ op: "ping" });
      expect(ping.ok).toBe(true);
      expect(typeof ping.fencing_epoch).toBe("number");
    } finally {
      await runtime.close();
      NodeFS.rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
