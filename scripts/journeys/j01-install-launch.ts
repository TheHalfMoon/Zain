// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// J01 installed-build journey: FWB core steps; provider via --replay or --live.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  createWorktree,
  ensureWorkspaceDirty,
  openSeededThread,
  removeWorktree,
  runDiffStep,
  runLiveProviderStep,
  runReplayProviderStep,
  runTerminalStep,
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
import { startNetworkCaptureHook } from "./lib/network-capture.ts";
import { DEFAULT_INSTALLED_EXE, silentNsisInstall } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
    install: { type: "boolean", default: false },
    installer: { type: "string" },
    "install-dir": { type: "string" },
    replay: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
    "capture-network": { type: "boolean", default: false },
  },
});

const providerMode = parseProviderMode({
  replay: values.replay === true,
  live: values.live === true,
});

let executable = values.executable ?? DEFAULT_INSTALLED_EXE;
if (values.install === true) {
  const installed = silentNsisInstall({
    installer: values.installer,
    installDir: values["install-dir"],
  });
  executable = installed.exePath;
}

const workspace = values.workspace;
if (!workspace || !NodeFS.existsSync(workspace)) {
  throw new Error(
    "Usage: j01-install-launch.ts --workspace <git-repo> [--executable <Zain.exe>] [--artifacts-dir <dir>] [--install] [--replay|--live] [--capture-network]",
  );
}

const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? NodePath.join("journey-artifacts", "j01"),
);

const results: Record<string, StepStatus> = {
  install: values.install === true ? "FAIL" : "SKIP",
  launch: "FAIL",
  terminal: "FAIL",
  worktree: "FAIL",
  diff: "FAIL",
  provider: providerMode === "none" ? "SKIP" : "FAIL",
};

if (values.install === true) {
  markStep(results, "install", "PASS");
}

const startedAt = new Date().toISOString();
const notes: string[] = [];
const capture = startNetworkCaptureHook({
  journey: "j01",
  artifactsDir,
  enabled: values["capture-network"] === true,
});

const ctx = createLaunchContext({
  executable,
  workspace,
  artifactsDir,
  providerMode,
  projectTitle: "Zain J01 Smoke",
});

let worktreePath: string | undefined;
let step = "launching the app";

try {
  worktreePath = createWorktree(workspace, "j01-smoke");
  const dirtyFile = ensureWorkspaceDirty(workspace);

  const { app, page } = await launchInstalledApp(ctx);
  capture.attach(app);

  try {
    step = "opening seeded thread";
    await openSeededThread(page);
    markStep(results, "launch", "PASS");
    await screenshot(page, artifactsDir, "01-launch.png");

    step = "terminal command";
    try {
      await runTerminalStep(page, workspace);
      markStep(results, "terminal", "PASS");
      await screenshot(page, artifactsDir, "02-terminal.png");
    } catch (error) {
      markStep(results, "terminal", "FAIL");
      await screenshot(page, artifactsDir, "02-terminal-fail.png");
      console.error(error instanceof Error ? error.message : error);
    }

    step = "worktree exists";
    try {
      if (!worktreePath || !NodeFS.existsSync(NodePath.join(worktreePath, ".git"))) {
        throw new Error(`worktree missing at ${worktreePath}`);
      }
      await page.getByText("Zain J01 Smoke", { exact: false }).first().waitFor({ timeout: 10_000 });
      markStep(results, "worktree", "PASS");
      await screenshot(page, artifactsDir, "03-worktree.png");
    } catch (error) {
      markStep(results, "worktree", "FAIL");
      await screenshot(page, artifactsDir, "03-worktree-fail.png");
      console.error(error instanceof Error ? error.message : error);
    }

    step = "diff review";
    try {
      await runDiffStep(page, workspace, dirtyFile);
      markStep(results, "diff", "PASS");
      await screenshot(page, artifactsDir, "04-diff.png");
    } catch (error) {
      markStep(results, "diff", "FAIL");
      await screenshot(page, artifactsDir, "04-diff-fail.png");
      console.error(error instanceof Error ? error.message : error);
    }

    step = "provider turn";
    if (providerMode === "none") {
      markStep(results, "provider", "SKIP");
      notes.push("Provider skipped (pass --replay or --live).");
    } else if (providerMode === "replay") {
      try {
        await runReplayProviderStep(page);
        markStep(results, "provider", "PASS");
        await screenshot(page, artifactsDir, "05-provider-replay.png");
        notes.push(
          "Replay via seeded apps/server/scripts/dev-replay-agent.ts (acpRegistry); assistant markers clamp helper + This turn is a replay verified.",
        );
      } catch (error) {
        markStep(results, "provider", "FAIL");
        await screenshot(page, artifactsDir, "05-provider-replay-fail.png");
        console.error(error instanceof Error ? error.message : error);
        notes.push(
          "Replay provider step failed — settings seed is in place; ACP UI selection may need follow-up.",
        );
      }
    } else {
      try {
        await runLiveProviderStep(page);
        markStep(results, "provider", "PASS");
        await screenshot(page, artifactsDir, "05-provider-live.png");
      } catch (error) {
        markStep(results, "provider", "FAIL");
        await screenshot(page, artifactsDir, "05-provider-live-fail.png");
        console.error(error instanceof Error ? error.message : error);
      }
    }
  } finally {
    await closeInstalledApp(app);
  }

  const failed = Object.values(results).includes("FAIL");
  const corePassed =
    results.launch === "PASS" &&
    results.terminal === "PASS" &&
    results.worktree === "PASS" &&
    results.diff === "PASS";

  let status: string;
  if (!failed && results.provider === "PASS") status = "J01_PASSED";
  else if (corePassed && results.provider === "SKIP") status = "J01_CORE_PASSED";
  else if (corePassed) status = "J01_CORE_PASSED_PROVIDER_FAILED";
  else status = "J01_FAILED";

  const captureStop = await capture.stop();
  notes.push(`networkCapture=${captureStop.reason}`);
  if (captureStop.path) {
    notes.push(`networkCapturePath=${captureStop.path}`);
    notes.push(`networkCaptureRows=${captureStop.rowCount}`);
  }

  const result: JourneyResult = {
    journey: "j01",
    status,
    results,
    providerMode,
    workspace,
    worktreePath,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  };
  writeJourneyResult(result);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`J01 failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(ctx.zainHome, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
  }
  const captureStop = await capture.stop().catch(() => null);
  const errNotes = [...notes, String(error instanceof Error ? error.message : error)];
  if (captureStop) {
    errNotes.push(`networkCapture=${captureStop.reason}`);
    if (captureStop.path) {
      errNotes.push(`networkCapturePath=${captureStop.path}`);
      errNotes.push(`networkCaptureRows=${captureStop.rowCount}`);
    }
  }
  writeJourneyResult({
    journey: "j01",
    status: "J01_FAILED",
    results,
    providerMode,
    workspace,
    worktreePath,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes: errNotes,
  });
  process.exitCode = 1;
} finally {
  removeWorktree(workspace, worktreePath);
  cleanupLaunchHome(ctx.home);
}
