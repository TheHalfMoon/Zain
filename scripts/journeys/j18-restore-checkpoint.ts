// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// J18 stub (GATE-J18): checkpoint revert + quarantine UX on installed build — see Z-27.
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
  values["artifacts-dir"] ?? NodePath.join("journey-artifacts", "j18"),
);
const startedAt = new Date().toISOString();

const result: JourneyResult = {
  journey: "j18",
  status: "J18_STUB",
  results: {
    launch: "SKIP",
    checkpointPresent: "SKIP",
    revertPreview: "SKIP",
    quarantine: "SKIP",
  },
  providerMode: "none",
  artifactsDir,
  startedAt,
  finishedAt: new Date().toISOString(),
  notes: [
    "Stub: wire UI against Z-27 quarantine list/restore once J01 harness is stable.",
    "Replay provider should produce a deterministic multi-file turn for the checkpoint.",
    "Acceptance: untracked files quarantined (list + restore), never silently deleted (08 J18).",
  ],
};

writeJourneyResult(result);
console.log("J18 stub: no UI steps executed.");
process.exitCode = 0;
