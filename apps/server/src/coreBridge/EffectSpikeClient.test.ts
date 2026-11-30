import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { EffectSpikeClient } from "./EffectSpikeClient.ts";

const builtReleaseCorePath =
  "D:\\zain-build\\cargo-target\\x86_64-pc-windows-msvc\\release\\zain-core.exe";
const builtDebugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";
const legacyBuiltCorePath =
  "D:\\zain-build\\rust-target\\x86_64-pc-windows-msvc\\release\\zain-core.exe";
const smokeCorePath = "D:\\zain-build\\smoke-install\\resources\\zain-core\\zain-core.exe";

const resolveTestCore = (): string | null => {
  for (const candidate of [
    builtReleaseCorePath,
    builtDebugCorePath,
    legacyBuiltCorePath,
    smokeCorePath,
  ]) {
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
};

describe("coreBridge/EffectSpikeClient", () => {
  it("fail-closed when Core binary is missing", async () => {
    await expect(
      EffectSpikeClient.open({
        env: { ZAIN_CORE_PATH: NodePath.join(NodeOS.tmpdir(), "missing-zain-core.exe") },
        platform: "win32",
        receiptsRoot: NodePath.join(NodeOS.tmpdir(), "zain-spike-missing"),
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ name: "CoreBridgeError", reason: "core_missing" });
  });

  it("propose→dispatch→report ACP write through --effect-spike when Core is available", async () => {
    const corePath = resolveTestCore();
    if (corePath === null) {
      return;
    }
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-spike-rpc-"));
    const client = await EffectSpikeClient.open({
      env: { ZAIN_CORE_PATH: corePath },
      platform: "win32",
      receiptsRoot: root,
      timeoutMs: 10_000,
    });
    try {
      const digest = NodeCrypto.createHash("sha256").update("hello-core\n", "utf8").digest("hex");
      const proposed = await client.proposeAcpFsWrite({
        logicalOperationId: "op-acp-1",
        exactTarget: "notes.txt",
        inputDigest: digest,
        principal: "server-test",
      });
      expect(proposed.decision).toBe("ALLOW");
      expect(typeof proposed.grant_id).toBe("string");
      const dispatched = await client.dispatch({
        grantId: String(proposed.grant_id),
        executionIdentity: "exec-1",
      });
      expect(typeof dispatched.dispatch_id).toBe("string");
      const reported = await client.report({
        dispatchId: String(dispatched.dispatch_id),
        outcome: "CONFIRMED_APPLIED",
        postconditionDigest: digest,
      });
      expect(reported.outcome).toBe("CONFIRMED_APPLIED");
      expect(NodeFS.existsSync(client.receiptsPath)).toBe(true);
      const receipts = NodeFS.readFileSync(client.receiptsPath, "utf8");
      expect(receipts).toContain("acp.fs.write");
      expect(receipts).toContain("CONFIRMED_APPLIED");
    } finally {
      await client.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
