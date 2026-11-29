// @effect-diagnostics nodeBuiltinImport:off - EGR-01/EGR-02 static gate tests verify clean workspace sources and mutation controls.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "vite-plus/test";

import { runEgressSecurityGate } from "./egressSecurityGate.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

async function writeText(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

async function withTempRepo(run: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zain-egr-gate-"));
  try {
    await run(tempRoot);
  } finally {
    await NodeFSP.rm(tempRoot, { recursive: true, force: true });
  }
}

async function seedCleanTempRepo(tempRoot: string): Promise<void> {
  await writeText(
    NodePath.join(tempRoot, "packages/contracts/src/settings.ts"),
    "export const s = { enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))) };\n",
  );
  await writeText(
    NodePath.join(tempRoot, "apps/server/src/index.ts"),
    'export const repo = "https://github.com/TheHalfMoon/Zain";\n',
  );
  await writeText(NodePath.join(tempRoot, "apps/desktop/src/main.ts"), "export const ok = true;\n");
  await writeText(NodePath.join(tempRoot, "apps/web/src/main.ts"), "export const ok = true;\n");
  await writeText(NodePath.join(tempRoot, "apps/server/dist/bin.mjs"), "export const ok = true;\n");
  await writeText(NodePath.join(tempRoot, "apps/web/dist/index.js"), "export const ok = true;\n");
  await writeText(
    NodePath.join(tempRoot, "apps/desktop/dist-electron/main.cjs"),
    "module.exports = {};\n",
  );
}

describe("F-05 / EGR-01 / EGR-02: PostHog & donor-egress static security gate", () => {
  it("verifies workspace non-test sources and compiled bundles contain zero PostHog or donor GitHub egress", async () => {
    const result = await runEgressSecurityGate({ repoRoot: REPO_ROOT, scanBuiltBundles: true });
    assert.isAbove(result.scannedFileCount, 100);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control (Mutant A): fails when PostHog telemetry init or AnalyticsService is restored", async () => {
    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);
      const baseline = await runEgressSecurityGate({
        repoRoot: tempRoot,
        scanBuiltBundles: true,
      });
      assert.deepStrictEqual(baseline.violations, []);

      await writeText(
        NodePath.join(tempRoot, "apps/server/src/telemetry/AnalyticsService.ts"),
        'export const endpoint = "https://us.i.posthog.com/batch/";\n',
      );
      await writeText(
        NodePath.join(tempRoot, "apps/server/dist/bin.mjs"),
        'const key = "phc_1234567890abcdefghij";\n',
      );

      const mutated = await runEgressSecurityGate({
        repoRoot: tempRoot,
        scanBuiltBundles: true,
      });
      assert.isTrue(
        mutated.violations.some((v) =>
          v.includes("Removed PostHog telemetry path still present: apps/server/src/telemetry"),
        ),
        `Expected removed-telemetry-path violation, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("apps/server/src/telemetry/AnalyticsService.ts") &&
            v.includes("posthog-telemetry"),
        ),
        `Expected posthog-telemetry hit in source, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) => v.includes("apps/server/dist/bin.mjs") && v.includes("posthog-telemetry"),
        ),
        `Expected posthog-telemetry hit in built bundle, got: ${JSON.stringify(mutated.violations)}`,
      );
    });
  });

  it("mutation control (Mutant B): fails when donor GitHub repo URL or enableProviderUpdateChecks default true is restored", async () => {
    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);

      await writeText(
        NodePath.join(tempRoot, "packages/contracts/src/settings.ts"),
        "export const s = { enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))) };\n",
      );
      await writeText(
        NodePath.join(tempRoot, "apps/server/src/provider/ModelManifest.ts"),
        'export const URL = "https://raw.githubusercontent.com/pingdotgg/zain/main/apps/server/src/provider/model-manifest.json";\n',
      );
      await writeText(
        NodePath.join(tempRoot, "apps/desktop/gnome-extension/metadata.json"),
        '{"url":"https://github.com/PingDotGG/Zain"}\n',
      );

      const mutated = await runEgressSecurityGate({
        repoRoot: tempRoot,
        scanBuiltBundles: true,
      });
      assert.isTrue(
        mutated.violations.some((v) => v.includes("enableProviderUpdateChecks to false")),
        `Expected enableProviderUpdateChecks default violation, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("apps/server/src/provider/ModelManifest.ts") &&
            v.includes("donor-github-egress"),
        ),
        `Expected donor-github-egress hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("apps/desktop/gnome-extension/metadata.json") &&
            v.includes("donor-github-egress"),
        ),
        `Expected mixed-case metadata.json donor-github-egress hit, got: ${JSON.stringify(mutated.violations)}`,
      );
    });
  });
});
