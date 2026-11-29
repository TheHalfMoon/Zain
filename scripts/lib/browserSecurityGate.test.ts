// @effect-diagnostics nodeBuiltinImport:off - BRW-G01 gate tests verify clean repo sources and built bundles plus mutation controls.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "vite-plus/test";

import { runBrowserSecurityGate } from "./browserSecurityGate.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

async function writeText(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

async function withTempRepo(run: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zain-brw-g01-"));
  try {
    await run(tempRoot);
  } finally {
    await NodeFSP.rm(tempRoot, { recursive: true, force: true });
  }
}

async function seedCleanTempRepo(tempRoot: string): Promise<void> {
  await writeText(
    NodePath.join(tempRoot, "apps/desktop/package.json"),
    JSON.stringify({ name: "@thehalfmoon/desktop", dependencies: {} }),
  );
  await writeText(NodePath.join(tempRoot, "apps/desktop/src/main.ts"), "export const ok = true;\n");
  await writeText(NodePath.join(tempRoot, "apps/server/dist/bin.mjs"), "export const ok = true;\n");
  await writeText(NodePath.join(tempRoot, "apps/web/dist/index.js"), "export const ok = true;\n");
  await writeText(
    NodePath.join(tempRoot, "apps/desktop/dist-electron/main.cjs"),
    "module.exports = {};\n",
  );
}

describe("BRW-G01 / Y-00: browser-cookie import & secret-reader removal gate", () => {
  it("verifies workspace sources and compiled bundles contain zero BrowserImport or native secret readers", async () => {
    const result = await runBrowserSecurityGate({ repoRoot: REPO_ROOT, scanBuiltBundles: true });
    assert.isAbove(result.scannedFileCount, 100);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control (Mutant A): fails when a BrowserImport source file with DPAPI decryption is planted", async () => {
    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);
      const baseline = await runBrowserSecurityGate({
        repoRoot: tempRoot,
        scanBuiltBundles: true,
      });
      assert.deepStrictEqual(baseline.violations, []);

      await writeText(
        NodePath.join(tempRoot, "apps/desktop/src/preview/BrowserImport/Cookies.ts"),
        "export const decrypt = 'CryptUnprotectData';\n",
      );

      const mutated = await runBrowserSecurityGate({
        repoRoot: tempRoot,
        scanBuiltBundles: true,
      });
      assert.isTrue(
        mutated.violations.some((v) =>
          v.includes(
            "Removed browser-import path still present: apps/desktop/src/preview/BrowserImport",
          ),
        ),
        `Expected removed-path violation, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("apps/desktop/src/preview/BrowserImport/Cookies.ts") &&
            v.includes("dpapi-cookie-decrypt"),
        ),
        `Expected dpapi-cookie-decrypt hit, got: ${JSON.stringify(mutated.violations)}`,
      );
    });
  });

  it("mutation control (Mutant B): fails on libsecret search, folded IPC strings, extensionless imports, binarycookies, and desktop keyring dep", async () => {
    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);
      await writeText(
        NodePath.join(tempRoot, "apps/desktop/dist-electron/main.cjs"),
        'module.exports = { path: "~/Library/Cookies/Cookies.binarycookies", ch: "desktop:preview-import-cookies" };\n',
      );
      await writeText(
        NodePath.join(tempRoot, "native/secret-probe/main.c"),
        "void read() { secret_service_search_sync(NULL, NULL, NULL, 0, NULL, NULL); }\n",
      );
      await writeText(
        NodePath.join(tempRoot, "apps/desktop/src/reintro.ts"),
        'export * from "./browserImport";\n',
      );
      await writeText(
        NodePath.join(tempRoot, "apps/desktop/package.json"),
        JSON.stringify({
          name: "@thehalfmoon/desktop",
          dependencies: { "@napi-rs/keyring": "^1.3.0" },
        }),
      );

      const mutated = await runBrowserSecurityGate({
        repoRoot: tempRoot,
        scanBuiltBundles: true,
      });
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("apps/desktop/dist-electron/main.cjs") && v.includes("safari-binarycookies"),
        ),
        `Expected safari-binarycookies hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("apps/desktop/dist-electron/main.cjs") && v.includes("browser-import-ipc"),
        ),
        `Expected browser-import-ipc hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) => v.includes("native/secret-probe/main.c") && v.includes("chromium-keychain-lookup"),
        ),
        `Expected chromium-keychain-lookup hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) => v.includes("apps/desktop/src/reintro.ts") && v.includes("browser-import-ref"),
        ),
        `Expected browser-import-ref hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some((v) => v.includes("@napi-rs/keyring")),
        `Expected @napi-rs/keyring hit, got: ${JSON.stringify(mutated.violations)}`,
      );
    });
  });
});
