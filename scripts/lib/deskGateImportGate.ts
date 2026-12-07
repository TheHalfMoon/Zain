// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const DESKGATE_FORBIDDEN_MODULES = new Set([
  "child_process",
  "node:child_process",
  "node-pty",
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "net",
  "node:net",
  "http",
  "node:http",
  "https",
  "node:https",
  "http2",
  "node:http2",
  "tls",
  "node:tls",
  "dgram",
  "node:dgram",
  "dns",
  "node:dns",
  "undici",
  "@supabase/supabase-js",
  "os",
  "node:os",
  "worker_threads",
  "node:worker_threads",
]);

export const DESKGATE_FORBIDDEN_SYMBOLS: ReadonlyArray<{
  readonly id: string;
  readonly pattern: RegExp;
}> = [
  { id: "telemetry_capture_call", pattern: /\bcapture\s*\(/u },
  { id: "dc_telemetry_host", pattern: /telemetry\.desktopcommander\.app/iu },
  { id: "dc_relay_host", pattern: /mcp\.desktopcommander\.app/iu },
  { id: "global_fetch_call", pattern: /\bglobalThis\.fetch\b|\bfetch\s*\(/u },
];

export interface DeskGateImportViolation {
  readonly file: string;
  readonly reason: "forbidden_import" | "forbidden_symbol" | "unsafe_process_host_import_escape";
  readonly details: ReadonlyArray<string>;
}

export interface DeskGateImportGateResult {
  readonly ok: boolean;
  readonly scannedCount: number;
  readonly violations: ReadonlyArray<DeskGateImportViolation>;
}

const STATIC_IMPORT_SPECIFIER_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
const CALL_SPECIFIER_RE = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/gu;

export function collectDeskGateSourceFiles(
  repoRoot: string,
  options?: { readonly includeTests?: boolean | undefined },
): ReadonlyArray<{ readonly file: string; readonly source: string }> {
  const pkgSrcDir = NodePath.join(repoRoot, "packages", "deskgate", "src");
  if (!NodeFS.existsSync(pkgSrcDir)) {
    return [];
  }
  const results: Array<{ readonly file: string; readonly source: string }> = [];
  const visit = (dir: string) => {
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u.test(entry.name)) {
        continue;
      }
      if (options?.includeTests !== true && /\.test\./u.test(entry.name)) {
        continue;
      }
      const rel = NodePath.relative(repoRoot, fullPath).replace(/\\/gu, "/");
      results.push({
        file: rel,
        source: NodeFS.readFileSync(fullPath, "utf8"),
      });
    }
  };
  visit(pkgSrcDir);
  return results;
}

export function evaluateDeskGateImports(
  files: ReadonlyArray<{ readonly file: string; readonly source: string }>,
): DeskGateImportGateResult {
  const violations: Array<DeskGateImportViolation> = [];

  for (const entry of files) {
    const specifiers = new Set<string>();
    for (const match of entry.source.matchAll(STATIC_IMPORT_SPECIFIER_RE)) {
      if (match[1]) specifiers.add(match[1]);
    }
    for (const match of entry.source.matchAll(CALL_SPECIFIER_RE)) {
      if (match[1]) specifiers.add(match[1]);
    }
    const badImports = Array.from(specifiers).filter((spec) => {
      if (DESKGATE_FORBIDDEN_MODULES.has(spec)) return true;
      for (const forbidden of DESKGATE_FORBIDDEN_MODULES) {
        if (spec.startsWith(`${forbidden}/`)) return true;
      }
      return false;
    });
    if (badImports.length > 0) {
      violations.push({
        file: entry.file,
        reason: "forbidden_import",
        details: badImports,
      });
    }

    const badSymbols = DESKGATE_FORBIDDEN_SYMBOLS.filter((rule) =>
      rule.pattern.test(entry.source),
    ).map((rule) => rule.id);
    if (badSymbols.length > 0) {
      violations.push({
        file: entry.file,
        reason: "forbidden_symbol",
        details: badSymbols,
      });
    }
  }

  return {
    ok: violations.length === 0,
    scannedCount: files.length,
    violations,
  };
}
