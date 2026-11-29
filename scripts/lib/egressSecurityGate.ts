// @effect-diagnostics nodeBuiltinImport:off - Egress security gate scans workspace sources and compiled bundles on disk.

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const REMOVED_TELEMETRY_PATHS = ["apps/server/src/telemetry"] as const;

interface ForbiddenEgressRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const FORBIDDEN_EGRESS_RULES: ReadonlyArray<ForbiddenEgressRule> = [
  {
    id: "posthog-telemetry",
    pattern:
      /us\.i\.posthog\.com|eu\.i\.posthog\.com|app\.posthog\.com|\bposthog-node\b|\bposthog-js\b|\bphc_[A-Za-z0-9]{20,}\b|\bZAIN_POSTHOG_KEY\b|\bAnalyticsService\b|\bProviderUsageAnalytics\b|\bDelegatedTaskAnalytics\b/,
  },
  {
    id: "donor-github-egress",
    pattern:
      /raw\.githubusercontent\.com\/pingdotgg\/zain|github\.com\/pingdotgg\/zain|["'`]pingdotgg\/zain["'`]/i,
  },
];

const FAST_EGRESS_PREFILTER_RE =
  /posthog\.com|posthog-node|posthog-js|phc_|ZAIN_POSTHOG_KEY|AnalyticsService|ProviderUsageAnalytics|DelegatedTaskAnalytics|pingdotgg\/zain/i;

const SOURCE_SCAN_PREFIXES = ["apps/server/src", "apps/desktop/src", "apps/web/src"] as const;
const ADDITIONAL_SHIPPED_FILES = [
  "apps/desktop/gnome-extension/metadata.json",
  "scripts/npm-launcher/zain.mjs",
  "scripts/install.sh",
  "scripts/install.ps1",
] as const;
const SOURCE_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-electron",
  "prod-resources",
  "resources",
  "build",
  ".next",
]);
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const TEST_FILE_RE = /\.test\.[a-z]+$/i;
const TESTKIT_FIXTURE_RE = /(?:^|\/)testkit\/fixtures(?:\/|$)/;
const BUNDLE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".js.map", ".mjs.map", ".cjs.map"]);

function isBundleFile(name: string): boolean {
  for (const ext of BUNDLE_EXTENSIONS) {
    if (name.endsWith(ext)) return true;
  }
  return false;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function directoryExists(targetPath: string): Promise<boolean> {
  try {
    return (await NodeFSP.lstat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function listNonTestSourceFiles(repoRoot: string): Promise<ReadonlyArray<string>> {
  const roots: string[] = [];
  for (const rel of SOURCE_SCAN_PREFIXES) {
    const abs = NodePath.join(repoRoot, rel);
    if (await directoryExists(abs)) roots.push(abs);
  }
  const packagesDir = NodePath.join(repoRoot, "packages");
  if (await directoryExists(packagesDir)) {
    const pkgEntries = await NodeFSP.readdir(packagesDir, { withFileTypes: true });
    for (const pkg of pkgEntries) {
      if (!pkg.isDirectory() || pkg.isSymbolicLink()) continue;
      const srcDir = NodePath.join(packagesDir, pkg.name, "src");
      if (await directoryExists(srcDir)) roots.push(srcDir);
    }
  }

  const results: string[] = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const entries = await NodeFSP.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SOURCE_SKIP_DIRS.has(entry.name)) stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = NodePath.extname(entry.name);
      if (!SOURCE_EXTENSIONS.has(ext) || TEST_FILE_RE.test(entry.name)) continue;
      const rel = NodePath.relative(repoRoot, fullPath).replaceAll("\\", "/");
      if (TESTKIT_FIXTURE_RE.test(rel)) continue;
      results.push(fullPath);
    }
  }
  for (const rel of ADDITIONAL_SHIPPED_FILES) {
    const abs = NodePath.join(repoRoot, rel);
    if (await pathExists(abs)) results.push(abs);
  }
  return results.sort();
}

async function listBundleFiles(distDir: string): Promise<ReadonlyArray<string>> {
  const results: string[] = [];
  const stack = [distDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const entries = await NodeFSP.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") stack.push(fullPath);
      } else if (entry.isFile() && isBundleFile(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

export function scanContentForForbiddenEgress(
  relPath: string,
  content: string,
): ReadonlyArray<string> {
  if (!FAST_EGRESS_PREFILTER_RE.test(content)) return [];
  const hits: string[] = [];
  for (const rule of FORBIDDEN_EGRESS_RULES) {
    if (rule.pattern.test(content)) {
      hits.push(`${relPath} matches forbidden egress rule [${rule.id}]`);
    }
  }
  return hits;
}

const DISABLED_UPDATE_CHECKS_DEFAULT_RE =
  /enableProviderUpdateChecks\s*:\s*Schema\.Boolean\.pipe\s*\(\s*Schema\.withDecodingDefault\s*\(\s*Effect\.succeed\s*\(\s*false\s*,?\s*\)\s*,?\s*\)\s*,?\s*\)/;

export async function runEgressSecurityGate(options: {
  readonly repoRoot: string;
  readonly scanBuiltBundles?: boolean;
}): Promise<{
  readonly scannedFileCount: number;
  readonly violations: ReadonlyArray<string>;
}> {
  const { repoRoot, scanBuiltBundles = true } = options;
  const violations: string[] = [];

  for (const rel of REMOVED_TELEMETRY_PATHS) {
    if (await pathExists(NodePath.join(repoRoot, rel))) {
      violations.push(`Removed PostHog telemetry path still present: ${rel}`);
    }
  }

  const settingsPath = NodePath.join(repoRoot, "packages/contracts/src/settings.ts");
  if (!(await pathExists(settingsPath))) {
    violations.push("Missing contracts settings file: packages/contracts/src/settings.ts");
  } else {
    const settingsSource = await NodeFSP.readFile(settingsPath, "utf8");
    if (!DISABLED_UPDATE_CHECKS_DEFAULT_RE.test(settingsSource)) {
      violations.push(
        "packages/contracts/src/settings.ts must default enableProviderUpdateChecks to false",
      );
    }
  }

  const filesToScan: string[] = [...(await listNonTestSourceFiles(repoRoot))];
  if (scanBuiltBundles) {
    const bundleSpecs: ReadonlyArray<{ readonly rel: string; readonly required: boolean }> = [
      { rel: "apps/server/dist", required: true },
      { rel: "apps/web/dist", required: true },
      { rel: "apps/desktop/dist-electron", required: true },
    ];
    for (const spec of bundleSpecs) {
      const dir = NodePath.join(repoRoot, spec.rel);
      if (!(await directoryExists(dir))) {
        if (spec.required) violations.push(`Missing built bundle output in ${spec.rel}`);
        continue;
      }
      const bundleFiles = await listBundleFiles(dir);
      if (bundleFiles.length === 0) {
        violations.push(`Missing built bundle files in ${spec.rel}`);
        continue;
      }
      filesToScan.push(...bundleFiles);
    }
  }

  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(64, filesToScan.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < filesToScan.length) {
        const file = filesToScan[nextIndex++];
        if (!file) continue;
        const content = await NodeFSP.readFile(file, "utf8");
        const rel = NodePath.relative(repoRoot, file).replaceAll("\\", "/");
        const hits = scanContentForForbiddenEgress(rel, content);
        if (hits.length > 0) violations.push(...hits);
      }
    }),
  );

  violations.sort();
  return { scannedFileCount: filesToScan.length, violations };
}
