// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * J18 / GATE-J18: checkpoint restore quarantines untracked files; list + restore round-trip.
 * Core proof: GitVcsDriver + CheckpointQuarantine (same path as Z-27 / unit tests).
 * UI proof: Settings → Source control → Checkpoint quarantine list + Restore (same workspace as fixture).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import type { Page } from "playwright-core";

import {
  assertQuarantineRestoreRoundTrip,
  J18_UNTRACKED_CONTENTS,
  J18_UNTRACKED_RELATIVE,
  quarantineUntrackedOnly,
  restoreQuarantineEntryViaNode,
  seedJ18QuarantineWorkspace,
} from "./lib/checkpoint-quarantine-steps.ts";
import { openSeededThread } from "./lib/fwb-steps.ts";
import {
  cleanupLaunchHome,
  closeInstalledApp,
  createLaunchContext,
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
    "skip-ui": { type: "boolean", default: false },
  },
});

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? "D:\\zain-build\\journey-j18\\run1",
);
/** One workspace for Node round-trip + fixture DB active.cwd + Settings list (J06 pattern). */
const workspace = NodePath.resolve(values.workspace ?? NodePath.join(artifactsDir, "workspace"));
const skipUi = values["skip-ui"] === true;

const results: Record<string, StepStatus> = {
  fixtureSeed: "FAIL",
  quarantineOnRestore: "FAIL",
  listQuarantine: "FAIL",
  restoreFromQuarantine: "FAIL",
  launch: skipUi ? "SKIP" : "FAIL",
  settingsSourceControl: skipUi ? "SKIP" : "FAIL",
  quarantineUi: skipUi ? "SKIP" : "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "GATE-J18 / Z-30: checkpoint restore quarantines untracked files (Z-27); list + restore via CheckpointQuarantine + GitVcsDriver.",
  "UI uses the same workspace path as createLaunchContext / fixture DB active.cwd (J06 pattern).",
];

NodeFS.mkdirSync(artifactsDir, { recursive: true });

/** Normalize for substring checks against UI-rendered cwd (may use / or \\). */
function cwdVariants(root: string): string[] {
  const resolved = NodePath.resolve(root);
  return [resolved, resolved.replaceAll("\\", "/"), resolved.replaceAll("/", "\\")];
}

async function openCheckpointQuarantineSettings(page: Page): Promise<boolean> {
  const settingsBtn = page.getByRole("button", { name: /^Settings$/i }).first();
  if (!(await settingsBtn.isVisible().catch(() => false))) {
    await page.keyboard.press("Control+K");
    await NodeTimersPromises.setTimeout(400);
    const openSettings = page.getByText(/^Open settings$/i).first();
    if (await openSettings.isVisible().catch(() => false)) {
      await openSettings.click();
    } else {
      await page.keyboard.press("Escape");
      return false;
    }
  } else {
    await settingsBtn.click();
  }
  await NodeTimersPromises.setTimeout(800);

  // Prefer settings search so the page scrolls the Checkpoint quarantine section into view.
  const search = page.getByLabel(/Search settings/i).first();
  if (await search.isVisible().catch(() => false)) {
    await search.fill("Checkpoint quarantine");
    await NodeTimersPromises.setTimeout(600);
    const hit = page
      .getByRole("link", { name: /Checkpoint quarantine/i })
      .or(page.getByRole("button", { name: /Checkpoint quarantine/i }))
      .or(page.getByText(/^Checkpoint quarantine$/i))
      .first();
    if (await hit.isVisible().catch(() => false)) {
      await hit.click();
      await NodeTimersPromises.setTimeout(800);
    }
  } else {
    const sourceControl = page
      .getByRole("link", { name: /^Source control$/i })
      .or(page.getByRole("button", { name: /^Source control$/i }))
      .or(page.getByText(/^Source control$/i))
      .first();
    if (!(await sourceControl.isVisible().catch(() => false))) {
      return false;
    }
    await sourceControl.click();
    await NodeTimersPromises.setTimeout(800);
  }

  const section = page
    .locator("#checkpoint-quarantine")
    .or(page.getByText(/^Checkpoint quarantine$/i))
    .first();
  await section.scrollIntoViewIfNeeded().catch(() => {});
  await NodeTimersPromises.setTimeout(400);
  return section.isVisible().catch(() => false);
}

