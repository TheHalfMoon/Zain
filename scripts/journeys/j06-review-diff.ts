// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// J06 stub (GATE-J06): per-file/per-hunk accept-reject on installed build — see Z-31.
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
  values["artifacts-dir"] ?? NodePath.join("journey-artifacts", "j06"),
);
const startedAt = new Date().toISOString();

const result: JourneyResult = {
  journey: "j06",
  status: "J06_STUB",
  results: {
    launch: "SKIP",
    fixtureTurn: "SKIP",
    perHunkReject: "SKIP",
    perFileReject: "SKIP",
  },
  providerMode: "none",
  artifactsDir,
  startedAt,
  finishedAt: new Date().toISOString(),
  notes: [
    "Stub UI journey: Z-31 restore API is verified — call vcs.rejectCheckpointSelection",
    "(selection kind file|hunk) against the pre-turn checkpointRef; see",
    "docs/zain-master-plan/work/Z31_HUNK_ACCEPT_REJECT_2026-11-21.md and",
    "apps/server/src/checkpointing/CheckpointSelectionRestore.test.ts.",
    "Reuse scripts/journeys/lib harness + --replay seeding from replay-provider.ts.",
    "Remaining: DiffPanel accept/reject controls + keyboard shortcuts + Electron E2E.",
  ],
};

writeJourneyResult(result);
console.log("J06 stub: no UI steps executed.");
process.exitCode = 0;
