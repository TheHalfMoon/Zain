// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * V1-01 / F-16: Showcase ACP plan chrome → unclean kill → relaunch.
 * Assert plan visible before kill; after relaunch plan persists or Stopped/cancelled (not continue-in-flight).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import {
  assertComposerReady,
  assertPlanOrInterruptedAfterResume,
  assertShowcasePlanVisible,
  openSeededThread,
  startReplayShowcaseUntilPlan,
} from "./lib/fwb-steps.ts";
import {
  THREAD_TITLE,
  cleanupLaunchHome,
  createLaunchContext,
  killInstalledAppUnclean,
  killStrayInstalledZain,
  launchInstalledApp,
  markStep,
  parseProviderMode,
  screenshot,
  writeJourneyResult,
} from "./lib/harness.ts";
import { DEFAULT_INSTALLED_EXE } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";

const PROJECT_TITLE = "Zain V1-01 Plan Resume";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
    replay: { type: "boolean", default: true },
    live: { type: "boolean", default: false },
  },
});

const providerMode = parseProviderMode({
  replay: values.live === true ? false : values.replay !== false,
  live: values.live === true,
});
if (providerMode !== "replay") {
  throw new Error("V1-01 plan-resume journey requires --replay (Showcase ACP plan stream)");
}

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "D:\\zain-build\\f16-v1-01\\run1");
const workspace = NodePath.resolve(values.workspace ?? NodePath.join(artifactsDir, "workspace"));

const results: Record<string, StepStatus> = {
  fixtureSeed: "FAIL",
  launch: "FAIL",
  projectThreadVisible: "FAIL",
  planVisibleBeforeKill: "FAIL",
  uncleanKill: "FAIL",
  dbPersistence: "FAIL",
  runTerminalized: "FAIL",
  relaunch: "FAIL",
  restoreProjectThread: "FAIL",
  planOrInterruptedAfterRelaunch: "FAIL",
  threadReopenable: "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "V1-01 / F-16: composer → Showcase ACP plan (todo_list) → unclean kill → relaunch.",
  "PASS path: plan chrome visible before kill; after relaunch plan still visible (true plan resume UI).",
  "PARTIAL path: plan visible before kill; after relaunch run marked Stopped/cancelled (Z-21 recovery) — not 03F continue-in-flight.",
  "GAP path: no plan chrome observed (would fall back to Z-21 thread resume only).",
];

NodeFS.mkdirSync(artifactsDir, { recursive: true });
NodeFS.mkdirSync(workspace, { recursive: true });

function git(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function ensureGitWorkspace(root: string) {
  if (!NodeFS.existsSync(NodePath.join(root, ".git"))) {
    git(root, ["init"]);
    git(root, ["config", "user.email", "v101@zain.local"]);
    git(root, ["config", "user.name", "V1-01"]);
    git(root, ["config", "core.autocrlf", "false"]);
    const readme = NodePath.join(root, "README.md");
    if (!NodeFS.existsSync(readme)) {
      NodeFS.writeFileSync(readme, "# V1-01 plan-resume workspace\n", "utf8");
    }
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "v1-01 seed"]);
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

/** After startup recovery, fixture-thread runs must be terminal (cancelled preferred). */
function assertRunsTerminalized(dbPath: string): { cancelled: number; total: number } {
  if (!NodeFS.existsSync(dbPath)) {
    throw new Error(`state DB missing for run terminalize assert: ${dbPath}`);
  }
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const runs = db
      .prepare(
        `SELECT run_id, status, completed_at
         FROM orchestration_v2_projection_runs
         WHERE thread_id = ?
         ORDER BY ordinal ASC`,
      )
      .all("launch-check-thread") as Array<{
      run_id: string;
      status: string;
      completed_at: string | null;
    }>;

    console.log(`JOURNEY_RUNS_COUNT=${runs.length}`);
    for (const run of runs) {
      console.log(
        `JOURNEY_RUN id=${run.run_id} status=${run.status} completed=${run.completed_at ?? "null"}`,
      );
    }
    if (runs.length === 0) {
      throw new Error(
        "expected at least one orchestration_v2_projection_runs row after plan stream",
      );
    }

    const nonTerminal = runs.filter((run) =>
      ["pending", "running", "waiting", "active"].includes(run.status),
    );
    if (nonTerminal.length > 0) {
      throw new Error(
        `nonterminal runs after recovery: ${nonTerminal.map((r) => `${r.run_id}:${r.status}`).join(", ")}`,
      );
    }

    const cancelled = runs.filter(
      (run) => run.status === "cancelled" || run.status === "interrupted",
    ).length;
    return { cancelled, total: runs.length };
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
  providerMode,
  projectTitle: PROJECT_TITLE,
});

