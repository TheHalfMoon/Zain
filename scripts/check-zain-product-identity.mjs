#!/usr/bin/env node
/**
 * Permanent product-identity gate (founder directive expanding DEC-17).
 * Fails when unauthorized donor product branding appears outside the allowlist.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FORBIDDEN = [
  { id: "t3code", re: /\bt3code\b/i },
  { id: "T3CODE_", re: /\bT3CODE_/ },
  { id: "@t3tools/", re: /@t3tools\// },
  { id: "T3Tools.T3Code", re: /T3Tools\.T3Code/ },
  { id: "T3 Code", re: /\bT3 Code\b/ },
  { id: "wepld-core", re: /\bwepld-core\b/ },
  { id: "wepld-contracts", re: /\bwepld-contracts\b/ },
  { id: "bin/wepld", re: /\bwepld\.rs\b|\bbin\/wepld\b/ },
];

const SKIP_DIR = new Set([
  ".git",
  "node_modules",
  "THIRD_PARTY",
  "third_party",
  "docs",
  "specs",
  "research",
  "target",
  "dist",
  "out",
  "coverage",
  ".turbo",
  "evals",
  "infra", // relay STRIP surface; still scanned lightly via allow
]);

const ALLOW_PATH_PREFIXES = [
  "THIRD_PARTY/",
  "third_party/", // historical patched deps (e.g. glib-*-wepld1 path); provenance only
  "docs/",
  "specs/",
  "research/",
  "NOTICE",
  "AGENTS.md", // protected governance; product rename tracked by G-06/N-04
  "README.md",
  "cubic.yaml",
  ".coderabbit.yaml",
  "scripts/check-zain-product-identity.mjs",
  "scripts/check-zain-product-identity.test.mjs",
  "docs/zain-master-plan/work/",
  "pnpm-lock.yaml",
];

const TEXT_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".yml",
  ".yaml",
  ".toml",
  ".rs",
  ".css",
  ".html",
  ".svg",
  ".txt",
  ".xml",
  ".nsh",
  ".ps1",
  ".sh",
  ".cmd",
]);

function allowed(rel) {
  const n = rel.replaceAll("\\", "/");
  return ALLOW_PATH_PREFIXES.some((p) => n === p || n.startsWith(p));
}

const hits = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = path.relative(ROOT, full).replaceAll("\\", "/");
    if (allowed(rel)) continue;
    if (ent.isDirectory()) {
      walk(full);
      continue;
    }
    // filename checks
    for (const rule of FORBIDDEN) {
      if (rule.re.test(ent.name)) hits.push({ file: rel, rule: rule.id, line: 0, excerpt: ent.name });
    }
    if (!TEXT_EXT.has(path.extname(ent.name).toLowerCase()) && !["LICENSE", "NOTICE", "Dockerfile"].includes(ent.name)) {
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of FORBIDDEN) {
        if (rule.re.test(line)) {
          hits.push({
            file: rel,
            rule: rule.id,
            line: i + 1,
            excerpt: line.trim().slice(0, 160),
          });
        }
      }
    }
  }
}

walk(ROOT);

if (hits.length > 0) {
  console.error(`zain-product-identity: FAIL (${hits.length} hits)`);
  for (const h of hits.slice(0, 80)) {
    console.error(`  [${h.rule}] ${h.file}:${h.line}  ${h.excerpt}`);
  }
  if (hits.length > 80) console.error(`  … ${hits.length - 80} more`);
  process.exit(1);
}

console.log("zain-product-identity: PASS");
