import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { defaultReceiptsRoot, openCoreMediationClient } from "./coreMediationGate.ts";

const builtCorePath = "D:\\zain-build\\rust-target\\x86_64-pc-windows-msvc\\release\\zain-core.exe";

describe("coreBridge/coreMediationGate", () => {
  it("returns null when Core is missing and mediation is not required", async () => {
    const client = await openCoreMediationClient({
      env: { ZAIN_CORE_PATH: NodePath.join(NodeOS.tmpdir(), "missing-zain-core.exe") },
      platform: "win32",
      receiptsRoot: NodePath.join(NodeOS.tmpdir(), "zain-gate-null"),
    });
    expect(client).toBeNull();
  });

  it("fail-closed when Core is missing and ZAIN_REQUIRE_CORE_MEDIATION=1", async () => {
    await expect(
      openCoreMediationClient({
        env: {
          ZAIN_CORE_PATH: NodePath.join(NodeOS.tmpdir(), "missing-zain-core.exe"),
          ZAIN_REQUIRE_CORE_MEDIATION: "1",
        },
        platform: "win32",
        receiptsRoot: NodePath.join(NodeOS.tmpdir(), "zain-gate-required"),
      }),
    ).rejects.toMatchObject({ reason: "core_missing" });
  });

  it("opens a client when Core is present", async () => {
    if (!NodeFS.existsSync(builtCorePath)) {
      return;
    }
    const dataRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-gate-open-"));
    const client = await openCoreMediationClient({
      env: { ZAIN_CORE_PATH: builtCorePath },
      platform: "win32",
      receiptsRoot: defaultReceiptsRoot(dataRoot),
    });
    expect(client).not.toBeNull();
    await client?.close();
    NodeFS.rmSync(dataRoot, { recursive: true, force: true });
  });
});
