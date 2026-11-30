// @effect-diagnostics nodeBuiltinImport:off - Standalone Node 26 CLI gate without Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * PH-07: Static import guard confining `node:child_process`, `child_process`, and `node-pty`
 * to explicit allowlisted ProcessHost / pre-C-25 boundary files across `apps/` and `packages/`.
 * Later ProcessHost (C-25) / adapter / preview waves shrink this list strictly toward zero
 * outside the ProcessHost boundary.
 */
export const PROCESS_HOST_FORBIDDEN_MODULES = [
  "node:child_process",
  "child_process",
  "node-pty",
] as const;

export const PROCESS_HOST_IMPORT_ALLOWLIST: ReadonlySet<string> = new Set([
  "apps/desktop/src/app/DesktopPreReadyPlatform.ts",
  "apps/desktop/src/permissions/MacSettingsWindow.ts",
  "apps/desktop/src/snapShot/ActiveWindow.ts",
  "apps/desktop/src/snapShot/CaptureShortcutConfig.ts",
  "apps/desktop/src/snapShot/GlobalShiftShortcutProcess.ts",
  "apps/desktop/src/snapShot/HyprlandSnapShot.ts",
  "apps/desktop/src/snapShot/KdeSnapShot.ts",
  "apps/desktop/src/snapShot/MacModifierPairShortcutProcess.ts",
  "apps/desktop/src/snapShot/MacSnapShot.ts",
  "apps/desktop/src/snapShot/NativeCaptureFeedback.ts",
  "apps/desktop/src/snapShot/RegionSnapShot.ts",
  "apps/desktop/src/snapShot/SnapShotAccessibilityProcess.ts",
  "apps/desktop/src/wsl/DesktopWslEnvironment.ts",
  "apps/server/src/cli/triage.ts",
  "apps/server/src/cli/uninstall.ts",
  "apps/server/src/coreBridge/CoreBridge.ts",
  "apps/server/src/coreBridge/CoreBridgeSession.ts",
  "apps/server/src/coreBridge/EffectSpikeClient.ts",
  "apps/server/src/device/AgentDeviceShim.ts",
  "apps/server/src/device/DeviceService.ts",
  "apps/server/src/device/deviceToolMaintenance.ts",
  "apps/server/src/device/sshDeviceScript.ts",
  "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
  "apps/server/src/process/ProcessHost.ts",
  "apps/server/src/provider/DocumentText.ts",
  "apps/server/src/serviceLauncher.ts",
  "apps/server/src/terminal/NodePtyAdapter.ts",
  "packages/shared/src/shell.ts",
]);

export type ProcessHostImportViolation = {
  readonly file: string;
  readonly reason: "unauthorized_import" | "stale_allowlist_entry";
  readonly specifiers: ReadonlyArray<string>;
};

export type ProcessHostScanOptions = {
  readonly allowlist?: ReadonlySet<string>;
  readonly enforceTightAllowlist?: boolean;
  /** Test mutation hooks for deterministic PH-07 gate verification. */
  readonly __testSkipImportDetection?: boolean;
  readonly __testSkipAllowlistCheck?: boolean;
};

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  "dist-electron",
  ".vite-plus",
  "scripts",
  "__tests__",
  "test",
  "testing",
  "src-tauri",
]);

