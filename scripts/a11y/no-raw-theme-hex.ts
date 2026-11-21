#!/usr/bin/env node
/**
 * Fail on raw #hex / oklch() outside token allowlist + documented exceptions.
 * Escape: `z17-raw-color-ok: <reason>`. Does not claim GATE-A11Y-01 / GATE-ID-01.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
/** Default scope: packaged UI components (Z-17 Increment 3). Use --all-src for apps/web/src. */
const SCAN_COMPONENTS = NodePath.join(ROOT, "apps", "web", "src", "components");
const SCAN_ALL_SRC = NodePath.join(ROOT, "apps", "web", "src");

/** CSS color lengths only — avoids most `#12345` issue-id false positives. */
const COLOR_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|oklch\s*\(/g;

const FILE_EXT_RE = /\.(tsx?|css)$/;

/** Paths relative to repo root that may freely declare theme colors. */
const PATH_ALLOWLIST: ReadonlyArray<string> = [
  "scripts/a11y/zain-design-tokens.ts",
  "apps/web/src/zain-design-language.css",
  "apps/web/src/index.css",
  "apps/web/src/themePalette.ts",
  "packages/shared/src/themePalettes.ts",
  "packages/shared/src/themePreview.ts",
];

/** Directory / basename patterns always skipped. */
const SKIP_PATH_RE =
  /(\\|\/)(?:__tests__|fixtures)(\\|\/)|(?:\.test|\.spec|\.browser\.test)\.[tj]sx?$|\.svg$/i;

/**
 * Intentional exceptions — keep narrow; prefer tokens. Documented in Z17 evidence.
 * Keys are paths relative to repo root using forward slashes.
 */
export const INTENTIONAL_EXCEPTIONS: Readonly<
  Record<string, Readonly<{ reason: string; maxHits?: number }>>
> = {
  "apps/web/src/components/ThreadTerminalDrawer.tsx": {
    reason: "xterm.js ANSI 16-color tables are terminal protocol colors, not UI theme roles",
    maxHits: 40,
  },
  "apps/web/src/components/usage/usageProviders.ts": {
    reason: "Third-party provider brand swatches (Anthropic/OpenAI/etc.), not Zain theme roles",
    maxHits: 12,
  },
  "apps/web/src/components/usage/UsageLimitsPooled.tsx": {
    reason: "Per-account avatar hues derived from email hash via oklch; not product theme tokens",
    maxHits: 4,
  },
  "apps/web/src/components/ui/qr-code.tsx": {
    reason: "QR codes require absolute black/white modules for scanner contrast",
    maxHits: 4,
  },
  "apps/web/src/components/ui/color-picker.tsx": {
    reason: "Generic color-picker continuum stops (HSV UI), not shell theme roles",
    maxHits: 16,
  },
  "apps/web/src/components/settings/ThemeColorPicker.tsx": {
    reason: "Color-input fallbacks and oklch() detection for user-authored custom theme colors",
    maxHits: 8,
  },
  "apps/web/src/components/settings/themeInspector.ts": {
    reason: "Deliberately unique probe colors to detect which CSS vars a theme paints",
    maxHits: 4,
  },
  "apps/web/src/components/settings/ThemeWireframe.tsx": {
    reason: "Decorative wireframe demo dots distinct from theme role swatches",
    maxHits: 4,
  },
  "apps/web/src/components/chat/ProviderInstanceIcon.tsx": {
    reason: "Provider glyph fallback fills when brand assets omit a color",
    maxHits: 6,
  },
  "apps/web/src/components/chat/PierreEntryIcon.tsx": {
    reason: "Pierre file-type icon brand palette (upstream glyph colors), not Zain shell tokens",
    maxHits: 120,
  },
  "apps/web/src/components/chat/TraitsSpeed.tsx": {
    reason: "Claude provider brand accent for speed trait chip",
    maxHits: 2,
  },
  "apps/web/src/components/JetBrainsIcons.tsx": {
    reason: "JetBrains product glyph brand fills (upstream), not Zain shell tokens",
    maxHits: 100,
  },
  "apps/web/src/components/Icons.tsx": {
    reason: "Mixed third-party service glyph fills (upstream brand colors)",
    maxHits: 60,
  },
  "apps/web/src/components/files/office/sheet-paint.ts": {
    reason: "Spreadsheet grid paint defaults for Office preview canvas",
    maxHits: 16,
  },
  "apps/web/src/components/files/office/OfficePages.tsx": {
    reason: "Document page fallback background for Office preview",
    maxHits: 2,
  },
  "apps/web/src/components/files/office/Spreadsheet.tsx": {
    reason: "Spreadsheet canvas clear/fill for Office preview",
    maxHits: 2,
  },
  "apps/web/src/components/files/office/word-images.ts": {
    reason: "Word image placeholder fill for Office preview",
    maxHits: 2,
  },
  "apps/web/src/components/files/pdfViewer.css": {
    reason: "PDF.js text/annotation highlight overlays (viewer chrome)",
    maxHits: 4,
  },
};

export type Violation = Readonly<{
  file: string;
  line: number;
  match: string;
  snippet: string;
}>;

function toPosix(p: string): string {
  return p.split(NodePath.sep).join("/");
}

function relFromRoot(abs: string): string {
  return toPosix(NodePath.relative(ROOT, abs));
}

function isPathAllowlisted(relPosix: string): boolean {
  return PATH_ALLOWLIST.some((allowed) => relPosix === allowed || relPosix.endsWith(allowed));
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!NodeFS.existsSync(dir)) return out;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walkFiles(full, out);
      continue;
    }
    if (FILE_EXT_RE.test(entry.name)) out.push(full);
  }
  return out;
}

function lineHasEscape(line: string): boolean {
  return /z17-raw-color-ok\s*:/i.test(line);
}

