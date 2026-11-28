// @effect-diagnostics nodeBuiltinImport:off - Verifies compiled bundles and third-party license closure on disk.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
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

async function writeText(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

async function withTempRepo(run: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zain-gate-test-"));
  try {
    await run(tempRoot);
  } finally {
    await NodeFSP.rm(tempRoot, { recursive: true, force: true });
  }
}

async function seedCleanTempRepo(tempRoot: string): Promise<void> {
  await writeText(
    NodePath.join(tempRoot, "apps/server/package.json"),
    JSON.stringify({ name: "test-server", dependencies: {} }),
  );
  await writeText(
    NodePath.join(tempRoot, "apps/web/package.json"),
    JSON.stringify({ name: "test-web", dependencies: { "ok-mit-pkg": "1.0.0" } }),
  );
  await writeText(
    NodePath.join(tempRoot, "apps/desktop/package.json"),
    JSON.stringify({ name: "test-desktop", dependencies: {} }),
  );
  await writeText(
    NodePath.join(tempRoot, "apps/web/node_modules/ok-mit-pkg/package.json"),
    JSON.stringify({ name: "ok-mit-pkg", version: "1.0.0", license: "MIT" }),
  );
  await writeText(
    NodePath.join(tempRoot, "apps/web/node_modules/ok-mit-pkg/LICENSE"),
    "MIT License\nCopyright (c) Example\n",
  );
  await writeText(
    NodePath.join(tempRoot, "third-party-licenses.config.json"),
    JSON.stringify({ customNotices: [], packageOverrides: [] }),
  );
  await writeText(NodePath.join(tempRoot, "apps/server/dist/bin.mjs"), "export const ok = true;\n");
  await writeText(
    NodePath.join(tempRoot, "apps/web/dist/index.js"),
    "export const mounted = true;\n",
  );
  await writeText(
    NodePath.join(tempRoot, "apps/desktop/dist-electron/main.cjs"),
    "module.exports = {};\n",
  );
}

describe("PKG-01 / T8: bundle and staged external content gate", () => {
  it("keeps compiled server/web/desktop bundles and manifests free of banned SDKs and license exclusions", async () => {
    const result = await runBundleAndStageContentGate(REPO_ROOT);
    assert.isAbove(result.scannedFileCount, 10);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control: flags planted forbidden modules in leaf scans and temp-repo bundle/manifest gates", async () => {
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

    const cursorCreateRequire = scanCompiledBundleSourceForForbiddenPackages(
      "apps/desktop/dist-electron/main.cjs",
      'const sdk = createRequire(import.meta.url)("@cursor/sdk");\n',
    );
    assert.isNotEmpty(cursorCreateRequire);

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

    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);
      const clean = await runBundleAndStageContentGate(tempRoot);
      assert.deepStrictEqual(clean.violations, []);

      // Mutate temp repo: plant banned SDK artifact, dist-electron createRequire, and manifest deps.
      await writeText(
        NodePath.join(tempRoot, "apps/server/dist/claude-agent-sdk.mjs"),
        'import { query } from "@anthropic-ai/claude-agent-sdk";\n',
      );
      await writeText(
        NodePath.join(tempRoot, "apps/desktop/dist-electron/main.cjs"),
        'const s = createRequire(import.meta.url)("@cursor/sdk");\n',
      );
      await writeText(
        NodePath.join(tempRoot, "apps/server/package.json"),
        JSON.stringify({
          name: "test-server",
          dependencies: { "@anthropic-ai/claude-agent-sdk": "0.3.284" },
        }),
      );
      await writeText(
        NodePath.join(tempRoot, "apps/web/package.json"),
        JSON.stringify({ name: "test-web", optionalDependencies: { "heic-to": "1.5.2" } }),
      );

      const dirty = await runBundleAndStageContentGate(tempRoot);
      assert.isTrue(dirty.violations.some((v) => v.includes("apps/server/dist/")));
      assert.isTrue(dirty.violations.some((v) => v.includes("apps/desktop/dist-electron/")));
      assert.isTrue(
        dirty.violations.some((v) =>
          v.includes("apps/server/package.json dependencies declares forbidden package"),
        ),
      );
      assert.isTrue(
        dirty.violations.some((v) =>
          v.includes("apps/web/package.json optionalDependencies declares forbidden package"),
        ),
      );
    });
  });
});

describe("LIC-01: third-party license closure gate", () => {
  it("accepts the full web/server/desktop production closure with zero unapproved licenses or missing notices", async () => {
    const result = await runThirdPartyLicensePolicyGate(REPO_ROOT);
    assert.isAbove(result.manifest.entries.length, 300);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control: rejects malformed expressions, LGPL-3.0, and unlicensed packages in unit and temp-repo gates", async () => {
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

    // Fail-closed malformed SPDX expressions (must never short-circuit to true on left operand).
    for (const malformed of [
      "MIT OR",
      "MIT OR )",
      "MIT OR (",
      "MIT OR AND",
      "MIT OR MIT WITH",
      "MIT*",
      "MIT, Apache-2.0",
      "MIT; GPL-3.0",
      "()",
      "(MIT OR )",
    ]) {
      assert.isFalse(isApprovedLicenseExpression(malformed), `expected false for ${malformed}`);
    }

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

    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);
      const clean = await runThirdPartyLicensePolicyGate(tempRoot);
      assert.deepStrictEqual(clean.violations, []);

      // Mutate with an LGPL-3.0 package in the closure.
      await writeText(
        NodePath.join(tempRoot, "apps/web/package.json"),
        JSON.stringify({
          name: "test-web",
          dependencies: { "ok-mit-pkg": "1.0.0", "bad-lgpl-pkg": "1.0.0" },
        }),
      );
      await writeText(
        NodePath.join(tempRoot, "apps/web/node_modules/bad-lgpl-pkg/package.json"),
        JSON.stringify({ name: "bad-lgpl-pkg", version: "1.0.0", license: "LGPL-3.0" }),
      );
      await writeText(
        NodePath.join(tempRoot, "apps/web/node_modules/bad-lgpl-pkg/LICENSE"),
        "GNU LESSER GENERAL PUBLIC LICENSE Version 3\n",
      );
      const lgplResult = await runThirdPartyLicensePolicyGate(tempRoot);
      assert.isTrue(
        lgplResult.violations.some((v) =>
          v.includes('bad-lgpl-pkg@1.0.0: disallowed license "LGPL-3.0"'),
        ),
      );

      // Mutate with an unlicensed package (must throw / reject).
      await writeText(
        NodePath.join(tempRoot, "apps/web/package.json"),
        JSON.stringify({ name: "test-web", dependencies: { "unlicensed-pkg": "1.0.0" } }),
      );
      await writeText(
        NodePath.join(tempRoot, "apps/web/node_modules/unlicensed-pkg/package.json"),
        JSON.stringify({ name: "unlicensed-pkg", version: "1.0.0" }),
      );
      await writeText(
        NodePath.join(tempRoot, "apps/web/node_modules/unlicensed-pkg/LICENSE"),
        "Proprietary\n",
      );
      try {
        await runThirdPartyLicensePolicyGate(tempRoot);
        assert.fail("Expected unlicensed package to be rejected");
      } catch (error) {
        assert.match(String(error), /does not declare a distributable license/i);
      }
    });
  });
});
