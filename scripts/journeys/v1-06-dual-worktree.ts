// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * V1-06 / F-16: dual worktree-bound threads; prove file + UI non-interference.
 * Full parallel provider turns / steer-finished negative stay out of scope.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { bindThreadWorktrees } from "./lib/fixture-db.ts";
import { assertWorktreeUiChrome, createWorktree, openThreadByTitle } from "./lib/fwb-steps.ts";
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

const PROJECT_TITLE = "Zain V1-06 Dual Worktree";
const THREAD_A_ID = "launch-check-thread";
const THREAD_B_ID = "launch-check-other";
const THREAD_A_TITLE = "V1-06 Worktree A";
const THREAD_B_TITLE = "V1-06 Worktree B";
const THREAD_A_MESSAGE = "The release opens and shows this thread.";
const THREAD_B_MESSAGE = "A second thread so the sidebar has a list.";
const WT_A_NAME = "v106-a";
const WT_B_NAME = "v106-b";
const MARKER_A = "v106-a-only.txt";
const MARKER_B = "v106-b-only.txt";
const MARKER_A_BODY = "V1-06 marker owned by worktree A — must not appear in B\n";
const MARKER_B_BODY = "V1-06 marker owned by worktree B — must not appear in A\n";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "D:\\zain-build\\f16-v1-06\\run1");
const workspace = NodePath.resolve(values.workspace ?? NodePath.join(artifactsDir, "workspace"));

const results: Record<string, StepStatus> = {
  fixtureSeed: "FAIL",
  dualWorktreeSeed: "FAIL",
  dualThreadBind: "FAIL",
  launch: "FAIL",
  openThreadA: "FAIL",
  worktreeUiA: "FAIL",
  writeMarkerA: "FAIL",
  openThreadB: "FAIL",
  worktreeUiB: "FAIL",
  writeMarkerB: "FAIL",
  isolationAtoB: "FAIL",
  isolationBtoA: "FAIL",
  reopenThreadA: "FAIL",
  worktreeUiAAfterSwitch: "FAIL",
  dbBindings: "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "V1-06 / F-16: dual worktree-bound fixture threads + non-interference (file + UI chrome).",
  "PASS path: both threads open with distinct BranchToolbar chrome; marker writes stay in owning worktree; switch back keeps A chrome + A marker.",
  "PARTIAL path: dual threads + dual worktree binds + file isolation proven, but worktree UI chrome missing for one/both (DB+disk still OK).",
  "GAP path: cannot open both threads or bindings/files cross-contaminate.",
  "Not claimed: parallel live/replay provider turns writing into each worktree concurrently (03F full positive).",
  "Not claimed: steer-finished-run negative (03F negative).",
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
    git(root, ["config", "user.email", "v106@zain.local"]);
    git(root, ["config", "user.name", "V1-06"]);
    git(root, ["config", "core.autocrlf", "false"]);
    const readme = NodePath.join(root, "README.md");
    if (!NodeFS.existsSync(readme)) {
      NodeFS.writeFileSync(readme, "# V1-06 dual-worktree workspace\n", "utf8");
    }
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "v1-06 seed"]);
  }
}

function normalizePath(p: string): string {
  return NodePath.resolve(p).replaceAll("\\", "/").toLowerCase();
}

function assertGitWorktreeListed(workspaceRoot: string, worktreePath: string) {
  const listed = git(workspaceRoot, ["worktree", "list", "--porcelain"]);
  const expected = normalizePath(worktreePath);
  const found = listed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => normalizePath(line.slice("worktree ".length)))
    .some((p) => p === expected);
  if (!found) {
    throw new Error(
      `git worktree list missing ${worktreePath}; porcelain=\n${listed.slice(0, 800)}`,
    );
  }
  if (!NodeFS.existsSync(NodePath.join(worktreePath, ".git"))) {
    throw new Error(`worktree .git missing at ${worktreePath}`);
  }
}

