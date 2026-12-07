#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { renderR1BoundedClaimsMarkdown } from "../apps/server/src/security/R1QualificationManifest.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const OUTPUT_PATH = NodePath.join(
  REPO_ROOT,
  "docs",
  "zain-master-plan",
  "work",
  "R1_BOUNDED_CLAIMS_STATEMENT.md",
);

const checkOnly = process.argv.includes("--check");
const generated = renderR1BoundedClaimsMarkdown();

if (checkOnly) {
  if (!NodeFS.existsSync(OUTPUT_PATH)) {
    console.error(`R1 bounded-claims check FAILED: missing ${OUTPUT_PATH}. Run r1:claims:sync.`);
    process.exit(1);
  }
  const existing = NodeFS.readFileSync(OUTPUT_PATH, "utf8").replace(/\r\n/gu, "\n");
  if (existing !== generated) {
    console.error(
      `R1 bounded-claims check FAILED: ${OUTPUT_PATH} drifted from generator. Run r1:claims:sync.`,
    );
    process.exit(1);
  }
  console.log("R1 bounded-claims check PASS: generated doc matches R1_QUALIFICATION_MANIFEST.");
  process.exit(0);
}

NodeFS.mkdirSync(NodePath.dirname(OUTPUT_PATH), { recursive: true });
NodeFS.writeFileSync(OUTPUT_PATH, generated, "utf8");
console.log(`Generated ${OUTPUT_PATH}`);