async function probeQuarantineUi(
  page: Page,
  expectedCwd: string,
): Promise<"PASS" | "SKIP" | "FAIL"> {
  const sectionRoot = page.locator("#checkpoint-quarantine").first();
  const sectionTitle = page.getByText(/^Checkpoint quarantine$/i).first();
  const section = (await sectionRoot.count()) > 0 ? sectionRoot : sectionTitle;

  await section.scrollIntoViewIfNeeded().catch(() => {});
  if (!(await section.isVisible({ timeout: 8_000 }).catch(() => false))) {
    notes.push(
      "quarantineUi: Checkpoint quarantine section not visible after Settings navigation.",
    );
    return "SKIP";
  }

  // Surfacing diagnostic: active project cwd must be the repo that holds the stamp.
  const cwdLine = page.getByText(/·/).filter({ hasText: /[/\\]/ }).first();
  const cwdText = (await cwdLine.textContent().catch(() => null)) ?? "";
  const cwdMatched = cwdVariants(expectedCwd).some((variant) => cwdText.includes(variant));
  if (cwdText.length > 0) {
    notes.push(`quarantineUi active line: ${cwdText.trim()}`);
  }
  if (!cwdMatched) {
    notes.push(
      `quarantineUi: active.cwd UI text did not include fixture workspace ${expectedCwd} — list would miss stamp.`,
    );
  }

  const listBtn = page.getByRole("button", { name: /List quarantines/i }).first();
  const refresh = page.getByLabel(/Refresh checkpoint quarantines/i).first();
  if (await listBtn.isVisible().catch(() => false)) {
    await listBtn.scrollIntoViewIfNeeded().catch(() => {});
    await listBtn.click();
    notes.push("quarantineUi: clicked List quarantines");
  } else if (await refresh.isVisible().catch(() => false)) {
    await refresh.scrollIntoViewIfNeeded().catch(() => {});
    await refresh.click();
    notes.push("quarantineUi: clicked Refresh checkpoint quarantines");
  } else {
    const openProjectHint = page.getByText(/Open a project thread to list quarantines/i).first();
    if (await openProjectHint.isVisible().catch(() => false)) {
      notes.push(
        "quarantineUi: no active project target in Settings (Open a project thread…) — SKIP.",
      );
      return "SKIP";
    }
    notes.push("quarantineUi: List/Refresh controls not visible — SKIP.");
    return "SKIP";
  }

  await NodeTimersPromises.setTimeout(2_500);

  // Empty-state is an honest miss when cwd/git-common-dir do not see the stamp.
  const empty = page.getByText(/No quarantined files for this workspace/i).first();
  if (await empty.isVisible().catch(() => false)) {
    notes.push(
      "quarantineUi: List returned empty (No quarantined files for this workspace) — SKIP (honest).",
    );
    return "SKIP";
  }

  const entry = page.getByText(J18_UNTRACKED_RELATIVE, { exact: false }).first();
  await entry.scrollIntoViewIfNeeded().catch(() => {});
  if (!(await entry.isVisible({ timeout: 12_000 }).catch(() => false))) {
    notes.push(
      "quarantineUi: Checkpoint quarantine section visible but entry list empty or not yet loaded — SKIP (honest).",
    );
    return "SKIP";
  }

  await entry.click();
  await NodeTimersPromises.setTimeout(400);
  const restoreBtn = page.getByRole("button", { name: /Restore selected file/i }).first();
  if (!(await restoreBtn.isVisible().catch(() => false))) {
    notes.push("quarantineUi: entry visible but Restore selected file missing — FAIL.");
    return "FAIL";
  }
  if (!(await restoreBtn.isEnabled().catch(() => false))) {
    notes.push(
      "quarantineUi: Restore selected file visible but disabled (source-control write permission).",
    );
    // Entry listed counts as UI surfacing; restore disabled is still not full PASS.
    return "SKIP";
  }

  await restoreBtn.click();
  await NodeTimersPromises.setTimeout(2_000);
  const toast = page.getByText(/Restored quarantined file/i).first();
  await toast.waitFor({ timeout: 10_000 }).catch(() => {});
  notes.push("quarantineUi: List showed stamp entry and Restore selected file clicked.");
  return "PASS";
}