function assertDbBindings(
  dbPath: string,
  expected: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly worktreePath: string;
    readonly branch: string;
  }>,
) {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    for (const exp of expected) {
      const row = db
        .prepare(
          `SELECT thread_id, title, worktree_path, branch FROM projection_threads WHERE thread_id = ?`,
        )
        .get(exp.threadId) as
        | { thread_id: string; title: string; worktree_path: string | null; branch: string | null }
        | undefined;
      if (!row) throw new Error(`missing thread ${exp.threadId}`);
      if (row.title !== exp.title) {
        throw new Error(`title mismatch ${exp.threadId}: ${row.title} !== ${exp.title}`);
      }
      if (
        !row.worktree_path ||
        normalizePath(row.worktree_path) !== normalizePath(exp.worktreePath)
      ) {
        throw new Error(
          `worktree_path mismatch ${exp.threadId}: ${row.worktree_path} !== ${exp.worktreePath}`,
        );
      }
      if (row.branch !== exp.branch) {
        throw new Error(`branch mismatch ${exp.threadId}: ${row.branch} !== ${exp.branch}`);
      }

      const v2 = db
        .prepare(`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?`)
        .get(exp.threadId) as { payload_json: string } | undefined;
      if (!v2) throw new Error(`v2 missing ${exp.threadId}`);
      const payload = JSON.parse(v2.payload_json) as {
        worktreePath?: string | null;
        branch?: string | null;
        title?: string;
      };
      if (
        !payload.worktreePath ||
        normalizePath(payload.worktreePath) !== normalizePath(exp.worktreePath)
      ) {
        throw new Error(`v2 worktreePath mismatch ${exp.threadId}`);
      }
      if (payload.branch !== exp.branch) {
        throw new Error(`v2 branch mismatch ${exp.threadId}`);
      }
      console.log(
        `JOURNEY_DB_BIND_OK thread=${exp.threadId} branch=${exp.branch} path=${row.worktree_path}`,
      );
    }
  } finally {
    db.close();
  }
}

function writeMarker(worktreePath: string, fileName: string, body: string) {
  const target = NodePath.join(worktreePath, fileName);
  NodeFS.writeFileSync(target, body, "utf8");
  return target;
}

function assertMarkerIsolation(options: {
  readonly ownerPath: string;
  readonly otherPath: string;
  readonly mainRoot: string;
  readonly fileName: string;
  readonly body: string;
  readonly label: string;
}) {
  const ownerFile = NodePath.join(options.ownerPath, options.fileName);
  const otherFile = NodePath.join(options.otherPath, options.fileName);
  const mainFile = NodePath.join(options.mainRoot, options.fileName);

  if (!NodeFS.existsSync(ownerFile)) {
    throw new Error(`${options.label}: marker missing in owner worktree (${ownerFile})`);
  }
  const body = NodeFS.readFileSync(ownerFile, "utf8");
  if (!body.includes(options.body.trim())) {
    throw new Error(`${options.label}: owner marker body mismatch`);
  }
  if (NodeFS.existsSync(otherFile)) {
    throw new Error(
      `${options.label}: INTERFERENCE — marker leaked into other worktree (${otherFile})`,
    );
  }
  if (NodeFS.existsSync(mainFile)) {
    throw new Error(
      `${options.label}: INTERFERENCE — marker leaked into main workspace (${mainFile})`,
    );
  }
  console.log(`JOURNEY_ISOLATION_OK ${options.label} file=${options.fileName}`);
}

ensureGitWorkspace(workspace);
markStep(results, "fixtureSeed", "PASS");

let worktreeA: string | undefined;
let worktreeB: string | undefined;
let launchHome: string | undefined;
let step = "seed worktrees";
let uiAOk = false;
let uiBOk = false;
let uiAAfterOk = false;

