// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * J13 / GATE-J13 (Z-21): unclean desktop kill + relaunch restores fixture project/thread.
 * Gaps (mid-turn, supervised prompts, worktrees, checkpoint fsck) stay in Z21 evidence.
 * Note: j13-external-editor.ts is Z-13; this file owns UX/registry J13.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { openSeededThread } from "./lib/fwb-steps.ts";
import {
  THREAD_TITLE,
  cleanupLaunchHome,
  createLaunchContext,
  killInstalledAppUnclean,
  killStrayInstalledZain,
  launchInstalledApp,
  markStep,
  screenshot,
  writeJourneyResult,
} from "./lib/harness.ts";
import { DEFAULT_INSTALLED_EXE } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";

const PROJECT_TITLE = "Zain J13 Crash Restore";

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
  values["artifacts-dir"] ?? "D:\\zain-build\\journey-j13\\run1",
);
const workspace = NodePath.resolve(values.workspace ?? NodePath.join(artifactsDir, "workspace"));
const skipUi = values["skip-ui"] === true;

const results: Record<string, StepStatus> = {
  fixtureSeed: "FAIL",
  launch: skipUi ? "SKIP" : "FAIL",
  projectThreadVisible: skipUi ? "SKIP" : "FAIL",
  uncleanKill: skipUi ? "SKIP" : "FAIL",
  relaunch: skipUi ? "SKIP" : "FAIL",
  restoreProjectThread: skipUi ? "SKIP" : "FAIL",
  dbPersistence: "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "GATE-J13 / Z-21 increment 1: unclean desktop kill + relaunch restores fixture project/thread (donor statev2.sqlite).",
  "Full GATE-REC-01 (mid-turn kill, supervised prompts, checkpoint fsck) remains open.",
  "Sibling script j13-external-editor.ts is Z-13 only; this file owns UX J13 / GATE-J13.",
];

NodeFS.mkdirSync(artifactsDir, { recursive: true });
NodeFS.mkdirSync(workspace, { recursive: true });

function ensureGitWorkspace(root: string) {
  if (!NodeFS.existsSync(NodePath.join(root, ".git"))) {
    NodeChildProcess.execFileSync("git", ["init"], { cwd: root, stdio: "pipe" });
    NodeChildProcess.execFileSync("git", ["config", "user.email", "z21@zain.local"], {
      cwd: root,
      stdio: "pipe",
    });
    NodeChildProcess.execFileSync("git", ["config", "user.name", "Z-21"], {
      cwd: root,
      stdio: "pipe",
    });
    const readme = NodePath.join(root, "README.md");
    if (!NodeFS.existsSync(readme)) {
      NodeFS.writeFileSync(readme, "# Z-21 crash-recovery workspace\n", "utf8");
    }
    NodeChildProcess.execFileSync("git", ["add", "README.md"], { cwd: root, stdio: "pipe" });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "z21 seed"], {
      cwd: root,
      stdio: "pipe",
    });
  }
}

function assertDbHasProjectAndThread(dbPath: string, projectTitle: string) {
  if (!NodeFS.existsSync(dbPath)) {
    throw new Error(`state DB missing after kill/relaunch: ${dbPath}`);
  }
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const project = db
      .prepare(`SELECT project_id, title FROM projection_projects WHERE project_id = ? LIMIT 1`)
      .get("launch-check-project") as { project_id: string; title: string } | undefined;
    if (!project) throw new Error("projection_projects missing launch-check-project");
    if (project.title !== projectTitle) {
      throw new Error(`project title mismatch: ${project.title} !== ${projectTitle}`);
    }
    const thread = db
      .prepare(`SELECT thread_id, title FROM projection_threads WHERE thread_id = ? LIMIT 1`)
      .get("launch-check-thread") as { thread_id: string; title: string } | undefined;
    if (!thread) throw new Error("projection_threads missing launch-check-thread");
    if (thread.title !== THREAD_TITLE) {
      throw new Error(`thread title mismatch: ${thread.title}`);
    }
  } finally {
    db.close();
  }
}

ensureGitWorkspace(workspace);
markStep(results, "fixtureSeed", "PASS");

const ctx = createLaunchContext({
  executable,
  workspace,
  artifactsDir,
  providerMode: "none",
  projectTitle: PROJECT_TITLE,
});

let step = "seed";

try {
  if (skipUi) {
    notes.push("UI skipped (--skip-ui); DB seed + persistence check only.");
    assertDbHasProjectAndThread(ctx.targetDb, PROJECT_TITLE);
    markStep(results, "dbPersistence", "PASS");
  } else {
    step = "launch";
    const first = await launchInstalledApp(ctx);
    try {
      markStep(results, "launch", "PASS");
      step = "open seeded thread";
      await openSeededThread(first.page);
      await first.page.getByText(PROJECT_TITLE, { exact: false }).first().waitFor({
        timeout: 15_000,
      });
      markStep(results, "projectThreadVisible", "PASS");
      await screenshot(first.page, artifactsDir, "01-before-kill.png");
    } finally {
      step = "unclean kill";
      await killInstalledAppUnclean(first.app);
      // Sweep any backend/gpu orphans the tree kill missed before DB assert / relaunch.
      killStrayInstalledZain(executable);
      await new Promise((r) => setTimeout(r, 2000));
      markStep(results, "uncleanKill", "PASS");
    }

    step = "assert db after kill";
    assertDbHasProjectAndThread(ctx.targetDb, PROJECT_TITLE);
    markStep(results, "dbPersistence", "PASS");

    step = "relaunch";
    const second = await launchInstalledApp(ctx);
    try {
      markStep(results, "relaunch", "PASS");
      step = "restore project/thread";
      await openSeededThread(second.page);
      await second.page.getByText(PROJECT_TITLE, { exact: false }).first().waitFor({
        timeout: 15_000,
      });
      markStep(results, "restoreProjectThread", "PASS");
      await screenshot(second.page, artifactsDir, "02-after-relaunch.png");
    } catch (error) {
      await screenshot(second.page, artifactsDir, "02-after-relaunch-fail.png");
      throw error;
    } finally {
      await killInstalledAppUnclean(second.app);
    }
  }
} catch (error) {
  notes.push(`Failed at ${step}: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
} finally {
  killStrayInstalledZain(executable);
  cleanupLaunchHome(ctx.home);
}

const finishedAt = new Date().toISOString();
const failed = Object.values(results).some((s) => s === "FAIL");
const status = failed ? "J13_FAILED" : "J13_PASSED_INCREMENT1";

writeJourneyResult({
  journey: "j13",
  status,
  results,
  providerMode: "none",
  workspace,
  executable,
  artifactsDir,
  startedAt,
  finishedAt,
  notes,
} satisfies JourneyResult);

process.exitCode = failed ? 1 : 0;
