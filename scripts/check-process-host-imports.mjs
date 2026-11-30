#!/usr/bin/env node
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  collectRepoProcessHostCandidateFiles,
  evaluateProcessHostImports,
  PROCESS_HOST_IMPORT_ALLOWLIST,
} from "./lib/processHostImportGate.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

const files = collectRepoProcessHostCandidateFiles(REPO_ROOT);
const result = evaluateProcessHostImports(files, {
  allowlist: PROCESS_HOST_IMPORT_ALLOWLIST,
  enforceTightAllowlist: true,
});

if (!result.ok) {
  console.error(
    `PH-07 process/host import gate FAILED (${result.violations.length} violation(s)):`,
  );
  for (const violation of result.violations) {
    console.error(`  - ${violation.file} [${violation.reason}] ${violation.specifiers.join(", ")}`);
  }
  process.exit(1);
}

console.log(
  `PH-07 process/host import gate PASS: scanned=${result.scannedCount} allowlisted=${result.allowlistedHitCount} violations=0`,
);