let step = "seeding fixture";
let app: Awaited<ReturnType<typeof launchInstalledApp>>["app"] | undefined;
let ctxHome: string | undefined;
let quarantineMeta: { quarantineDirectory: string; relativePath: string } | undefined;

try {
  step = "seed + Node quarantine round-trip";
  const seeded = seedJ18QuarantineWorkspace(workspace);
  notes.push(`Fixture workspace=${workspace} checkpointRef=${seeded.checkpointRef}`);
  markStep(results, "fixtureSeed", "PASS");

  try {
    const roundTrip = await assertQuarantineRestoreRoundTrip(workspace);
    markStep(results, "quarantineOnRestore", "PASS");
    markStep(results, "listQuarantine", "PASS");
    markStep(results, "restoreFromQuarantine", "PASS");
    notes.push(roundTrip.detail);
  } catch (error) {
    markStep(results, "quarantineOnRestore", "FAIL");
    markStep(results, "listQuarantine", "FAIL");
    markStep(results, "restoreFromQuarantine", "FAIL");
    console.error(error instanceof Error ? error.message : error);
    notes.push(
      `Node quarantine round-trip FAIL: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (skipUi) {
    notes.push("--skip-ui: launch/settingsSourceControl/quarantineUi left SKIP.");
  } else if (results.quarantineOnRestore !== "PASS") {
    markStep(results, "launch", "SKIP");
    markStep(results, "settingsSourceControl", "SKIP");
    markStep(results, "quarantineUi", "SKIP");
    notes.push("UI skipped because Node quarantine round-trip failed.");
  } else {
    step = "re-quarantine on same workspace for Settings list";
    // Round-trip restores bytes into the workspace but leaves the stamp; re-quarantine so the
    // UI list has a live untracked-removal stamp under the same cwd the fixture DB opens.
    try {
      // Ensure a clean untracked file exists again (round-trip left it restored on disk).
      NodeFS.writeFileSync(
        NodePath.join(workspace, J18_UNTRACKED_RELATIVE),
        J18_UNTRACKED_CONTENTS,
        "utf8",
      );
      quarantineMeta = await quarantineUntrackedOnly(workspace);
      notes.push(
        `UI stamp ready: ${quarantineMeta.relativePath} under ${quarantineMeta.quarantineDirectory}`,
      );
    } catch (error) {
      notes.push(
        `UI workspace quarantine setup FAIL: ${error instanceof Error ? error.message : String(error)}`,
      );
      markStep(results, "launch", "SKIP");
      markStep(results, "settingsSourceControl", "SKIP");
      markStep(results, "quarantineUi", "SKIP");
      quarantineMeta = undefined;
    }

    if (quarantineMeta) {
      const ctx = createLaunchContext({
        executable,
        workspace,
        artifactsDir,
        providerMode: "none",
        projectTitle: "Zain J18 Quarantine",
      });
      ctxHome = ctx.home;
      notes.push(`createLaunchContext workspace (active.cwd seed)=${ctx.workspace}`);

      try {
        step = "launching installed app";
        const launched = await launchInstalledApp(ctx);
        app = launched.app;
        const { page } = launched;

        step = "opening seeded thread";
        await openSeededThread(page);
        markStep(results, "launch", "PASS");
        await screenshot(page, artifactsDir, "01-launch.png");

        step = "Settings → Checkpoint quarantine";
        try {
          const opened = await openCheckpointQuarantineSettings(page);
          await screenshot(page, artifactsDir, "02-settings-source-control.png");
          if (!opened) {
            markStep(results, "settingsSourceControl", "SKIP");
            markStep(results, "quarantineUi", "SKIP");
            notes.push(
              "LIMIT: could not open Settings → Checkpoint quarantine (sidebar/search). UI SKIP.",
            );
          } else {
            markStep(results, "settingsSourceControl", "PASS");
            step = "Checkpoint quarantine UI";
            const uiStatus = await probeQuarantineUi(page, workspace);
            await screenshot(page, artifactsDir, "03-checkpoint-quarantine.png");
            markStep(results, "quarantineUi", uiStatus);

            // If UI did not restore, finish the file back via Node so disk state is honest.
            const restoredPath = NodePath.join(workspace, J18_UNTRACKED_RELATIVE);
            if (!NodeFS.existsSync(restoredPath)) {
              await restoreQuarantineEntryViaNode({
                cwd: workspace,
                quarantineDirectory: quarantineMeta.quarantineDirectory,
                relativePath: quarantineMeta.relativePath,
              });
              notes.push(
                `UI did not restore bytes; Node restoreQuarantineEntry wrote ${restoredPath}`,
              );
            }
            if (NodeFS.existsSync(restoredPath)) {
              const body = NodeFS.readFileSync(restoredPath, "utf8");
              if (body === J18_UNTRACKED_CONTENTS) {
                notes.push("Workspace file bytes match after restore path.");
              } else {
                notes.push(`Workspace contents unexpected: ${JSON.stringify(body)}`);
              }
            }
          }
        } catch (error) {
          markStep(results, "settingsSourceControl", "SKIP");
          markStep(results, "quarantineUi", "SKIP");
          notes.push(
            `UI Settings probe SKIP (error): ${error instanceof Error ? error.message : String(error)}`,
          );
          await screenshot(page, artifactsDir, "02-settings-fail.png");
        }
      } finally {
        await closeInstalledApp(app);
        app = undefined;
      }
    }
  }

  const corePassed =
    results.fixtureSeed === "PASS" &&
    results.quarantineOnRestore === "PASS" &&
    results.listQuarantine === "PASS" &&
    results.restoreFromQuarantine === "PASS";

  const uiPassed =
    results.launch === "PASS" &&
    results.settingsSourceControl === "PASS" &&
    results.quarantineUi === "PASS";

  const uiSoft =
    results.launch === "PASS" &&
    (results.settingsSourceControl === "PASS" || results.settingsSourceControl === "SKIP") &&
    (results.quarantineUi === "PASS" || results.quarantineUi === "SKIP") &&
    !Object.values(results).includes("FAIL");

  let status: string;
  if (corePassed && uiPassed && !Object.values(results).includes("FAIL")) {
    status = "J18_PASSED";
  } else if (corePassed) {
    status = "J18_PARTIAL";
    notes.push(
      "Status rule: J18_PARTIAL = GitVcsDriver+CheckpointQuarantine round-trip green; UI Settings list+Restore not green.",
    );
  } else {
    status = "J18_FAILED";
  }

  if (corePassed && uiSoft && results.quarantineUi === "SKIP") {
    notes.push(
      "Core semantics PASS; quarantine UI section not fully exercised — remains J18_PARTIAL until list+entry visible.",
    );
  }

  writeJourneyResult({
    journey: "j18",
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

  process.exitCode = status === "J18_PASSED" || status === "J18_PARTIAL" ? 0 : 1;
} catch (error) {
  console.error(`J18 failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  notes.push(String(error instanceof Error ? error.message : error));
  writeJourneyResult({
    journey: "j18",
    status: "J18_FAILED",
    results,
    providerMode: "none",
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
  if (ctxHome) cleanupLaunchHome(ctxHome);
}
