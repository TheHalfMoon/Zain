// @effect-diagnostics nodeBuiltinImport:off - Build gate inspects built dist directories and package manifests on disk.

import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

import { findEsmImportsOfExternalPackages } from "./cli-executable-imports.ts";
import {
  findInlinedExternalPackages,
  selectCliRuntimeExternalDependencies,
} from "./cli-external-packages.ts";
import { selectDesktopRuntimeExternalDependencies } from "./desktop-external-packages.ts";
import {
  generateThirdPartyLicenseManifest,
  type ThirdPartyLicenseEntry,
  type ThirdPartyLicenseManifest,
} from "./third-party-licenses.ts";

export const FORBIDDEN_PACKAGED_PACKAGE_PREFIXES = [
  "@anthropic-ai/claude-agent-sdk",
  "@cursor/sdk",
  "@clerk/electron-passkeys",
  "electron-webauthn",
  "@electron-webauthn/",
  "heic-to",
] as const;

const FORBIDDEN_BUNDLED_MODULE_PATH_RE =
  /node_modules[/\\](?:\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\])?(@anthropic-ai[/\\+]claude-agent-sdk|@cursor[/\\+]sdk|@clerk[/\\+]electron-passkeys|electron-webauthn|@electron-webauthn[/\\+][^/\\]+|heic-to)(?:[/\\]|["'`]|$)/;

const FORBIDDEN_REQUIRE_OR_IMPORT_RE =
  /\b(?:require|import)\s*\(\s*["'`](@anthropic-ai\/claude-agent-sdk(?:\/[^"'`]*)?|@cursor\/sdk(?:\/[^"'`]*)?|@clerk\/electron-passkeys|electron-webauthn|@electron-webauthn\/[^"'`]+|heic-to(?:\/[^"'`]*)?)["'`]\s*\)|from\s+["'`](@anthropic-ai\/claude-agent-sdk(?:\/[^"'`]*)?|@cursor\/sdk(?:\/[^"'`]*)?|@clerk\/electron-passkeys|electron-webauthn|@electron-webauthn\/[^"'`]+|heic-to(?:\/[^"'`]*)?)["'`]/;

const FORBIDDEN_FAST_SUBSTRING_RE =
  /claude-agent-sdk|@cursor[/\\+]sdk|electron-passkeys|electron-webauthn|heic-to/;

const PackageManifestDependencies = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const decodePackageManifestDependencies = Schema.decodeUnknownSync(
  Schema.fromJsonString(PackageManifestDependencies),
);

const SourceMapSources = Schema.Struct({
  sources: Schema.optional(Schema.Array(Schema.String)),
});
const decodeSourceMapSources = Schema.decodeUnknownSync(Schema.fromJsonString(SourceMapSources));

const APPROVED_PERMISSIVE_SPDX = new Set([
  "0bsd",
  "apache-2.0",
  "apache2",
  "blueoak-1.0.0",
  "bsd-2-clause",
  "bsd-3-clause",
  "cc-by-4.0",
  "cc0-1.0",
  "isc",
  "mit",
  "mit/x11",
  "ofl-1.1",
  "python-2.0",
  "unlicense",
  "wtfpl",
  "zlib",
]);

const APPROVED_SPDX_EXCEPTIONS = new Set(["llvm-exception"]);

function isForbiddenPackageId(id: string): boolean {
  return FORBIDDEN_PACKAGED_PACKAGE_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? id.startsWith(prefix) : id === prefix || id.startsWith(`${prefix}/`),
  );
}

/**
 * Evaluates an SPDX license expression (supporting parentheses, `AND`, and `OR`)
 * against Zain's approved permissive allowlist. Unknown, empty, copyleft-only,
 * and `SEE LICENSE` / `UNLICENSED` strings return false.
 */
export function isApprovedLicenseExpression(raw: string): boolean {
  const tokens = raw.match(/\(|\)|[A-Za-z0-9./+-]+/g);
  if (!tokens || tokens.length === 0) return false;

  let index = 0;
  const peek = (): string | undefined => tokens[index];
  const consume = (): string | undefined => tokens[index++];

  const parseOr = (): boolean => {
    let result = parseAnd();
    while (peek()?.toUpperCase() === "OR") {
      consume();
      const right = parseAnd();
      result = result || right;
    }
    return result;
  };

  const parseAnd = (): boolean => {
    let result = parseAtom();
    while (peek()?.toUpperCase() === "AND") {
      consume();
      const right = parseAtom();
      result = result && right;
    }
    return result;
  };

  const parseAtom = (): boolean => {
    const token = consume();
    if (!token) return false;
    if (token === "(") {
      const inner = parseOr();
      if (consume() !== ")") return false;
      return inner;
    }
    if (token === ")" || token.toUpperCase() === "AND" || token.toUpperCase() === "OR") {
      return false;
    }
    // Consume SPDX `WITH <exception>` if present; both base license and exception must be approved.
    if (peek()?.toUpperCase() === "WITH") {
      consume();
      const exception = consume();
      if (!exception || !APPROVED_SPDX_EXCEPTIONS.has(exception.toLowerCase())) return false;
    }
    return APPROVED_PERMISSIVE_SPDX.has(token.toLowerCase());
  };

  const approved = parseOr();
  return approved && index === tokens.length;
}

export function scanCompiledBundleSourceForForbiddenPackages(
  relativeFile: string,
  source: string,
): ReadonlyArray<string> {
  if (!FORBIDDEN_FAST_SUBSTRING_RE.test(source)) {
    return [];
  }
  const hits: string[] = [];

  if (relativeFile.endsWith(".map")) {
    const map = decodeSourceMapSources(source);
    for (const src of map.sources ?? []) {
      if (FORBIDDEN_BUNDLED_MODULE_PATH_RE.test(src)) {
        hits.push(`${relativeFile}: sourcemap source ${src}`);
      }
    }
    return hits;
  }

  for (const specifier of findEsmImportsOfExternalPackages(source)) {
    if (isForbiddenPackageId(specifier)) {
      hits.push(`${relativeFile}: ESM import/export of ${specifier}`);
    }
  }

  const inlined = findInlinedExternalPackages(source);
  for (const pkg of inlined.inlinedPackages) {
    if (isForbiddenPackageId(pkg)) {
      hits.push(`${relativeFile}: inlined module from ${pkg}`);
    }
  }

  const modMatch = source.match(FORBIDDEN_BUNDLED_MODULE_PATH_RE);
  if (modMatch) {
    hits.push(`${relativeFile}: bundled node_modules path (${modMatch[0]})`);
  }

  const reqMatch = source.match(FORBIDDEN_REQUIRE_OR_IMPORT_RE);
  if (reqMatch) {
    hits.push(`${relativeFile}: runtime specifier reference (${reqMatch[0]})`);
  }

  return hits;
}

async function listBundleFiles(rootDir: string): Promise<ReadonlyArray<string>> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (/\.(?:mjs|js|cjs|map)$/i.test(entry.name)) {
        files.push(fullPath);
      }
    }
  };
  await walk(rootDir);
  return files.sort();
}

