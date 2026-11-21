// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// J06 / GATE-J06: Diff review + Z-31 reject restore on installed Zain; full pass needs --replay multi-file writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import type { Page } from "playwright-core";

import { assertPerFileReject, assertPerHunkReject } from "./lib/checkpoint-restore-steps.ts";
import {
  openSeededThread,
  runDiffStep,
  runReplayMultiFileWritesStep,
  selectDiffLatestTurn,
} from "./lib/fwb-steps.ts";
import {
  cleanupLaunchHome,
  closeInstalledApp,
  createLaunchContext,
  launchInstalledApp,
  markStep,
  parseProviderMode,
  screenshot,
  writeJourneyResult,
} from "./lib/harness.ts";
import { DEFAULT_INSTALLED_EXE } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";
import {
  FILE_B_BEFORE,
  seedZ31CleanWorkspace,
  seedZ31FixtureWorkspace,
  Z31_RELATIVE_PATHS,
} from "./lib/z31-fixture.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
    replay: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
  },
});

const providerMode = parseProviderMode({
  replay: values.replay === true,
  live: values.live === true,
});
if (providerMode === "live") {
  throw new Error(
    "J06 does not use --live; pass --replay for turn-scoped UI Reject, or omit for Node restore partial.",
  );
}

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? "D:\\zain-build\\journey-j06\\run1",
);
const workspace = values.workspace ?? NodePath.join(artifactsDir, "workspace");

const results: Record<string, StepStatus> = {
  launch: "FAIL",
  fixtureTurn: "FAIL",
  checkpointActionsUi: "FAIL",
  uiFileReject: "FAIL",
  uiHunkReject: "FAIL",
  perHunkReject: "FAIL",
  perFileReject: "FAIL",
  replayTurn: providerMode === "replay" ? "FAIL" : "SKIP",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "GATE-J06 / Z-30: Diff review + Z-31 reject restore semantics on installed Zain.exe.",
  "Accept is leave-bytes (no disk write). Reject uses CheckpointSelectionRestore (same as DiffPanel).",
  providerMode === "replay"
    ? "Mode=--replay: clean Z-31 BEFORE seed + Multi-file writes scenario (disk writes + turn checkpoint)."
    : "Mode=none: dirty Z-31 fixture + Node CheckpointSelectionRestore; UI Reject expected SKIP without turn checkpoint.",
];

NodeFS.mkdirSync(artifactsDir, { recursive: true });

async function openDiffPanel(page: Page) {
  const rightToggle = page.getByRole("button", { name: "Toggle right panel" });
  if (await rightToggle.isVisible().catch(() => false)) {
    if ((await rightToggle.getAttribute("aria-pressed")) !== "true") {
      await rightToggle.click().catch(() => {});
    }
  }
  await NodeTimersPromises.setTimeout(400);
  const diffSurface = page.getByRole("button", { name: /^Diff$/i }).or(page.getByText(/^Diff$/));
  if (
    await diffSurface
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await diffSurface
      .first()
      .click()
      .catch(() => {});
  }
  await NodeTimersPromises.setTimeout(500);
}

async function assertMultiFileDiffVisible(page: Page, workspaceRoot: string) {
  await openDiffPanel(page);
  // Prefer a.txt as the Diff hit (same pattern as J01 dirty file).
  await runDiffStep(page, workspaceRoot, NodePath.join(workspaceRoot, "a.txt"));
  for (const name of Z31_RELATIVE_PATHS) {
    const hit = page.getByText(name, { exact: false }).first();
    await hit.waitFor({ timeout: 20_000 });
  }
}

async function probeCheckpointActions(page: Page): Promise<boolean> {
  const actions = page.locator("[data-checkpoint-diff-actions]");
  const count = await actions.count();
  if (count > 0) return true;
  // Also surface aria-labels if the data attr is missing in an older build.
  const rejectBtn = page.getByRole("button", { name: /^Reject a\.txt$/i });
  return await rejectBtn.isVisible().catch(() => false);
}

async function tryUiFileReject(page: Page, workspaceRoot: string): Promise<boolean> {
  const rejectBtn = page.getByRole("button", { name: /^Reject b\.txt$/i }).first();
  if (!(await rejectBtn.isVisible().catch(() => false))) return false;
  await rejectBtn.click();
  await NodeTimersPromises.setTimeout(1_500);
  const toast = page.getByText(/Rejected file|Restored from the pre-turn checkpoint/i).first();
  await toast.waitFor({ timeout: 15_000 }).catch(() => {});
  const body = NodeFS.readFileSync(NodePath.join(workspaceRoot, "b.txt"), "utf8");
  return body === FILE_B_BEFORE;
}

