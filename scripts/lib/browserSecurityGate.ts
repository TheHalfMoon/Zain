// @effect-diagnostics nodeBuiltinImport:off - Build security gate scans workspace sources and compiled bundles on disk.

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const REMOVED_BROWSER_IMPORT_PATHS = [
  "apps/desktop/src/preview/BrowserImport",
  "native/browser-secret",
  "apps/desktop/scripts/build-browser-secret.mjs",
  "apps/desktop/scripts/browser-secret-native.test.mjs",
  "packages/contracts/src/browserImport.ts",
  "apps/web/src/components/settings/BrowserImportWizard.tsx",
  "apps/web/src/components/settings/browserImportWizard.logic.ts",
  "apps/web/src/components/settings/browserImportProductSurface.ts",
  "apps/desktop/resources/browser-secret",
  "apps/desktop/prod-resources/browser-secret",
] as const;

interface ForbiddenPatternRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const FORBIDDEN_PATTERN_RULES: ReadonlyArray<ForbiddenPatternRule> = [
  {
    id: "browser-import-ref",
    pattern:
      /\bBrowserImport\b|preview[/\\]BrowserImport|[/\\"']browserImport(?:\.[mc]?[jt]s)?(?:["'/?#]|$)/,
  },
  {
    id: "browser-secret-helper",
    pattern: /t3-browser-secret|zain-browser-secret|build-browser-secret/,
  },
  {
    id: "dpapi-cookie-decrypt",
    pattern: /CryptUnprotectData/,
  },
  {
    id: "safari-binarycookies",
    pattern: /Cookies\.binarycookies/,
  },
  {
    id: "browser-import-ipc",
    pattern:
      /PREVIEW_IMPORT_COOKIES_CHANNEL|PREVIEW_IMPORT_SOURCES_CHANNEL|desktop:preview-import-cookies|desktop:preview-import-sources|\bimportBrowserCookies\b|\blistBrowserImportSources\b/,
  },
  {
    id: "chromium-keychain-lookup",
    pattern: /secret_service_search(?:_items)?_sync|Chrome Safe Storage|Chromium Safe Storage/,
  },
];

const FAST_PREFILTER_RE =
  /BrowserImport|browserImport|browser-secret|CryptUnprotectData|Cookies\.binarycookies|PREVIEW_IMPORT_|desktop:preview-import-|importBrowserCookies|listBrowserImportSources|secret_service_search|Chrome Safe Storage|Chromium Safe Storage/;

const SOURCE_SCAN_ROOTS = ["apps", "packages", "scripts", "native"] as const;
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
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".c",
  ".h",
  ".cpp",
  ".rs",
  ".ps1",
  ".sh",
  ".py",
]);
const TEST_FILE_RE = /\.test\.[a-z]+$/i;
const SELF_GATE_REL_PATHS = new Set([
  "scripts/lib/browserSecurityGate.ts",
  "scripts/lib/browserSecurityGate.test.ts",
]);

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

async function directoryExists(dir: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function listSourceFiles(repoRoot: string): Promise<ReadonlyArray<string>> {
  const results: string[] = [];
  for (const rootRel of SOURCE_SCAN_ROOTS) {
    const startDir = NodePath.join(repoRoot, rootRel);
    if (!(await directoryExists(startDir))) continue;
    const stack: string[] = [startDir];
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
        if (SELF_GATE_REL_PATHS.has(rel)) continue;
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

async function listBundleFiles(dir: string): Promise<ReadonlyArray<string>> {
  const results: string[] = [];
  const stack: string[] = [dir];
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

export function scanContentForBrowserImportPrimitives(
  relPath: string,
  content: string,
): ReadonlyArray<string> {
  if (!FAST_PREFILTER_RE.test(content)) return [];
  const hits: string[] = [];
  for (const rule of FORBIDDEN_PATTERN_RULES) {
    if (rule.pattern.test(content)) {
      hits.push(`${relPath} matches forbidden browser-cookie/secret rule [${rule.id}]`);
    }
  }
  return hits;
}

export async function runBrowserSecurityGate(options: {
  readonly repoRoot: string;
  readonly scanBuiltBundles?: boolean;
}): Promise<{
  readonly scannedFileCount: number;
  readonly violations: ReadonlyArray<string>;
}> {
  const { repoRoot, scanBuiltBundles = true } = options;
  const violations: string[] = [];

  for (const rel of REMOVED_BROWSER_IMPORT_PATHS) {
    if (await pathExists(NodePath.join(repoRoot, rel))) {
      violations.push(`Removed browser-import path still present: ${rel}`);
    }
  }

  const desktopPkgPath = NodePath.join(repoRoot, "apps/desktop/package.json");
  if (await pathExists(desktopPkgPath)) {
    const rawManifest = JSON.parse(await NodeFSP.readFile(desktopPkgPath, "utf8")) as {
      readonly dependencies?: Readonly<Record<string, unknown>>;
      readonly optionalDependencies?: Readonly<Record<string, unknown>>;
    };
    if (
      rawManifest.dependencies?.["@napi-rs/keyring"] !== undefined ||
      rawManifest.optionalDependencies?.["@napi-rs/keyring"] !== undefined
    ) {
      violations.push(
        "apps/desktop/package.json must not declare @napi-rs/keyring (removed with ChromiumKeys)",
      );
    }
  }

  const filesToScan: string[] = [...(await listSourceFiles(repoRoot))];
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
        const hits = scanContentForBrowserImportPrimitives(rel, content);
        if (hits.length > 0) violations.push(...hits);
      }
    }),
  );

  violations.sort();
  return { scannedFileCount: filesToScan.length, violations };
}
