// @effect-diagnostics nodeBuiltinImport:off - Verifies compiled bundles and third-party license closure on disk.

import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "vite-plus/test";

import {
  findDisallowedLicenseEntries,
  isApprovedLicenseExpression,
  runBundleAndStageContentGate,
  runThirdPartyLicensePolicyGate,
  scanCompiledBundleSourceForForbiddenPackages,
} from "./bundleContentGate.ts";
import { selectCliRuntimeExternalDependencies } from "./cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "./desktop-external-packages.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

describe("PKG-01 / T8: bundle and staged external content gate", () => {
  it("keeps compiled server/web bundles and staged dependencies free of banned SDKs and license exclusions", async () => {
    const result = await runBundleAndStageContentGate(REPO_ROOT);
    assert.isAbove(result.scannedFileCount, 10);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control: rejects synthetic bundle or staged dependency containing claude-agent-sdk, @cursor/sdk, heic-to, or electron-webauthn", () => {
    const claudeInlined = scanCompiledBundleSourceForForbiddenPackages(
      "apps/server/dist/claudeHistoryWorker.mjs",
      "// ../../node_modules/.pnpm/@anthropic-ai+claude-agent-sdk@0.3.284/node_modules/@anthropic-ai/claude-agent-sdk/index.mjs\nexport const x = 1;\n",
    );
    assert.isNotEmpty(claudeInlined);

    const claudeImport = scanCompiledBundleSourceForForbiddenPackages(
      "apps/server/dist/bin.mjs",
      'import { query } from "@anthropic-ai/claude-agent-sdk";\n',
    );
    assert.isNotEmpty(claudeImport);

    const heicMap = scanCompiledBundleSourceForForbiddenPackages(
      "apps/web/dist/imageCompression.js.map",
      JSON.stringify({
        sources: ["../../node_modules/.pnpm/heic-to@1.5.2/node_modules/heic-to/csp.js"],
      }),
    );
    assert.isNotEmpty(heicMap);

    assert.deepStrictEqual(
      selectCliRuntimeExternalDependencies({
        "@anthropic-ai/claude-agent-sdk": "^0.3.284",
        "@cursor/sdk": "1.0.22",
        "@clerk/electron-passkeys": "0.0.3",
      }),
      {},
    );
    assert.deepStrictEqual(
      selectDesktopRuntimeExternalDependencies({
        "electron-webauthn": "1.3.1",
        "@clerk/electron-passkeys": "0.0.3",
      }),
      {},
    );
  });
});

describe("LIC-01: third-party license closure gate", () => {
  it("accepts the full web/server/desktop production closure with zero unapproved licenses or missing notices", async () => {
    const result = await runThirdPartyLicensePolicyGate(REPO_ROOT);
    assert.isAbove(result.manifest.entries.length, 300);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control: rejects LGPL-3.0 (heic-to), empty/unlicensed (electron-webauthn), and standalone GPL/MPL licenses", () => {
    assert.isFalse(isApprovedLicenseExpression("LGPL-3.0"));
    assert.isFalse(isApprovedLicenseExpression(""));
    assert.isFalse(isApprovedLicenseExpression("GPL-3.0-or-later"));
    assert.isFalse(isApprovedLicenseExpression("MIT AND GPL-3.0-only"));
    assert.isFalse(isApprovedLicenseExpression("MPL-2.0"));
    assert.isFalse(isApprovedLicenseExpression("SEE LICENSE IN README.md"));
    assert.isTrue(isApprovedLicenseExpression("(MIT OR GPL-3.0-or-later)"));
    assert.isTrue(isApprovedLicenseExpression("(MPL-2.0 OR Apache-2.0)"));
    assert.isFalse(isApprovedLicenseExpression("MIT WITH Proprietary-Exception"));
    assert.isTrue(isApprovedLicenseExpression("Apache-2.0 WITH LLVM-exception"));

    const violations = findDisallowedLicenseEntries([
      {
        bundles: ["web"],
        kind: "package",
        license: "LGPL-3.0",
        name: "heic-to",
        noticeText: "GNU LESSER GENERAL PUBLIC LICENSE",
        sourceUrl: null,
        version: "1.5.2",
      },
      {
        bundles: ["desktop"],
        kind: "package",
        license: "",
        name: "electron-webauthn",
        noticeText: "",
        sourceUrl: null,
        version: "1.3.1",
      },
    ]);
    assert.lengthOf(violations, 3);
  });
});