async function tryUiHunkReject(page: Page, workspaceRoot: string): Promise<boolean> {
  const menu = page.getByRole("button", { name: /^Hunk actions for a\.txt$/i }).first();
  if (!(await menu.isVisible().catch(() => false))) return false;
  await menu.click();
  const item = page.getByRole("menuitem", { name: /Reject hunk/i }).first();
  if (!(await item.isVisible().catch(() => false))) return false;
  await item.click();
  await NodeTimersPromises.setTimeout(1_500);
  const body = NodeFS.readFileSync(NodePath.join(workspaceRoot, "a.txt"), "utf8");
  return body.includes("alpha-2") && !body.includes("CHANGED_A") && body.includes("CHANGED_B");
}

if (providerMode === "replay") {
  seedZ31CleanWorkspace(workspace);
  notes.push(
    `Clean workspace=${workspace} (BEFORE bytes; Multi-file writes scenario dirties during turn)`,
  );
} else {
  const fixture = seedZ31FixtureWorkspace(workspace);
  notes.push(`Fixture workspace=${workspace} checkpointRef=${fixture.checkpointRef}`);
}

const ctx = createLaunchContext({
  executable,
  workspace,
  artifactsDir,
  providerMode,
  projectTitle: "Zain J06 Review",
});

let step = "launching the app";
let app: Awaited<ReturnType<typeof launchInstalledApp>>["app"] | undefined;

