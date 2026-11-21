// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * F-16 A9 — minimal installed Preview / Browser surface smoke.
 * Opens the right-panel Browser/Preview chrome; does not navigate a URL or
 * exercise cookie-strip / partition hardening (Y-00 — still NOT_STARTED).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { isPreviewSurfaceVisible, openPreviewPanel, openSeededThread } from "./lib/fwb-steps.ts";
import {
  cleanupLaunchHome,
  closeInstalledApp,
  createLaunchContext,
  killStrayInstalledZain,
  launchInstalledApp,
  markStep,
  screenshot,
  writeJourneyResult,
} from "./lib/harness.ts";
import { DEFAULT_INSTALLED_EXE } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? "D:\\zain-build\\f16-a9-preview\\run1",
);
const workspace = values.workspace ?? "D:\\zain-build\\journey-j01-workspace";

if (!NodeFS.existsSync(workspace)) {
  throw new Error(
    `Usage: a9-preview.ts --workspace <git-repo> [--executable <Zain.exe>] [--artifacts-dir <dir>]\nWorkspace missing: ${workspace}`,
  );
}

const results: Record<string, StepStatus> = {
  launch: "FAIL",
  openThread: "FAIL",
  openPreview: "FAIL",
  previewChrome: "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "F-16 A9: minimal installed Preview/Browser surface open.",
  "PASS path: seeded thread + Preview chrome (URL bar / empty state / Browser tab) visible.",
  "Not claimed: load a URL, agent preview MCP, cookie strip / partition / eval outside Preview (Y-00).",
  "Y-00 remains NOT_STARTED — A9 surface smoke does not close browser hardening.",
];

NodeFS.mkdirSync(artifactsDir, { recursive: true });
killStrayInstalledZain(executable);

const ctx = createLaunchContext({
  executable,
  workspace,
  artifactsDir,
  providerMode: "none",
});

let app: Awaited<ReturnType<typeof launchInstalledApp>>["app"] | undefined;
let via = "none";

try {
  const launched = await launchInstalledApp(ctx);
  app = launched.app;
  const page = launched.page;
  markStep(results, "launch", "PASS");
  await screenshot(page, artifactsDir, "01-launch.png");

  await openSeededThread(page);
  markStep(results, "openThread", "PASS");
  await screenshot(page, artifactsDir, "02-thread.png");

  const opened = await openPreviewPanel(page);
  via = opened.via;
  notes.push(`Opened via: ${via}`);
  markStep(results, "openPreview", "PASS");
  await screenshot(page, artifactsDir, "03-preview-open.png");

  if (!(await isPreviewSurfaceVisible(page))) {
    throw new Error("Preview surface opened but chrome/empty-state not visible");
  }
  markStep(results, "previewChrome", "PASS");
  await screenshot(page, artifactsDir, "04-preview-chrome.png");

  const status = "A9_PREVIEW_PARTIAL_SURFACE_OPEN";
  notes.push(
    "PARTIAL: Preview/Browser panel reachable on installed build; Y-00 hardening + real navigation still open.",
  );
  writeJourneyResult({
    journey: "a9-preview",
    status,
    results,
    providerMode: "none",
    workspace,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  } satisfies JourneyResult);
  console.log(`JOURNEY_PREVIEW_VIA=${via}`);
  process.exitCode = 0;
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  notes.push(`FAIL: ${message}`);
  notes.push(`Last via attempt context: ${via}`);
  if (app) {
    try {
      const page = await app.firstWindow({ timeout: 5_000 });
      await screenshot(page, artifactsDir, "99-failure.png");
    } catch {
      // no window
    }
  }
  writeJourneyResult({
    journey: "a9-preview",
    status: "A9_PREVIEW_GAP",
    results,
    providerMode: "none",
    workspace,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  } satisfies JourneyResult);
  console.error(message);
  process.exitCode = 1;
} finally {
  await closeInstalledApp(app);
  cleanupLaunchHome(ctx.home);
  killStrayInstalledZain(executable);
}