export async function runBundleAndStageContentGate(repoRoot: string): Promise<{
  readonly scannedFileCount: number;
  readonly violations: ReadonlyArray<string>;
}> {
  const violations: string[] = [];
  const scanDirs = [
    NodePath.join(repoRoot, "apps/server/dist"),
    NodePath.join(repoRoot, "apps/web/dist"),
  ];

  let scannedFileCount = 0;
  for (const dir of scanDirs) {
    const files = await listBundleFiles(dir);
    if (files.length === 0) {
      violations.push(`Missing built bundle output in ${NodePath.relative(repoRoot, dir)}`);
      continue;
    }
    scannedFileCount += files.length;
    let nextIndex = 0;
    const workerCount = Math.min(64, files.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < files.length) {
          const file = files[nextIndex++];
          if (!file) continue;
          const content = await NodeFSP.readFile(file, "utf8");
          const rel = NodePath.relative(repoRoot, file).replaceAll("\\", "/");
          const fileHits = scanCompiledBundleSourceForForbiddenPackages(rel, content);
          if (fileHits.length > 0) {
            violations.push(...fileHits);
          }
        }
      }),
    );
  }
  violations.sort();

  const serverPkg = decodePackageManifestDependencies(
    await NodeFSP.readFile(NodePath.join(repoRoot, "apps/server/package.json"), "utf8"),
  );
  const serverStaged = selectCliRuntimeExternalDependencies(serverPkg.dependencies ?? {});
  for (const dep of Object.keys(serverStaged)) {
    if (isForbiddenPackageId(dep)) {
      violations.push(`apps/server/package.json staged runtime dependency: ${dep}`);
    }
  }

  const desktopPkg = decodePackageManifestDependencies(
    await NodeFSP.readFile(NodePath.join(repoRoot, "apps/desktop/package.json"), "utf8"),
  );
  const desktopStaged = selectDesktopRuntimeExternalDependencies(desktopPkg.dependencies ?? {});
  for (const dep of Object.keys(desktopStaged)) {
    if (isForbiddenPackageId(dep)) {
      violations.push(`apps/desktop/package.json staged runtime dependency: ${dep}`);
    }
  }

  return { scannedFileCount, violations };
}

export function findDisallowedLicenseEntries(
  entries: ReadonlyArray<ThirdPartyLicenseEntry>,
): ReadonlyArray<string> {
  const violations: string[] = [];
  for (const entry of entries) {
    if (!entry.license || !isApprovedLicenseExpression(entry.license)) {
      violations.push(
        `${entry.name}@${entry.version ?? "?"}: disallowed license "${entry.license}"`,
      );
    }
    if (!entry.noticeText || entry.noticeText.trim().length === 0) {
      violations.push(`${entry.name}@${entry.version ?? "?"}: missing notice text`);
    }
  }
  return violations;
}

export async function runThirdPartyLicensePolicyGate(repoRoot: string): Promise<{
  readonly manifest: ThirdPartyLicenseManifest;
  readonly violations: ReadonlyArray<string>;
}> {
  const manifest = await generateThirdPartyLicenseManifest({
    configFile: NodePath.join(repoRoot, "third-party-licenses.config.json"),
    packageManifests: [
      { bundle: "web", path: NodePath.join(repoRoot, "apps/web/package.json") },
      { bundle: "server", path: NodePath.join(repoRoot, "apps/server/package.json") },
      { bundle: "desktop", path: NodePath.join(repoRoot, "apps/desktop/package.json") },
    ],
  });
  return {
    manifest,
    violations: findDisallowedLicenseEntries(manifest.entries),
  };
}
