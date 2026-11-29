#!/usr/bin/env node
/**
 * Permanent product-identity gate (DEC-17). Unauthorized donor branding fails.
 * Wire/MCP/env tokens require REVIEWED_WIRE_ALLOWLIST; GATE-ID-01 stays NOT_MET.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

/** Hard product-branding tokens — never product-surface. */
const FORBIDDEN = [
  { id: "t3code", re: /\bt3code\b/i },
  { id: "T3CODE_", re: /\bT3CODE_/ },
  { id: "@t3tools/", re: /@t3tools\// },
  { id: "T3Tools.T3Code", re: /T3Tools\.T3Code/ },
  { id: "T3 Code", re: /\bT3 Code\b/ },
  { id: "wepld-core", re: /\bwepld-core\b/ },
  { id: "wepld-contracts", re: /\bwepld-contracts\b/ },
  { id: "bin/wepld", re: /\bwepld\.rs\b|\bbin\/wepld\b/ },
  // Zain-LLM separation (ID-02 / GOV-12)
  { id: "ZAINLLM_", re: /\bZAINLLM_/ },
  { id: "zain-llm", re: /\bzain[-_]llm\b/i },
  // Wire / MCP / env coexistence (allowlisted only via REVIEWED_WIRE_ALLOWLIST)
  { id: "T3_CODE_", re: /\bT3_CODE_/ },
  { id: "t3_code", re: /\bt3_code(?:_|\b)/ },
  { id: "T3+CODE_concat", re: /["']T3["']\s*\+\s*["']CODE_/ },
];

const WIRE_RULE_IDS = new Set(["T3_CODE_", "t3_code", "T3+CODE_concat"]);

/**
 * Reviewed DEC-17 wire/MCP/env coexistence exceptions.
 * Each entry cites why the residue must remain for interoperability.
 * Founder disposition still required before GATE-ID-01 can claim MET.
 */
const REVIEWED_WIRE_ALLOWLIST = [
  {
    path: "apps/desktop/src/app/DesktopConfig.ts",
    rules: ["T3+CODE_concat"],
    reason:
      "Q-02 coexistence: DONOR_ENV_PREFIXES strip-list must match ambient donor env names (T3CODE_/T3_/ORCA_) without embedding a contiguous T3CODE_ product token in source.",
  },
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.ts",
    rules: ["T3_CODE_", "t3_code"],
    reason:
      "Provider-wire instruction symbols and XML/context tags (`T3_CODE_*`, `<t3_code_*>`) keep orchestration adapters interoperable with donor protocol contracts until a coordinated rename tranche.",
  },
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.test.ts",
    rules: ["T3_CODE_", "t3_code"],
    reason: "Unit coverage for allowlisted orchestration wire instruction exports.",
  },
  {
    path: "packages/provider-pi/src/server/mcpExtensionSource.ts",
    rules: ["T3_CODE_", "t3_code"],
    reason:
      "Embeds allowlisted T3_CODE_* orchestration instructions and `t3_code_*` context section keys into the Pi MCP extension source for provider wire parity.",
  },
  {
    path: "packages/provider-grok/src/server/acpSupport.ts",
    rules: ["T3_CODE_"],
    reason:
      "Legacy T3_CODE_* OAuth referrer symbol name; value is already Zain — rename deferred with wire tranche.",
  },
  {
    path: "packages/provider-muse/src/server/sdk.ts",
    rules: ["t3_code"],
    reason:
      "MCP clientInfo.name must remain `t3_code` for Muse/ACP provider handshake interoperability with donor-registered clients.",
  },
  {
    path: "packages/shared/src/zainMcpToolPresentation.ts",
    rules: ["t3_code"],
    reason:
      "MCP server-id aliases (`t3_code`, `t3_code_direct`) keep tool presentation matching donor-registered MCP server names alongside Zain ids.",
  },
  {
    path: "packages/shared/src/zainMcpToolPresentation.test.ts",
    rules: ["t3_code"],
    reason: "Asserts allowlisted MCP server-id alias parsing.",
  },
  {
    path: "packages/client-runtime/src/work-log/presentation.test.ts",
    rules: ["t3_code"],
    reason: "Work-log presentation fixture covers allowlisted MCP `t3_code/` tool path alias.",
  },
  {
    path: "apps/server/src/provider/CodexDeveloperInstructions.ts",
    rules: ["T3_CODE_", "t3_code"],
    reason:
      "Codex additionalContext keys (`t3_code_orchestration_*`, `t3_code_runtime`, `t3_code_tools`) and T3_CODE_* instruction imports are provider wire contracts.",
  },
  {
    path: "apps/server/src/provider/CodexDeveloperInstructions.test.ts",
    rules: ["T3_CODE_", "t3_code"],
    reason: "Unit coverage for allowlisted Codex wire context keys / instruction imports.",
  },
  {
    path: "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
    rules: ["T3_CODE_"],
    reason:
      "Claude adapter injects allowlisted T3_CODE_* orchestration / device instruction constants onto the provider wire.",
  },
  {
    path: "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
    rules: ["T3_CODE_"],
    reason: "Unit coverage for allowlisted Claude adapter wire instruction injection.",
  },
  {
    path: "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.test.ts",
    rules: ["t3_code"],
    reason: "Asserts allowlisted Codex additionalContext `t3_code_*` wire keys.",
  },
  {
    path: "apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.test.ts",
    rules: ["t3_code"],
    reason:
      "Asserts ACP prompts do not leak `<t3_code_instructions>` except via allowlisted wire paths.",
  },
  {
    pathPrefix: "apps/server/src/orchestration-v2/testkit/fixtures/",
    rules: ["T3_CODE_", "t3_code"],
    reason:
      "Intentional provider-wire replay fixtures mirroring donor protocol tags (`<t3_code_instructions>`, context keys) for orchestration-v2 testkit.",
  },
  {
    path: "apps/server/scripts/record-kiro-acp-replay-fixture.ts",
    rules: ["t3_code"],
    reason: "Replay-fixture recorder normalizes allowlisted `<t3_code_instructions>` wire bodies.",
  },
  {
    path: "apps/server/scripts/record-grok-acp-replay-fixture.ts",
    rules: ["t3_code"],
    reason: "Replay-fixture recorder normalizes allowlisted `<t3_code_instructions>` wire bodies.",
  },
  {
    path: "apps/server/scripts/record-fx-acp-replay-fixture.ts",
    rules: ["t3_code"],
    reason: "Replay-fixture recorder normalizes allowlisted `<t3_code_instructions>` wire bodies.",
  },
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
  "scripts/lib/zainLlmCollisionGate.ts",
  "scripts/lib/zainLlmCollisionGate.test.ts",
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
  ".ndjson",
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

