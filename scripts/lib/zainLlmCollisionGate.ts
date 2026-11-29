// @effect-diagnostics nodeBuiltinImport:off - ID-02 collision gate inspects workspace manifests, crates, and sources.

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

interface CollisionRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const COLLISION_RULES: ReadonlyArray<CollisionRule> = [
  { id: "zainllm-env-collision", pattern: /\bZAINLLM_[A-Z0-9_]*\b/ },
  { id: "zain-llm-identifier", pattern: /@thehalfmoon\/zain[-_]llm\b|\bzain[-_]llm\b/i },
];

const FAST_COLLISION_PREFILTER_RE = /ZAINLLM_|zain[-_]llm/i;

const SOURCE_ROOTS = ["apps", "packages", "crates", "scripts"] as const;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-electron",
  "prod-resources",
  "resources",
  "target",
  "build",
  "third_party",
  "THIRD_PARTY",
  ".next",
]);
const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".toml",
  ".rs",
  ".sh",
  ".ps1",
  ".yml",
  ".yaml",
]);
const SELF_GATE_REL_PATHS = new Set([
  "scripts/lib/zainLlmCollisionGate.ts",
  "scripts/lib/zainLlmCollisionGate.test.ts",
  "scripts/check-zain-product-identity.mjs",
  "scripts/check-zain-product-identity.test.mjs",
]);

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listWorkspacePackageManifests(repoRoot: string): Promise<ReadonlyArray<string>> {
  const manifests: string[] = [];
  const rootManifest = NodePath.join(repoRoot, "package.json");
  if (await pathExists(rootManifest)) manifests.push(rootManifest);

  for (const parent of ["apps", "packages"] as const) {
    const parentDir = NodePath.join(repoRoot, parent);
    if (!(await pathExists(parentDir))) continue;
    for (const entry of await NodeFSP.readdir(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const pkgJson = NodePath.join(parentDir, entry.name, "package.json");
      if (await pathExists(pkgJson)) manifests.push(pkgJson);
    }
  }
  return manifests.sort();
}

async function listCrateManifests(repoRoot: string): Promise<ReadonlyArray<string>> {
  const manifests: string[] = [];
  const cratesDir = NodePath.join(repoRoot, "crates");
  if (!(await pathExists(cratesDir))) return manifests;
  for (const entry of await NodeFSP.readdir(cratesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const cargoToml = NodePath.join(cratesDir, entry.name, "Cargo.toml");
    if (await pathExists(cargoToml)) manifests.push(cargoToml);
  }
  return manifests.sort();
}

async function listSourceFiles(repoRoot: string): Promise<ReadonlyArray<string>> {
  const results: string[] = [];
  const stack: string[] = [];
  for (const rel of SOURCE_ROOTS) {
    const abs = NodePath.join(repoRoot, rel);
    if (await pathExists(abs)) stack.push(abs);
  }
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of await NodeFSP.readdir(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!TEXT_EXTENSIONS.has(NodePath.extname(entry.name).toLowerCase())) continue;
      const rel = NodePath.relative(repoRoot, fullPath).replaceAll("\\", "/");
      if (SELF_GATE_REL_PATHS.has(rel)) continue;
      results.push(fullPath);
    }
  }
  return results.sort();
}

export async function runZainLlmCollisionGate(options: { readonly repoRoot: string }): Promise<{
  readonly scannedFileCount: number;
  readonly violations: ReadonlyArray<string>;
}> {
  const { repoRoot } = options;
  const violations: string[] = [];

  const packageManifests = await listWorkspacePackageManifests(repoRoot);
  for (const manifestPath of packageManifests) {
    const rel = NodePath.relative(repoRoot, manifestPath).replaceAll("\\", "/");
    const parsed = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8")) as {
      readonly name?: unknown;
      readonly private?: unknown;
    };
    if (parsed.private !== true) {
      violations.push(`[workspace-package-not-private] ${rel} must declare "private": true`);
    }
    if (typeof parsed.name === "string" && /zain[-_]llm/i.test(parsed.name)) {
      violations.push(`[zain-llm-package-name] ${rel} uses forbidden name "${parsed.name}"`);
    }
  }

  const crateManifests = await listCrateManifests(repoRoot);
  for (const cargoPath of crateManifests) {
    const rel = NodePath.relative(repoRoot, cargoPath).replaceAll("\\", "/");
    const text = await NodeFSP.readFile(cargoPath, "utf8");
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(text);
    const crateName = nameMatch?.[1] ?? "";
    if (!/^zain-[a-z0-9-]+$/.test(crateName) || /zain[-_]llm|wepld/i.test(crateName)) {
      violations.push(`[invalid-crate-name] ${rel} declares unapproved crate name "${crateName}"`);
    }
    if (!/^\s*publish\s*=\s*false\b/m.test(text)) {
      violations.push(`[crate-publish-not-disabled] ${rel} must declare publish = false`);
    }
  }

  const sourceFiles = await listSourceFiles(repoRoot);
  for (const filePath of sourceFiles) {
    const rel = NodePath.relative(repoRoot, filePath).replaceAll("\\", "/");
    const content = await NodeFSP.readFile(filePath, "utf8");
    if (!FAST_COLLISION_PREFILTER_RE.test(content)) continue;
    for (const rule of COLLISION_RULES) {
      if (rule.pattern.test(content)) {
        violations.push(`[${rule.id}] ${rel} contains forbidden Zain-LLM collision identifier`);
      }
    }
  }

  violations.sort();
  return {
    scannedFileCount: packageManifests.length + crateManifests.length + sourceFiles.length,
    violations,
  };
}
