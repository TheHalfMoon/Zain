import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { CoreBridgeError } from "./CoreBridge.ts";
import { CoreBridgeSession } from "./CoreBridgeSession.ts";

const debugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";

describe("coreBridge/CoreBridgeSession", () => {
  it("start→health→restart→stop against debug zain-core when present", async () => {
    if (!NodeFS.existsSync(debugCorePath)) {
      return;
    }
    const dataRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-session-"));
    const session = new CoreBridgeSession({
      env: { ZAIN_CORE_PATH: debugCorePath },
      platform: "win32",
      dataRoot,
      timeoutMs: 8_000,
    });
    try {
      await session.start();
      expect(session.state).toBe("running");
      const health = await session.health();
      expect(health.status).toBe("healthy");
      const version = await session.version();
      expect(version.fencingEpoch).toBeGreaterThanOrEqual(1);
      await session.restart();
      expect(session.state).toBe("running");
      const afterRestart = await session.version();
      expect(afterRestart.fencingEpoch).toBeGreaterThan(version.fencingEpoch ?? 0);
    } finally {
      await session.stop();
      expect(session.state).toBe("stopped");
      NodeFS.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("second session on the same data-root fails closed while first holds the lock", async () => {
    if (!NodeFS.existsSync(debugCorePath)) {
      return;
    }
    const dataRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-session-lock-"));
    const first = new CoreBridgeSession({
      env: { ZAIN_CORE_PATH: debugCorePath },
      platform: "win32",
      dataRoot,
      timeoutMs: 8_000,
    });
    const second = new CoreBridgeSession({
      env: { ZAIN_CORE_PATH: debugCorePath },
      platform: "win32",
      dataRoot,
      timeoutMs: 3_000,
    });
    try {
      await first.start();
      await expect(second.start()).rejects.toBeInstanceOf(CoreBridgeError);
    } finally {
      await second.stop();
      await first.stop();
      NodeFS.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("handles concurrent stop() calls and immediate start()->stop()->start() cleanly", async () => {
    if (!NodeFS.existsSync(debugCorePath)) {
      return;
    }
    const dataRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-session-race-"));
    const session = new CoreBridgeSession({
      env: { ZAIN_CORE_PATH: debugCorePath },
      platform: "win32",
      dataRoot,
      timeoutMs: 8_000,
    });
    try {
      await session.stop();
      expect(session.state).toBe("stopped");
      await session.start();
      expect(session.state).toBe("running");
      await Promise.all([session.stop(), session.stop()]);
      expect(session.state).toBe("stopped");
      await session.start();
      expect(session.state).toBe("running");
      await session.stop();
      expect(session.state).toBe("stopped");
      NodeFS.rmSync(dataRoot, { recursive: true, force: true });
      await session.start();
      expect(session.state).toBe("running");
      await session.stop();
      expect(session.state).toBe("stopped");
    } finally {
      await session.stop();
      NodeFS.rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