function wireAllowlisted(rel, ruleId) {
  if (!WIRE_RULE_IDS.has(ruleId)) return false;
  const n = rel.replaceAll("\\", "/");
  return REVIEWED_WIRE_ALLOWLIST.some((entry) => {
    if (!entry.rules.includes(ruleId)) return false;
    if (entry.pathPrefix) return n.startsWith(entry.pathPrefix);
    return n === entry.path;
  });
}

const hits = [];
function considerHit(hit) {
  if (wireAllowlisted(hit.file, hit.rule)) return;
  hits.push(hit);
}

function walk(dir) {
  for (const ent of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(ent.name)) continue;
    const full = NodePath.join(dir, ent.name);
    const rel = NodePath.relative(ROOT, full).replaceAll("\\", "/");
    if (allowed(rel)) continue;
    if (ent.isDirectory()) {
      walk(full);
      continue;
    }
    // filename checks
    for (const rule of FORBIDDEN) {
      if (rule.re.test(ent.name)) {
        considerHit({ file: rel, rule: rule.id, line: 0, excerpt: ent.name });
      }
    }
    if (
      !TEXT_EXT.has(NodePath.extname(ent.name).toLowerCase()) &&
      !["LICENSE", "NOTICE", "Dockerfile"].includes(ent.name)
    ) {
      continue;
    }
    let text;
    try {
      text = NodeFS.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of FORBIDDEN) {
        if (rule.re.test(line)) {
          considerHit({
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

function checkWorkspaceManifestLocks() {
  const pkgPaths = [NodePath.join(ROOT, "package.json")];
  for (const dirName of ["apps", "packages"]) {
    const parent = NodePath.join(ROOT, dirName);
    if (!NodeFS.existsSync(parent)) continue;
    for (const ent of NodeFS.readdirSync(parent, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const manifest = NodePath.join(parent, ent.name, "package.json");
      if (NodeFS.existsSync(manifest)) pkgPaths.push(manifest);
    }
  }
  for (const manifest of pkgPaths) {
    const rel = NodePath.relative(ROOT, manifest).replaceAll("\\", "/");
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(manifest, "utf8"));
      if (parsed?.private !== true) {
        hits.push({
          file: rel,
          rule: "ID-02-private",
          line: 1,
          excerpt: 'package.json must declare "private": true prior to N-05 clearance',
        });
      }
    } catch {
      hits.push({ file: rel, rule: "ID-02-manifest", line: 1, excerpt: "invalid JSON" });
    }
  }
  const cratesDir = NodePath.join(ROOT, "crates");
  if (NodeFS.existsSync(cratesDir)) {
    for (const ent of NodeFS.readdirSync(cratesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const cargoToml = NodePath.join(cratesDir, ent.name, "Cargo.toml");
      if (!NodeFS.existsSync(cargoToml)) continue;
      const rel = NodePath.relative(ROOT, cargoToml).replaceAll("\\", "/");
      const text = NodeFS.readFileSync(cargoToml, "utf8");
      if (!/^\s*publish\s*=\s*false\b/m.test(text)) {
        hits.push({
          file: rel,
          rule: "ID-02-crate-publish",
          line: 1,
          excerpt: "Cargo.toml must declare publish = false prior to N-05 clearance",
        });
      }
    }
  }
}

walk(ROOT);
checkWorkspaceManifestLocks();

if (hits.length > 0) {
  console.error(`zain-product-identity: FAIL (${hits.length} hits)`);
  for (const h of hits.slice(0, 80)) {
    console.error(`  [${h.rule}] ${h.file}:${h.line}  ${h.excerpt}`);
  }
  if (hits.length > 80) console.error(`  … ${hits.length - 80} more`);
  process.exit(1);
}

console.log("zain-product-identity: PASS");
console.log(
  `zain-product-identity: reviewed wire/MCP/env allowlist entries=${REVIEWED_WIRE_ALLOWLIST.length} (GATE-ID-01 still NOT_MET until founder accepts or burn-down)`,
);
