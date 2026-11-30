import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { EffectSpikeClient } from "./EffectSpikeClient.ts";
import { mediateAcpFsWrite, mediateCodexExecApproval } from "./mediateEffect.ts";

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

describe("coreBridge/mediateEffect", () => {
  it("mediates ACP write through Core before performing the write", async () => {
    const corePath = resolveTestCore();
    if (corePath === null) {
      return;
    }
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-mediate-acp-"));
    const target = NodePath.join(root, "out.txt");
    const client = await EffectSpikeClient.open({
      env: { ZAIN_CORE_PATH: corePath },
      platform: "win32",
      receiptsRoot: root,
      timeoutMs: 10_000,
    });
    try {
      let wrote = false;
      const result = await mediateAcpFsWrite({
        client,
        logicalOperationId: "mediate-acp-1",
        exactTarget: target,
        contents: "mediated\n",
        principal: "server-test",
        performWrite: async () => {
          wrote = true;
          NodeFS.writeFileSync(target, "mediated\n", "utf8");
        },
      });
      expect(wrote).toBe(true);
      expect(result.outcome).toBe("CONFIRMED_APPLIED");
      expect(NodeFS.readFileSync(target, "utf8")).toBe("mediated\n");
      const receipts = NodeFS.readFileSync(client.receiptsPath, "utf8");
      expect(receipts).toContain("effect.dispatch");
      expect(receipts).toContain("CONFIRMED_APPLIED");
    } finally {
      await client.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records Codex exec approval under Core authority", async () => {
    const corePath = resolveTestCore();
    if (corePath === null) {
      return;
    }
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-mediate-codex-"));
    const client = await EffectSpikeClient.open({
      env: { ZAIN_CORE_PATH: corePath },
      platform: "win32",
      receiptsRoot: root,
      timeoutMs: 10_000,
    });
    try {
      const result = await mediateCodexExecApproval({
        client,
        logicalOperationId: "mediate-codex-1",
        exactTarget: "echo hello",
        principal: "server-test",
        approved: true,
      });
      expect(result.decision).toBe("ALLOW");
      expect(result.grantId).not.toBeNull();
      const receipts = NodeFS.readFileSync(client.receiptsPath, "utf8");
      expect(receipts).toContain("codex.approval.exec_command");
    } finally {
      await client.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists a genuine DENY receipt when Codex exec approval is denied", async () => {
    const corePath = resolveTestCore();
    if (corePath === null) {
      return;
    }
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-mediate-codex-deny-"));
    const client = await EffectSpikeClient.open({
      env: { ZAIN_CORE_PATH: corePath },
      platform: "win32",
      receiptsRoot: root,
      timeoutMs: 10_000,
    });
    try {
      const result = await mediateCodexExecApproval({
        client,
        logicalOperationId: "mediate-codex-deny-1",
        exactTarget: "rm -rf /tmp/denied",
        principal: "server-test",
        approved: false,
      });
      expect(result.decision).toBe("DENY");
      expect(result.grantId).toBeNull();
      const receipts = NodeFS.readFileSync(client.receiptsPath, "utf8");
      expect(receipts).toContain("codex.approval.exec_command");
      expect(receipts).toContain('"decision":"DENY"');
      expect(receipts).not.toContain('"decision":"ALLOW"');
      expect(receipts).not.toContain('"kind":"effect.dispatch"');
    } finally {
      await client.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
