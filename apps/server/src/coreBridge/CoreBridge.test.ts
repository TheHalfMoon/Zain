import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { probeCoreHealth } from "./CoreBridge.ts";
import { encodeFrame } from "./frameCodec.ts";

const smokeCorePath = "D:\\zain-build\\smoke-install\\resources\\zain-core\\zain-core.exe";

describe("coreBridge/CoreBridge", () => {
  it("fail-closed when Core binary is missing", async () => {
    await expect(
      probeCoreHealth({
        env: { ZAIN_CORE_PATH: NodePath.join(NodeOS.tmpdir(), "missing-zain-core.exe") },
        platform: "win32",
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ name: "CoreBridgeError", reason: "core_missing" });
  });

  it("fail-closed on unexpected response kind from a mock Core", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-mock-"));
    const script = NodePath.join(dir, "mock-core.mjs");
    NodeFS.writeFileSync(
      script,
      `
const payload = Buffer.from(JSON.stringify({
  protocol_version: 1,
  kind: "response",
  principal: "desktop_host",
  launch_id: 1,
  request_id: 1,
  operation: "version",
  payload: { core_version: "0", build_id: "mock" },
}), "utf8");
const prefix = Buffer.alloc(4);
prefix.writeUInt32BE(payload.length, 0);
process.stdout.write(Buffer.concat([prefix, payload]));
setTimeout(() => process.exit(0), 100);
`,
    );
    try {
      await expect(
        probeCoreHealth({
          env: { ZAIN_CORE_PATH: process.execPath },
          platform: "win32",
          spawn: ((command, _args, options) =>
            NodeChildProcess.spawn(command, [script], options)) as typeof NodeChildProcess.spawn,
          timeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({ name: "CoreBridgeError", reason: "unexpected_response" });
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Health handshake against packaged smoke-install zain-core when present", async () => {
    if (!NodeFS.existsSync(smokeCorePath)) {
      return;
    }
    const result = await probeCoreHealth({
      env: { ZAIN_CORE_PATH: smokeCorePath },
      platform: "win32",
      timeoutMs: 8_000,
      launchId: 42,
      requestId: 7,
    });
    expect(result.corePath).toBe(smokeCorePath);
    expect(result.status).toBe("healthy");
    expect(result.launchId).toBe(42);
    expect(result.requestId).toBe(7);
  });

  it("encodeFrame helper stays available for mock peers", () => {
    const wire = encodeFrame({ kind: "request", operation: "health", protocol_version: 1 });
    expect(wire.length).toBeGreaterThan(4);
  });
});