try {
  const launched = await launchInstalledApp(ctx);
  app = launched.app;
  const { page } = launched;

  try {
    step = "opening seeded thread";
    await openSeededThread(page);
    markStep(results, "launch", "PASS");
    await screenshot(page, artifactsDir, "01-launch.png");

    if (providerMode === "replay") {
      step = "multi-file writes replay turn";
      try {
        await runReplayMultiFileWritesStep(page, workspace);
        markStep(results, "replayTurn", "PASS");
        await screenshot(page, artifactsDir, "03-replay.png");
        notes.push(
          "Replay Multi-file writes completed: disk edits to a.txt/b.txt/c.txt + assistant marker observed.",
        );
      } catch (error) {
        markStep(results, "replayTurn", "FAIL");
        await screenshot(page, artifactsDir, "03-replay-fail.png");
        console.error(error instanceof Error ? error.message : error);
        notes.push(`replayTurn FAIL: ${error instanceof Error ? error.message : String(error)}`);
      }

      step = "select Diff Latest turn";
      try {
        await selectDiffLatestTurn(page);
        notes.push("Diff scope set to Latest turn (turn-scoped checkpoint actions require this).");
      } catch (error) {
        notes.push(
          `selectDiffLatestTurn: ${error instanceof Error ? error.message : String(error)}`,
        );
        await openDiffPanel(page);
      }
    }

    step = "multi-file diff fixture";
    try {
      await assertMultiFileDiffVisible(page, workspace);
      markStep(results, "fixtureTurn", "PASS");
      await screenshot(page, artifactsDir, "02-multi-file-diff.png");
      notes.push(
        providerMode === "replay"
          ? "Diff panel shows a.txt / b.txt / c.txt from Multi-file writes turn (or uncommitted after write)."
          : "Diff panel shows a.txt / b.txt / c.txt from Z-31-shaped fixture (git unstaged).",
      );
    } catch (error) {
      markStep(results, "fixtureTurn", "FAIL");
      await screenshot(page, artifactsDir, "02-multi-file-diff-fail.png");
      console.error(error instanceof Error ? error.message : error);
      notes.push(`fixtureTurn FAIL: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (providerMode !== "replay") {
      notes.push(
        "Replay skipped (pass --replay to seed Multi-file writes turn + CheckpointDiffFileActions).",
      );
    } else if (results.replayTurn === "PASS") {
      // Re-select Latest turn after fixture probes that may flip scope to Uncommitted.
      try {
        await selectDiffLatestTurn(page);
      } catch {
        // already noted
      }
    }

    step = "probe CheckpointDiffFileActions";
    try {
      const visible = await probeCheckpointActions(page);
      await screenshot(page, artifactsDir, "04-checkpoint-actions.png");
      if (visible) {
        markStep(results, "checkpointActionsUi", "PASS");
        notes.push("CheckpointDiffFileActions visible (turn-scoped checkpoint ref resolved).");

        step = "UI file reject";
        try {
          const ok = await tryUiFileReject(page, workspace);
          markStep(results, "uiFileReject", ok ? "PASS" : "FAIL");
          await screenshot(
            page,
            artifactsDir,
            ok ? "05-ui-file-reject.png" : "05-ui-file-reject-fail.png",
          );
          if (!ok) notes.push("uiFileReject: Reject b.txt click did not restore checkpoint bytes.");
          else notes.push("uiFileReject: Reject b.txt restored pre-turn bytes via DiffPanel UI.");
        } catch (error) {
          markStep(results, "uiFileReject", "FAIL");
          notes.push(
            `uiFileReject FAIL: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        step = "UI hunk reject";
        try {
          const ok = await tryUiHunkReject(page, workspace);
          markStep(results, "uiHunkReject", ok ? "PASS" : "FAIL");
          await screenshot(
            page,
            artifactsDir,
            ok ? "06-ui-hunk-reject.png" : "06-ui-hunk-reject-fail.png",
          );
          if (!ok) notes.push("uiHunkReject: hunk menu reject did not match restore semantics.");
        } catch (error) {
          markStep(results, "uiHunkReject", "FAIL");
          notes.push(
            `uiHunkReject FAIL: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        markStep(results, "checkpointActionsUi", "SKIP");
        markStep(results, "uiFileReject", "SKIP");
        markStep(results, "uiHunkReject", "SKIP");
        notes.push(
          providerMode === "replay"
            ? "LIMIT: CheckpointDiffFileActions still hidden after Multi-file writes — DiffPanel needs turn scope with resolvable pre-turn checkpointRef (select Latest turn / Turn N). UI click steps SKIP (not PASS)."
            : "LIMIT: CheckpointDiffFileActions hidden — DiffPanel only shows Accept/Reject on a turn scope with resolvable pre-turn checkpointRef. Packaged showcase replay does not create that projection+disk pair. UI click steps SKIP (not PASS).",
        );
      }
    } catch (error) {
      markStep(results, "checkpointActionsUi", "FAIL");
      notes.push(
        `checkpointActionsUi FAIL: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } finally {
    await closeInstalledApp(app);
    app = undefined;
  }

  // Restore asserts run after UI so Diff screenshots still saw dirty files.
  // If UI reject already restored, re-seed a clean fixture copy for byte asserts.
  step = "reseed fixture for restore asserts";
  const restoreRoot = NodePath.join(artifactsDir, "restore-workspace");
  seedZ31FixtureWorkspace(restoreRoot);
  notes.push(
    `Restore asserts against ${restoreRoot} via CheckpointSelectionRestore (DiffPanel Reject core).`,
  );

  step = "per-hunk reject restore";
  try {
    const hunk = await assertPerHunkReject(restoreRoot);
    markStep(results, "perHunkReject", "PASS");
    notes.push(hunk.detail);
  } catch (error) {
    markStep(results, "perHunkReject", "FAIL");
    console.error(error instanceof Error ? error.message : error);
    notes.push(`perHunkReject FAIL: ${error instanceof Error ? error.message : String(error)}`);
  }

  step = "per-file reject restore";
  try {
    const file = await assertPerFileReject(restoreRoot);
    markStep(results, "perFileReject", "PASS");
    notes.push(file.detail);
  } catch (error) {
    markStep(results, "perFileReject", "FAIL");
    console.error(error instanceof Error ? error.message : error);
    notes.push(`perFileReject FAIL: ${error instanceof Error ? error.message : String(error)}`);
  }

  const restorePassed = results.perHunkReject === "PASS" && results.perFileReject === "PASS";
  const uiCore = results.launch === "PASS" && results.fixtureTurn === "PASS" && restorePassed;
  const uiRejectPassed =
    results.checkpointActionsUi === "PASS" &&
    results.uiFileReject === "PASS" &&
    (results.uiHunkReject === "PASS" || results.uiHunkReject === "SKIP");

  let status: string;
  if (uiRejectPassed && !Object.values(results).includes("FAIL")) status = "J06_PASSED";
  else if (uiCore) status = "J06_PARTIAL_RESTORE_PASSED";
  else status = "J06_FAILED";

  notes.push(
    `Status rule: J06_PASSED needs visible turn-scoped Reject UI + UI file reject; J06_PARTIAL_RESTORE_PASSED = launch+Diff+CheckpointSelectionRestore green with UI actions SKIP/FAIL documented.`,
  );

  writeJourneyResult({
    journey: "j06",
    status,
    results,
    providerMode,
    workspace,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  } satisfies JourneyResult);

  // Partial green (restore+launch+diff) exits 0; hard FAIL when those core steps fail.
  process.exitCode = status === "J06_PASSED" || status === "J06_PARTIAL_RESTORE_PASSED" ? 0 : 1;
} catch (error) {
  console.error(`J06 failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(ctx.zainHome, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
  }
  notes.push(String(error instanceof Error ? error.message : error));
  writeJourneyResult({
    journey: "j06",
    status: "J06_FAILED",
    results,
    providerMode,
    workspace,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  });
  process.exitCode = 1;
} finally {
  if (app) await closeInstalledApp(app);
  cleanupLaunchHome(ctx.home);
}