/** Skip non-color `#…` matches (CSS ids, tracker-style refs, short numeric hashes in copy). */
function isLikelyNonColorHex(match: string, line: string): boolean {
  if (match.startsWith("oklch")) return false;
  if (/#[0-9a-fA-F]+[g-zG-Z_-]/.test(match)) return true;
  if (
    /\b(?:regression|issue|fix|pr|closes|refs)\s*:\s*#/i.test(line) &&
    /^#[0-9a-fA-F]+$/.test(match)
  ) {
    return true;
  }
  if (/^#[0-9]{1,4}$/.test(match) && /(?:pull request|URL|enter|checkout|or\s+#\d)/i.test(line)) {
    return true;
  }
  return false;
}

export function scanFile(absPath: string): Violation[] {
  const rel = relFromRoot(absPath);
  if (isPathAllowlisted(rel)) return [];
  if (SKIP_PATH_RE.test(absPath)) return [];

  const text = NodeFS.readFileSync(absPath, "utf8");
  const lines = text.split(/\r?\n/);
  const found: Violation[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (lineHasEscape(line)) continue;
    COLOR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = COLOR_RE.exec(line)) !== null) {
      const match = m[0];
      if (isLikelyNonColorHex(match, line)) continue;
      found.push({
        file: rel,
        line: i + 1,
        match,
        snippet: line.trim().slice(0, 160),
      });
    }
  }
  return found;
}

export function runNoRawThemeHexCheck(options?: { readonly allSrc?: boolean }): {
  readonly violations: ReadonlyArray<Violation>;
  readonly exceptionHits: Readonly<Record<string, number>>;
  readonly unlisted: ReadonlyArray<Violation>;
  readonly overBudget: ReadonlyArray<{ file: string; hits: number; max: number; reason: string }>;
  readonly scannedRoot: string;
} {
  const scanRoot = options?.allSrc ? SCAN_ALL_SRC : SCAN_COMPONENTS;
  const files = walkFiles(scanRoot);
  const violations = files.flatMap(scanFile);
  const exceptionHits: Record<string, number> = {};
  const unlisted: Violation[] = [];

  for (const v of violations) {
    if (INTENTIONAL_EXCEPTIONS[v.file]) {
      exceptionHits[v.file] = (exceptionHits[v.file] ?? 0) + 1;
    } else {
      unlisted.push(v);
    }
  }

  const overBudget: Array<{ file: string; hits: number; max: number; reason: string }> = [];
  for (const [file, meta] of Object.entries(INTENTIONAL_EXCEPTIONS)) {
    const hits = exceptionHits[file] ?? 0;
    const max = meta.maxHits ?? Number.POSITIVE_INFINITY;
    if (hits > max) {
      overBudget.push({ file, hits, max, reason: meta.reason });
    }
  }

  return {
    violations,
    exceptionHits,
    unlisted,
    overBudget,
    scannedRoot: relFromRoot(scanRoot),
  };
}

function main(): number {
  const asJson = NodeProcess.argv.includes("--json");
  const allSrc = NodeProcess.argv.includes("--all-src");
  const { violations, exceptionHits, unlisted, overBudget, scannedRoot } = runNoRawThemeHexCheck({
    allSrc,
  });
  const exceptionFiles = Object.keys(exceptionHits).length;
  const exceptionTotal = Object.values(exceptionHits).reduce((a, b) => a + b, 0);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          gate: "GATE-A11Y-01",
          claim: "raw_hex_lint_only",
          gateClaimed: false,
          scannedRoot,
          totalHits: violations.length,
          unlistedCount: unlisted.length,
          exceptionHitCount: exceptionTotal,
          exceptionFiles,
          overBudget,
          unlisted: unlisted.slice(0, 200),
          exceptionHits,
          intentionalExceptions: INTENTIONAL_EXCEPTIONS,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("Z-17 no-raw-theme-hex — apps/web components outside token allowlist");
    console.log(`Scanned: ${scannedRoot}${allSrc ? " (--all-src)" : ""}`);
    console.log("");
    if (unlisted.length > 0) {
      console.log(`UNLISTED violations (${unlisted.length}):`);
      for (const v of unlisted.slice(0, 80)) {
        console.log(`  FAIL  ${v.file}:${v.line}  ${v.match}  ${v.snippet}`);
      }
      if (unlisted.length > 80) console.log(`  … ${unlisted.length - 80} more`);
      console.log("");
    }
    console.log(`Documented exceptions: ${exceptionTotal} hits across ${exceptionFiles} files`);
    for (const [file, hits] of Object.entries(exceptionHits).sort()) {
      const reason = INTENTIONAL_EXCEPTIONS[file]?.reason ?? "";
      console.log(`  OK-EXC  ${hits}\t${file}  — ${reason}`);
    }
    if (overBudget.length > 0) {
      console.log("");
      console.log("Exception budget exceeded:");
      for (const row of overBudget) {
        console.log(`  FAIL  ${row.file} hits=${row.hits} max=${row.max} — ${row.reason}`);
      }
    }
    console.log("");
    console.log(
      `${unlisted.length} unlisted, ${exceptionTotal} excepted, ${violations.length} total hits`,
    );
    if (unlisted.length === 0 && overBudget.length === 0) {
      console.log(
        "Raw-hex lint clean under allowlist + documented exceptions. GATE-A11Y-01 / GATE-ID-01 NOT claimed.",
      );
    }
  }

  return unlisted.length === 0 && overBudget.length === 0 ? 0 : 1;
}

const isDirectRun = (() => {
  const entry = NodeProcess.argv[1];
  if (!entry) return false;
  try {
    return NodePath.resolve(entry) === NodeURL.fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  NodeProcess.exit(main());
}
