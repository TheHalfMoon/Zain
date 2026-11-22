import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { openCoreMediationClient } from "./coreMediationGate.ts";

describe("coreBridge require-mediation fail-closed", () => {
  it("refuses when Core is missing and ZAIN_REQUIRE_CORE_MEDIATION=1", async () => {
    await expect(
      openCoreMediationClient({
        env: {
          ZAIN_CORE_PATH: NodePath.join(NodeOS.tmpdir(), "absent-zain-core.exe"),
          ZAIN_REQUIRE_CORE_MEDIATION: "1",
        },
        platform: "win32",
        receiptsRoot: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-req-med-")),
      }),
    ).rejects.toMatchObject({ reason: "core_missing" });
  });
});