const IMPORT_STATEMENT_FROM_RE = /\bfrom\s*["'](node:child_process|child_process|node-pty)["']/g;
const SIDE_EFFECT_IMPORT_RE =
  /(?:^|[;\r\n`])\s*import\s*["'](node:child_process|child_process|node-pty)["']/g;
const DYNAMIC_IMPORT_RE =
  /\bimport\s*\(\s*["'](node:child_process|child_process|node-pty)["']\s*\)/g;
const REQUIRE_CALL_RE =
  /\brequire\s*\(\s*["'](node:child_process|child_process|node-pty)["']\s*\)/g;

/** Strip JS/TS `//` and `/* *\/` comments while preserving string/template literals linearly. */
export const stripJsComments = (source: string): string => {
  const out: string[] = [];
  let i = 0;
  let quote: "'" | '"' | "`" | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < source.length) {
    const ch = source[i]!;
    const next = i + 1 < source.length ? source[i + 1]! : "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out.push(ch);
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        out.push(" ");
        i += 2;
      } else {
        if (ch === "\n") {
          out.push("\n");
        }
        i += 1;
      }
      continue;
    }

    if (quote !== null) {
      out.push(ch);
      if (ch === "\\" && next.length > 0) {
        out.push(next);
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    }
    out.push(ch);
    i += 1;
  }

  return out.join("");
};

export const detectForbiddenProcessHostImports = (
  source: string,
  options?: Pick<ProcessHostScanOptions, "__testSkipImportDetection">,
): ReadonlyArray<string> => {
  if (options?.__testSkipImportDetection) {
    return [];
  }
  const stripped = stripJsComments(source);
  const found = new Set<string>();
  for (const regex of [
    IMPORT_STATEMENT_FROM_RE,
    SIDE_EFFECT_IMPORT_RE,
    DYNAMIC_IMPORT_RE,
    REQUIRE_CALL_RE,
  ]) {
    regex.lastIndex = 0;
    let match = regex.exec(stripped);
    while (match !== null) {
      if (match[1]) {
        found.add(match[1]);
      }
      match = regex.exec(stripped);
    }
  }
  return Array.from(found).sort();
};

export const isProcessHostGateCandidate = (repoRelativePath: string): boolean => {
  const normalized = repoRelativePath.replace(/\\/g, "/");
  if (!(normalized.startsWith("apps/") || normalized.startsWith("packages/"))) {
    return false;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => SKIP_DIR_NAMES.has(seg))) {
    return false;
  }
  const base = segments[segments.length - 1] ?? "";
  if (
    base === "package.json" ||
    /\.test\.[cm]?[jt]sx?$/i.test(base) ||
    /\.spec\.[cm]?[jt]sx?$/i.test(base) ||
    base.endsWith(".d.ts") ||
    base.endsWith(".d.mts") ||
    base.endsWith(".d.cts")
  ) {
    return false;
  }
  return SOURCE_EXTENSIONS.has(NodePath.extname(base).toLowerCase());
};

export const evaluateProcessHostImports = (
  files: ReadonlyMap<string, string>,
  options?: ProcessHostScanOptions,
): {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<ProcessHostImportViolation>;
  readonly scannedCount: number;
  readonly allowlistedHitCount: number;
} => {
  const allowlist = options?.allowlist ?? PROCESS_HOST_IMPORT_ALLOWLIST;
  const violations: ProcessHostImportViolation[] = [];
  const seenAllowlistedHits = new Set<string>();
  let scannedCount = 0;

  for (const [rawPath, contents] of files) {
    const rel = rawPath.replace(/\\/g, "/");
    if (!isProcessHostGateCandidate(rel)) {
      continue;
    }
    scannedCount += 1;
    const specifiers = detectForbiddenProcessHostImports(contents, options);
    if (specifiers.length === 0) {
      continue;
    }
    const allowed = !options?.__testSkipAllowlistCheck && allowlist.has(rel);
    if (allowed) {
      seenAllowlistedHits.add(rel);
    } else {
      violations.push({
        file: rel,
        reason: "unauthorized_import",
        specifiers,
      });
    }
  }

  if (options?.enforceTightAllowlist && !options.__testSkipAllowlistCheck) {
    for (const entry of Array.from(allowlist).sort()) {
      if (!seenAllowlistedHits.has(entry)) {
        violations.push({
          file: entry,
          reason: "stale_allowlist_entry",
          specifiers: [],
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    scannedCount,
    allowlistedHitCount: seenAllowlistedHits.size,
  };
};

export const collectRepoProcessHostCandidateFiles = (
  repoRoot: string,
): ReadonlyMap<string, string> => {
  const files = new Map<string, string>();
  const walk = (absDir: string, relDir: string) => {
    const entries = NodeFS.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const nextAbs = NodePath.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        walk(nextAbs, nextRel);
      } else if (entry.isFile() && isProcessHostGateCandidate(nextRel)) {
        files.set(nextRel, NodeFS.readFileSync(nextAbs, "utf8"));
      }
    }
  };
  for (const rootDir of ["apps", "packages"]) {
    const abs = NodePath.join(repoRoot, rootDir);
    if (NodeFS.existsSync(abs)) {
      walk(abs, rootDir);
    }
  }
  return files;
};