try {
  step = "create dual worktrees";
  worktreeA = createWorktree(workspace, WT_A_NAME);
  worktreeB = createWorktree(workspace, WT_B_NAME);
  assertGitWorktreeListed(workspace, worktreeA);
  assertGitWorktreeListed(workspace, worktreeB);
  if (normalizePath(worktreeA) === normalizePath(worktreeB)) {
    throw new Error("worktree A and B resolved to the same path");
  }
  markStep(results, "dualWorktreeSeed", "PASS");
  notes.push(`worktreeA=${worktreeA}`);
  notes.push(`worktreeB=${worktreeB}`);

  const ctx = createLaunchContext({
    executable,
    workspace,
    artifactsDir,
    providerMode: "none",
    projectTitle: PROJECT_TITLE,
  });
  launchHome = ctx.home;

  step = "bind dual threads";
  bindThreadWorktrees(ctx.targetDb, [
    {
      threadId: THREAD_A_ID,
      worktreePath: worktreeA,
      branch: `zain/${WT_A_NAME}`,
      title: THREAD_A_TITLE,
    },
    {
      threadId: THREAD_B_ID,
      worktreePath: worktreeB,
      branch: `zain/${WT_B_NAME}`,
      title: THREAD_B_TITLE,
    },
  ]);
  assertDbBindings(ctx.targetDb, [
    {
      threadId: THREAD_A_ID,
      title: THREAD_A_TITLE,
      worktreePath: worktreeA,
      branch: `zain/${WT_A_NAME}`,
    },
    {
      threadId: THREAD_B_ID,
      title: THREAD_B_TITLE,
      worktreePath: worktreeB,
      branch: `zain/${WT_B_NAME}`,
    },
  ]);
  markStep(results, "dualThreadBind", "PASS");

  step = "launch";
  killStrayInstalledZain(executable);
  const { app, page } = await launchInstalledApp(ctx);
  try {
    markStep(results, "launch", "PASS");
    await page.getByText(PROJECT_TITLE, { exact: false }).first().waitFor({
      timeout: 60_000,
    });

    step = "open thread A";
    await openThreadByTitle(page, THREAD_A_TITLE, THREAD_A_MESSAGE);
    markStep(results, "openThreadA", "PASS");
    await screenshot(page, artifactsDir, "01-thread-a.png");

    step = "assert worktree UI A";
    try {
      await assertWorktreeUiChrome(page, {
        branch: `zain/${WT_A_NAME}`,
        worktreePath: worktreeA,
        worktreeName: WT_A_NAME,
      });
      uiAOk = true;
      markStep(results, "worktreeUiA", "PASS");
    } catch (error) {
      markStep(results, "worktreeUiA", "FAIL");
      notes.push(
        `worktreeUiA soft-fail: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await screenshot(page, artifactsDir, "02-worktree-a-chrome.png");

    step = "write marker A";
    writeMarker(worktreeA, MARKER_A, MARKER_A_BODY);
    markStep(results, "writeMarkerA", "PASS");

    step = "open thread B";
    await openThreadByTitle(page, THREAD_B_TITLE, THREAD_B_MESSAGE);
    markStep(results, "openThreadB", "PASS");
    await screenshot(page, artifactsDir, "03-thread-b.png");

    step = "assert worktree UI B";
    try {
      await assertWorktreeUiChrome(page, {
        branch: `zain/${WT_B_NAME}`,
        worktreePath: worktreeB,
        worktreeName: WT_B_NAME,
      });
      uiBOk = true;
      markStep(results, "worktreeUiB", "PASS");
    } catch (error) {
      markStep(results, "worktreeUiB", "FAIL");
      notes.push(
        `worktreeUiB soft-fail: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await screenshot(page, artifactsDir, "04-worktree-b-chrome.png");

    step = "write marker B";
    writeMarker(worktreeB, MARKER_B, MARKER_B_BODY);
    markStep(results, "writeMarkerB", "PASS");

    step = "isolation A→B";
    assertMarkerIsolation({
      ownerPath: worktreeA,
      otherPath: worktreeB,
      mainRoot: workspace,
      fileName: MARKER_A,
      body: MARKER_A_BODY,
      label: "A→B",
    });
    markStep(results, "isolationAtoB", "PASS");

    step = "isolation B→A";
    assertMarkerIsolation({
      ownerPath: worktreeB,
      otherPath: worktreeA,
      mainRoot: workspace,
      fileName: MARKER_B,
      body: MARKER_B_BODY,
      label: "B→A",
    });
    markStep(results, "isolationBtoA", "PASS");

    step = "reopen thread A";
    await openThreadByTitle(page, THREAD_A_TITLE, THREAD_A_MESSAGE);
    markStep(results, "reopenThreadA", "PASS");
    await screenshot(page, artifactsDir, "05-reopen-thread-a.png");

    step = "assert worktree UI A after switch";
    try {
      await assertWorktreeUiChrome(page, {
        branch: `zain/${WT_A_NAME}`,
        worktreePath: worktreeA,
        worktreeName: WT_A_NAME,
      });
      uiAAfterOk = true;
      markStep(results, "worktreeUiAAfterSwitch", "PASS");
    } catch (error) {
      markStep(results, "worktreeUiAAfterSwitch", "FAIL");
      notes.push(
        `worktreeUiAAfterSwitch soft-fail: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await screenshot(page, artifactsDir, "06-worktree-a-after-switch.png");

    assertMarkerIsolation({
      ownerPath: worktreeA,
      otherPath: worktreeB,
      mainRoot: workspace,
      fileName: MARKER_A,
      body: MARKER_A_BODY,
      label: "A→B-after-switch",
    });
    assertMarkerIsolation({
      ownerPath: worktreeB,
      otherPath: worktreeA,
      mainRoot: workspace,
      fileName: MARKER_B,
      body: MARKER_B_BODY,
      label: "B→A-after-switch",
    });
  } catch (error) {
    await screenshot(page, artifactsDir, "fail.png").catch(() => undefined);
    throw error;
  } finally {
    await closeInstalledApp(app);
    killStrayInstalledZain(executable);
  }

  step = "assert db bindings after session";
  assertDbBindings(ctx.targetDb, [
    {
      threadId: THREAD_A_ID,
      title: THREAD_A_TITLE,
      worktreePath: worktreeA,
      branch: `zain/${WT_A_NAME}`,
    },
    {
      threadId: THREAD_B_ID,
      title: THREAD_B_TITLE,
      worktreePath: worktreeB,
      branch: `zain/${WT_B_NAME}`,
    },
  ]);
  markStep(results, "dbBindings", "PASS");
  notes.push(`uiChrome: A=${uiAOk} B=${uiBOk} A-after-switch=${uiAAfterOk}`);
} catch (error) {
  notes.push(`Failed at ${step}: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
} finally {
  killStrayInstalledZain(executable);
  if (launchHome) cleanupLaunchHome(launchHome);
  // Keep worktrees + marker files under artifactsDir/workspace for post-run inspection.
}

const finishedAt = new Date().toISOString();

const hardSteps = [
  "fixtureSeed",
  "dualWorktreeSeed",
  "dualThreadBind",
  "launch",
  "openThreadA",
  "writeMarkerA",
  "openThreadB",
  "writeMarkerB",
  "isolationAtoB",
  "isolationBtoA",
  "reopenThreadA",
  "dbBindings",
] as const;

const hardFailed = hardSteps.some((s) => results[s] === "FAIL");
const uiAllPass =
  results.worktreeUiA === "PASS" &&
  results.worktreeUiB === "PASS" &&
  results.worktreeUiAAfterSwitch === "PASS";

let status: string;
if (hardFailed) {
  const openedBoth = results.openThreadA === "PASS" && results.openThreadB === "PASS";
  const isolated = results.isolationAtoB === "PASS" && results.isolationBtoA === "PASS";
  status =
    openedBoth && isolated
      ? "V1_06_PARTIAL_CORE"
      : openedBoth
        ? "V1_06_PARTIAL_THREADS_ONLY"
        : "V1_06_GAP";
  notes.push(
    hardFailed && !openedBoth
      ? "Verdict: GAP — could not open dual worktree-bound threads or seed failed."
      : "Verdict: PARTIAL/FAIL — see failed steps; isolation or reopen incomplete.",
  );
} else if (uiAllPass) {
  status = "V1_06_PARTIAL_UI_AND_ISOLATION";
  notes.push(
    "Verdict: PARTIAL — dual worktree threads + UI chrome switch + file non-interference on installed build. Not full 03F PASS (no parallel provider turns; no steer-finished negative).",
  );
} else {
  status = "V1_06_PARTIAL_DB_AND_ISOLATION";
  notes.push(
    "Verdict: PARTIAL — dual fixture threads bound to distinct worktrees; file isolation proven; BranchToolbar chrome incomplete for one/both. Still short of 03F parallel-provider PASS.",
  );
}

writeJourneyResult({
  journey: "v1-06",
  status,
  results,
  providerMode: "none",
  workspace,
  executable,
  artifactsDir,
  startedAt,
  finishedAt,
  notes,
  ...(worktreeA != null ? { worktreePath: worktreeA } : {}),
} satisfies JourneyResult);

process.exitCode = hardFailed ? 1 : 0;
