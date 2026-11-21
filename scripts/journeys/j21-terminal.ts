// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// J21 stub (GATE-J21): shell matrix + kill controls; J01 already covers one PowerShell write.
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { writeJourneyResult } from "./lib/harness.ts";
import type { JourneyResult } from "./lib/types.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "artifacts-dir": { type: "string" },
  },
  allowPositionals: true,
});

const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? NodePath.join("journey-artifacts", "j21"),
);
const startedAt = new Date().toISOString();

const result: JourneyResult = {
  journey: "j21",
  status: "J21_STUB",
  results: {
    launch: "SKIP",
    powershell: "SKIP",
    gitBash: "SKIP",
    wslShell: "SKIP",
    killHung: "SKIP",
  },
  providerMode: "none",
  artifactsDir,
  startedAt,
  finishedAt: new Date().toISOString(),
  notes: [
    "Stub: expand PowerShell / Git Bash / wsl.exe shells and hung-process kill from the panel.",
    "J01 already exercises one PowerShell command via shared fwb-steps; no provider turn required.",
  ],
};

writeJourneyResult(result);
console.log("J21 stub: no UI steps executed.");
process.exitCode = 0;
