#!/usr/bin/env node
/** Z-17: WCAG 2.2 AA check for declared token pairings only (not GATE-A11Y-01). */
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

import {
  DECLARED_PAIRINGS,
  WCAG_AA,
  ZAIN_COLORS,
  type ContrastLevel,
  type DeclaredPairing,
} from "./zain-design-tokens.ts";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");

function parseHex(hex: string): [number, number, number] {
  const raw = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) {
    throw new Error(`Expected #RRGGBB, got ${hex}`);
  }
  return [
    Number.parseInt(raw.slice(0, 2), 16) / 255,
    Number.parseInt(raw.slice(2, 4), 16) / 255,
    Number.parseInt(raw.slice(4, 6), 16) / 255,
  ];
}

function channelToLinear(channel: number): number {
  return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance per WCAG 2.x relative-luminance definition. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map(channelToLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(foreground: string, background: string): number {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function minimumFor(level: ContrastLevel): number {
  return WCAG_AA[level];
}

export type PairingResult = Readonly<{
  id: string;
  theme: string;
  foreground: string;
  background: string;
  fgHex: string;
  bgHex: string;
  ratio: number;
  minimum: number;
  level: ContrastLevel;
  pass: boolean;
  note?: string;
}>;

export function evaluatePairing(pairing: DeclaredPairing): PairingResult {
  const colors = ZAIN_COLORS[pairing.theme];
  const fgHex = colors[pairing.foreground];
  const bgHex = colors[pairing.background];
  const ratio = contrastRatio(fgHex, bgHex);
  const minimum = minimumFor(pairing.level);
  return {
    id: pairing.id,
    theme: pairing.theme,
    foreground: pairing.foreground,
    background: pairing.background,
    fgHex,
    bgHex,
    ratio,
    minimum,
    level: pairing.level,
    pass: ratio >= minimum,
    note: pairing.note,
  };
}

export function runContrastCheck(): {
  readonly results: ReadonlyArray<PairingResult>;
  readonly passed: number;
  readonly failed: number;
} {
  const results = DECLARED_PAIRINGS.map(evaluatePairing);
  const failed = results.filter((r) => !r.pass).length;
  return { results, passed: results.length - failed, failed };
}

function formatRatio(value: number): string {
  return value.toFixed(2);
}

function main(): number {
  const asJson = NodeProcess.argv.includes("--json");
  const { results, passed, failed } = runContrastCheck();

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          gate: "GATE-A11Y-01",
          claim: "token_pairings_only",
          gateClaimed: false,
          root: ROOT,
          passed,
          failed,
          results,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("Z-17 contrast check — declared pairings only");
    console.log(`Source: scripts/a11y/zain-design-tokens.ts (${results.length} pairings)`);
    console.log("");
    for (const result of results) {
      const mark = result.pass ? "PASS" : "FAIL";
      const note = result.note ? ` — ${result.note}` : "";
      console.log(
        `${mark}  ${result.id.padEnd(36)}  ${formatRatio(result.ratio)}:1  (need ≥ ${result.minimum}:1)  ${result.fgHex} on ${result.bgHex}${note}`,
      );
    }
    console.log("");
    console.log(`${passed} passed, ${failed} failed`);
    if (failed === 0) {
      console.log(
        "Declared token pairings meet WCAG 2.2 AA floors. GATE-A11Y-01 / GATE-ID-01 are NOT claimed.",
      );
    }
  }

  return failed === 0 ? 0 : 1;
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
