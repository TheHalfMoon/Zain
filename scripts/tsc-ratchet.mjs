#!/usr/bin/env node
/* oxlint-disable zain/no-global-process-runtime -- Standalone Node CLI tooling has no Effect runtime. */
/**
 * Per-file TypeScript error ratchet for apps/server.
 * Ensures zero regressions (no new failing files, no error-count increases)
 * relative to docs/zain-master-plan/work/tsc-baseline-apps-server.json.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const APPS_SERVER_ROOT = NodePath.join(REPO_ROOT, "apps", "server").replace(/\\/g, "/");
const DEFAULT_BASELINE_PATH = NodePath.join(
  REPO_ROOT,
  "docs",
  "zain-master-plan",
  "work",
  "tsc-baseline-apps-server.json",
);

const DIAG_RE = /^(.+?)\(\d+,\d+\): error TS\d+/;

function parseArgs(argv) {
  let fromFile = null;
  let baselinePath = DEFAULT_BASELINE_PATH;
  let write = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--write") {
      write = true;
    } else if (arg === "--from-file") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("--from-file requires a path argument");
      }
      fromFile = NodePath.resolve(next);
    } else if (arg === "--baseline") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw new Error("--baseline requires a path argument");
      }
      baselinePath = NodePath.resolve(next);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/tsc-ratchet.mjs [--from-file <path>] [--baseline <path>] [--write]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { fromFile, baselinePath, write };
}

function normalizeServerRelativePath(rawPath) {
  let normalized = rawPath.trim().replace(/\\/g, "/");
  if (normalized.toLowerCase().startsWith(APPS_SERVER_ROOT.toLowerCase() + "/")) {
    normalized = normalized.slice(APPS_SERVER_ROOT.length + 1);
  }
  normalized = normalized.replace(/^\.\//, "");
  if (normalized.startsWith("apps/server/")) {
    normalized = normalized.slice("apps/server/".length);
  }
  return normalized;
}

function parseTscCounts(outputText) {
  const counts = new Map();
  for (const line of outputText.split(/\r?\n/)) {
    const match = DIAG_RE.exec(line);
    if (!match) continue;
    const rel = normalizeServerRelativePath(match[1]);
    counts.set(rel, (counts.get(rel) ?? 0) + 1);
  }
  const sorted = {};
  for (const key of Array.from(counts.keys()).sort()) {
    sorted[key] = counts.get(key);
  }
  return sorted;
}

function sumCounts(record) {
  return Object.values(record).reduce((acc, n) => acc + n, 0);
}

function runTsc() {
  const cmd = process.platform === "win32" ? "cmd.exe" : "pnpm";
  const args =
    process.platform === "win32"
      ? ["/d", "/s", "/c", "pnpm", "exec", "tsc", "--noEmit", "-p", "apps/server"]
      : ["exec", "tsc", "--noEmit", "-p", "apps/server"];
  const res = NodeChildProcess.spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  return { status: res.status ?? 1, output: combined };
}

function main() {
  const { fromFile, baselinePath, write } = parseArgs(process.argv.slice(2));
  let outputText;
  let tscStatus = null;
  if (fromFile) {
    outputText = NodeFS.readFileSync(NodePath.resolve(fromFile), "utf8");
  } else {
    const ran = runTsc();
    outputText = ran.output;
    tscStatus = ran.status;
  }

  const current = parseTscCounts(outputText);
  const currentTotal = sumCounts(current);
  if (
    currentTotal === 0 &&
    (/\berror TS\d+/.test(outputText) || (tscStatus !== null && tscStatus !== 0))
  ) {
    console.error("tsc output failed or contained unparseable TypeScript errors:");
    console.error(outputText.slice(0, 2000));
    process.exit(2);
  }

  if (write) {
    NodeFS.mkdirSync(NodePath.dirname(baselinePath), { recursive: true });
    NodeFS.writeFileSync(baselinePath, JSON.stringify(current, null, 2) + "\n", "utf8");
    console.log(
      `Wrote tsc ratchet baseline (${Object.keys(current).length} files, ${currentTotal} errors) to ${NodePath.relative(REPO_ROOT, baselinePath)}`,
    );
    return;
  }

  if (!NodeFS.existsSync(baselinePath)) {
    console.error(`Missing baseline file: ${baselinePath}. Run with --write to generate.`);
    process.exit(2);
  }
  const baseline = JSON.parse(NodeFS.readFileSync(baselinePath, "utf8"));
  const baselineTotal = sumCounts(baseline);

  const regressions = [];
  const improvements = [];

  for (const file of Object.keys(current).sort()) {
    const nowCount = current[file];
    const baseCount = Object.hasOwn(baseline, file) ? baseline[file] : undefined;
    if (baseCount === undefined) {
      regressions.push(`NEW_FILE ${file}: 0 -> ${nowCount}`);
    } else if (nowCount > baseCount) {
      regressions.push(`INCREASED ${file}: ${baseCount} -> ${nowCount}`);
    }
  }

  for (const file of Object.keys(baseline).sort()) {
    const baseCount = baseline[file];
    const nowCount = Object.hasOwn(current, file) ? current[file] : 0;
    if (nowCount < baseCount) {
      improvements.push(`DECREASED ${file}: ${baseCount} -> ${nowCount}`);
    }
  }

  for (const line of improvements) {
    console.log(line);
  }
  if (regressions.length > 0) {
    for (const line of regressions) {
      console.error(`FAIL: ${line}`);
    }
    console.error(
      `tsc ratchet FAILED: ${regressions.length} regression(s) (current=${currentTotal}, baseline=${baselineTotal}).`,
    );
    process.exit(1);
  }

  console.log(
    `tsc ratchet PASSED: current=${currentTotal} errors across ${Object.keys(current).length} files (baseline=${baselineTotal} across ${Object.keys(baseline).length} files, improvements=${improvements.length}).`,
  );
}

main();
