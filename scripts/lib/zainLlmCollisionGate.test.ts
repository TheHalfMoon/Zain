// @effect-diagnostics nodeBuiltinImport:off - ID-02 gate tests verify clean repo plus non-tautological mutation controls.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "vite-plus/test";

import { runZainLlmCollisionGate } from "./zainLlmCollisionGate.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);

async function writeText(filePath: string, content: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, content, "utf8");
}

async function withTempRepo(run: (tempRoot: string) => Promise<void>): Promise<void> {
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zain-id02-gate-"));
  try {
    await run(tempRoot);
  } finally {
    await NodeFSP.rm(tempRoot, { recursive: true, force: true });
  }
}

async function seedCleanTempRepo(tempRoot: string): Promise<void> {
  await writeText(
    NodePath.join(tempRoot, "package.json"),
    JSON.stringify({ name: "@thehalfmoon/monorepo", private: true }),
  );
  await writeText(
    NodePath.join(tempRoot, "apps/server/package.json"),
    JSON.stringify({ name: "zain", private: true }),
  );
  await writeText(
    NodePath.join(tempRoot, "packages/shared/package.json"),
    JSON.stringify({ name: "@thehalfmoon/shared", private: true }),
  );
  await writeText(
    NodePath.join(tempRoot, "crates/core/Cargo.toml"),
    '[package]\nname = "zain-core"\nversion = "0.0.0"\npublish = false\n',
  );
  await writeText(
    NodePath.join(tempRoot, "apps/server/src/index.ts"),
    'export const envPrefix = "ZAIN_";\n',
  );
}

describe("N-03 / ID-02: package/crate private lock & Zain-LLM non-collision gate", () => {
  it("verifies workspace manifests, crates, and source code have zero Zain-LLM collisions and block publishing", async () => {
    const result = await runZainLlmCollisionGate({ repoRoot: REPO_ROOT });
    assert.isAbove(result.scannedFileCount, 50);
    assert.deepStrictEqual(result.violations, []);
  });

  it("mutation control (Mutant A): fails when ZAINLLM_ env var or zain-llm package/crate identifier is planted", async () => {
    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);
      const baseline = await runZainLlmCollisionGate({ repoRoot: tempRoot });
      assert.deepStrictEqual(baseline.violations, []);

      await writeText(
        NodePath.join(tempRoot, "apps/server/src/modelGateway.ts"),
        'export const key = process.env.ZAINLLM_API_KEY ?? "";\n',
      );
      await writeText(
        NodePath.join(tempRoot, "packages/zain-llm/package.json"),
        JSON.stringify({ name: "@thehalfmoon/zain-llm", private: true }),
      );

      const mutated = await runZainLlmCollisionGate({ repoRoot: tempRoot });
      assert.isTrue(
        mutated.violations.some((v) => v.includes("[zainllm-env-collision]")),
        `Expected zainllm-env-collision hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some((v) => v.includes("[zain-llm-package-name]")),
        `Expected zain-llm-package-name hit, got: ${JSON.stringify(mutated.violations)}`,
      );
    });
  });

  it("mutation control (Mutant B): fails when a workspace package omits private:true or a Rust crate enables publish", async () => {
    await withTempRepo(async (tempRoot) => {
      await seedCleanTempRepo(tempRoot);

      await writeText(
        NodePath.join(tempRoot, "apps/server/package.json"),
        JSON.stringify({ name: "zain" }),
      );
      await writeText(
        NodePath.join(tempRoot, "crates/core/Cargo.toml"),
        '[package]\nname = "zain-core"\nversion = "0.0.0"\npublish = true\n',
      );

      const mutated = await runZainLlmCollisionGate({ repoRoot: tempRoot });
      assert.isTrue(
        mutated.violations.some(
          (v) =>
            v.includes("[workspace-package-not-private]") && v.includes("apps/server/package.json"),
        ),
        `Expected workspace-package-not-private hit, got: ${JSON.stringify(mutated.violations)}`,
      );
      assert.isTrue(
        mutated.violations.some(
          (v) => v.includes("[crate-publish-not-disabled]") && v.includes("crates/core/Cargo.toml"),
        ),
        `Expected crate-publish-not-disabled hit, got: ${JSON.stringify(mutated.violations)}`,
      );
    });
  });
});
