#!/usr/bin/env node
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { collectDeskGateSourceFiles, evaluateDeskGateImports } from "./lib/deskGateImportGate.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

const files = collectDeskGateSourceFiles(REPO_ROOT);
if (files.length === 0) {
  console.error(
    "DG-N10 DeskGate import gate FAILED: no source files found under packages/deskgate/src",
  );
  process.exit(1);
}

const result = evaluateDeskGateImports(files);
if (!result.ok) {
  console.error(`DG-N10 DeskGate import gate FAILED (${result.violations.length} violation(s)):`);
  for (const violation of result.violations) {
    console.error(`  - ${violation.file} [${violation.reason}] ${violation.details.join(", ")}`);
  }
  process.exit(1);
}

console.log(`DG-N10 DeskGate import gate PASS: scanned=${result.scannedCount} violations=0`);