let step = "seed";
let resumeVia: "plan" | "interrupted" | null = null;

try {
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
    await screenshot(first.page, artifactsDir, "01-thread.png");

    step = "showcase until plan visible";
    const planBefore = await startReplayShowcaseUntilPlan(first.page);
    // Re-assert hard (start already waits) so the step is explicit in results.
    await assertShowcasePlanVisible(first.page);
    markStep(results, "planVisibleBeforeKill", "PASS");
    notes.push(`planVisibleBeforeKill: ${planBefore}`);
    await screenshot(first.page, artifactsDir, "02-plan-before-kill.png");
    // Brief settle so projection/events flush before unclean kill.
    await new Promise((r) => setTimeout(r, 800));
  } finally {
    step = "unclean kill";
    await killInstalledAppUnclean(first.app);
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
    await new Promise((r) => setTimeout(r, 5000));
    await screenshot(second.page, artifactsDir, "03-relaunch-settle.png");

    step = "restore project/thread";
    await second.page
      .getByText(PROJECT_TITLE, { exact: false })
      .first()
      .waitFor({ timeout: 60_000 })
      .catch(() => undefined);
    await openSeededThread(second.page);
    await second.page.getByText(PROJECT_TITLE, { exact: false }).first().waitFor({
      timeout: 15_000,
    });
    markStep(results, "restoreProjectThread", "PASS");
    await screenshot(second.page, artifactsDir, "04-after-relaunch.png");

    step = "assert plan or interrupted";
    const after = await assertPlanOrInterruptedAfterResume(second.page);
    resumeVia = after.via;
    markStep(results, "planOrInterruptedAfterRelaunch", "PASS");
    notes.push(`planOrInterruptedAfterRelaunch: via=${after.via} detail=${after.detail}`);
    await screenshot(second.page, artifactsDir, "05-plan-or-interrupted.png");

    step = "assert composer ready";
    await assertComposerReady(second.page);
    markStep(results, "threadReopenable", "PASS");
    await screenshot(second.page, artifactsDir, "06-composer-ready.png");
  } catch (error) {
    await screenshot(second.page, artifactsDir, "04-after-relaunch-fail.png");
    throw error;
  } finally {
    await killInstalledAppUnclean(second.app);
    killStrayInstalledZain(executable);
    await new Promise((r) => setTimeout(r, 1500));
  }

  step = "assert runs terminalized";
  const terminal = assertRunsTerminalized(ctx.targetDb);
  markStep(results, "runTerminalized", "PASS");
  notes.push(
    `runTerminalized: cancelledOrInterrupted=${terminal.cancelled}/${terminal.total} (donor startup recovery).`,
  );
} catch (error) {
  notes.push(`Failed at ${step}: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
} finally {
  killStrayInstalledZain(executable);
  cleanupLaunchHome(ctx.home);
}

const finishedAt = new Date().toISOString();
const failed = Object.values(results).some((s) => s === "FAIL");
const planBeforeOk = results.planVisibleBeforeKill === "PASS";

let status: string;
if (failed) {
  status = planBeforeOk ? "V1_01_FAILED" : "V1_01_GAP_NO_PLAN_UI";
} else if (resumeVia === "plan") {
  // Plan chrome survived relaunch — closest to 03F resume; run still terminalized by recovery.
  status = "V1_01_PARTIAL_PLAN_PERSISTED";
  notes.push(
    "Verdict: PARTIAL — visible plan before+after relaunch; in-flight run still terminalized (not continued).",
  );
} else if (resumeVia === "interrupted") {
  status = "V1_01_PARTIAL_INTERRUPTED";
  notes.push(
    "Verdict: PARTIAL — composer→visible plan proven; resume = honest Stopped/cancelled (Z-21), not continue-in-flight.",
  );
} else {
  status = "V1_01_PASSED_CORE";
}

writeJourneyResult({
  journey: "v1-01",
  status,
  results,
  providerMode,
  workspace,
  executable,
  artifactsDir,
  startedAt,
  finishedAt,
  notes,
} satisfies JourneyResult);

process.exitCode = failed ? 1 : 0;
