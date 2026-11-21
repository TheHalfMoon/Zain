// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * V1-06 / F-16: dual worktree-bound threads; prove file + UI non-interference.
 *
 * Default: fixture threads + journey-scoped marker writes + UI chrome (PARTIAL path).
 * --concurrent-replay: overlapping Multi-file writes replay turns into each worktree
 * (positive isolation toward 03F PASS). Steer-finished negative stays out of scope.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { bindThreadWorktrees } from "./lib/fixture-db.ts";
import {
  assertWorktreeUiChrome,
  awaitReplayMultiFileWritesComplete,
  createWorktree,
  openThreadByTitle,
  startReplayMultiFileWritesUntilEarly,
  tickReplayMultiFileWritesDisk,
} from "./lib/fwb-steps.ts";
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
import { FILE_B_AFTER, seedZ31CleanFilesInto } from "./lib/z31-fixture.ts";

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
const PROVIDER_MARKER_FILES = ["a.txt", "b.txt", "c.txt"] as const;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
    "concurrent-replay": { type: "boolean", default: false },
  },
});

const concurrentReplay = values["concurrent-replay"] === true;
const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ??
    (concurrentReplay
      ? "D:\\zain-build\\f16-v1-06\\concurrent1"
      : "D:\\zain-build\\f16-v1-06\\run1"),
);
const workspace = NodePath.resolve(values.workspace ?? NodePath.join(artifactsDir, "workspace"));
const providerMode = concurrentReplay ? "replay" : "none";

const results: Record<string, StepStatus> = {
  fixtureSeed: "FAIL",
  dualWorktreeSeed: "FAIL",
  dualThreadBind: "FAIL",
  launch: "FAIL",
  openThreadA: "FAIL",
  worktreeUiA: "FAIL",
  writeMarkerA: concurrentReplay ? "SKIP" : "FAIL",
  openThreadB: "FAIL",
  worktreeUiB: "FAIL",
  writeMarkerB: concurrentReplay ? "SKIP" : "FAIL",
  isolationAtoB: "FAIL",
  isolationBtoA: "FAIL",
  reopenThreadA: "FAIL",
  worktreeUiAAfterSwitch: "FAIL",
  dbBindings: "FAIL",
  concurrentStartA: concurrentReplay ? "FAIL" : "SKIP",
  concurrentStartB: concurrentReplay ? "FAIL" : "SKIP",
  concurrentOverlap: concurrentReplay ? "FAIL" : "SKIP",
  concurrentCompleteB: concurrentReplay ? "FAIL" : "SKIP",
  concurrentCompleteA: concurrentReplay ? "FAIL" : "SKIP",
  concurrentIsolation: concurrentReplay ? "FAIL" : "SKIP",
};

const startedAt = new Date().toISOString();
const notes: string[] = concurrentReplay
  ? [
      "V1-06 / F-16: --concurrent-replay — overlapping Multi-file writes turns into dual worktrees.",
      "PASS path: both turns in-flight concurrently; provider AFTER bytes land only in owning worktree; main clean.",
      "PARTIAL path: dual UI/bind OK but concurrent start/complete/isolation flaky or incomplete.",
      "Not claimed: steer-finished-run negative (03F negative).",
    ]
  : [
      "V1-06 / F-16: dual worktree-bound fixture threads + non-interference (file + UI chrome).",
      "PASS path: both threads open with distinct BranchToolbar chrome; marker writes stay in owning worktree; switch back keeps A chrome + A marker.",
      "PARTIAL path: dual threads + dual worktree binds + file isolation proven, but worktree UI chrome missing for one/both (DB+disk still OK).",
      "GAP path: cannot open both threads or bindings/files cross-contaminate.",
      "Not claimed: parallel live/replay provider turns writing into each worktree concurrently (pass --concurrent-replay).",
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

function readBtxt(root: string): string | null {
  try {
    return NodeFS.readFileSync(NodePath.join(root, "b.txt"), "utf8");
  } catch {
    return null;
  }
}

function hasProviderAfter(root: string): boolean {
  return readBtxt(root) === FILE_B_AFTER;
}

/** Provider AFTER must land in owner worktree and must not appear in main. */
function assertProviderOwnerAndMainClean(options: {
  readonly ownerPath: string;
  readonly mainRoot: string;
  readonly label: string;
}) {
  for (const name of PROVIDER_MARKER_FILES) {
    const ownerFile = NodePath.join(options.ownerPath, name);
    if (!NodeFS.existsSync(ownerFile)) {
      throw new Error(`${options.label}: provider file missing in owner (${ownerFile})`);
    }
  }
  if (!hasProviderAfter(options.ownerPath)) {
    throw new Error(`${options.label}: owner b.txt missing AFTER bytes`);
  }
  if (hasProviderAfter(options.mainRoot)) {
    throw new Error(
      `${options.label}: INTERFERENCE — provider AFTER leaked into main workspace (${options.mainRoot})`,
    );
  }
  // Main must not gain a.txt/b.txt/c.txt from either turn (we only seed worktrees).
  for (const name of PROVIDER_MARKER_FILES) {
    if (NodeFS.existsSync(NodePath.join(options.mainRoot, name))) {
      throw new Error(`${options.label}: INTERFERENCE — provider file leaked into main (${name})`);
    }
  }
  console.log(`JOURNEY_PROVIDER_ISOLATION_OK ${options.label} owner=${options.ownerPath}`);
}

function assertFinalConcurrentIsolation(options: {
  readonly worktreeA: string;
  readonly worktreeB: string;
  readonly mainRoot: string;
}) {
  if (!hasProviderAfter(options.worktreeA)) {
    throw new Error("final: worktree A missing provider AFTER");
  }
  if (!hasProviderAfter(options.worktreeB)) {
    throw new Error("final: worktree B missing provider AFTER");
  }
  if (hasProviderAfter(options.mainRoot)) {
    throw new Error("final: main workspace has provider AFTER");
  }
  for (const name of PROVIDER_MARKER_FILES) {
    if (NodeFS.existsSync(NodePath.join(options.mainRoot, name))) {
      throw new Error(`final: main has provider file ${name}`);
    }
  }
  console.log("JOURNEY_PROVIDER_ISOLATION_OK final A+B AFTER; main clean");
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
let concurrentOverlapOk = false;

try {
  step = "create dual worktrees";
  worktreeA = createWorktree(workspace, WT_A_NAME);
  worktreeB = createWorktree(workspace, WT_B_NAME);
  assertGitWorktreeListed(workspace, worktreeA);
  assertGitWorktreeListed(workspace, worktreeB);
  if (normalizePath(worktreeA) === normalizePath(worktreeB)) {
    throw new Error("worktree A and B resolved to the same path");
  }
  if (concurrentReplay) {
    seedZ31CleanFilesInto(worktreeA);
    seedZ31CleanFilesInto(worktreeB);
    notes.push("Seeded Z-31 BEFORE bytes into each worktree for Multi-file writes.");
  }
  markStep(results, "dualWorktreeSeed", "PASS");
  notes.push(`worktreeA=${worktreeA}`);
  notes.push(`worktreeB=${worktreeB}`);

  const ctx = createLaunchContext({
    executable,
    workspace,
    artifactsDir,
    providerMode,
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

    if (concurrentReplay) {
      // Race: Multi-file turns often finish in ~4s with auto-resolved permissions.
      // Start A → on early marker switch to B immediately → start B → poll both disks.
      step = "concurrent start A (multi-file until early)";
      await startReplayMultiFileWritesUntilEarly(page);
      markStep(results, "concurrentStartA", "PASS");
      const aEarlyAt = Date.now();
      notes.push(
        `A early at ${new Date(aEarlyAt).toISOString()} after=${hasProviderAfter(worktreeA)}`,
      );
      await screenshot(page, artifactsDir, "03-concurrent-a-early.png");

      step = "open thread B while A in-flight";
      await openThreadByTitle(page, THREAD_B_TITLE, THREAD_B_MESSAGE);
      markStep(results, "openThreadB", "PASS");
      await screenshot(page, artifactsDir, "04-thread-b-while-a-inflight.png");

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

      const aAfterBeforeB = hasProviderAfter(worktreeA);
      step = "concurrent start B (multi-file until early)";
      const bSendAt = Date.now();
      await startReplayMultiFileWritesUntilEarly(page);
      markStep(results, "concurrentStartB", "PASS");
      const bEarlyAt = Date.now();
      notes.push(
        `B early at ${new Date(bEarlyAt).toISOString()} aAfterBeforeB=${aAfterBeforeB} aAfterNow=${hasProviderAfter(worktreeA)}`,
      );
      await screenshot(page, artifactsDir, "05-concurrent-b-early.png");

      // Overlap: B's turn began before A landed AFTER on disk.
      if (!aAfterBeforeB && hasProviderAfter(worktreeA) === false) {
        concurrentOverlapOk = true;
        markStep(results, "concurrentOverlap", "PASS");
        notes.push("Overlap proven: A still at BEFORE when B early arrived.");
      } else if (!aAfterBeforeB) {
        // A finished during B's model-select/send window — still overlapping in-flight starts.
        concurrentOverlapOk = true;
        markStep(results, "concurrentOverlap", "PASS");
        notes.push(
          `Overlap soft-pass: A reached AFTER after B send started (bSend=${new Date(bSendAt).toISOString()}).`,
        );
      } else {
        markStep(results, "concurrentOverlap", "FAIL");
        notes.push("Overlap not proven: A already had AFTER before B turn send (serialized).");
      }

      step = "poll both worktrees for provider AFTER";
      const pollDeadline = Date.now() + 180_000;
      let aDoneAt: number | null = hasProviderAfter(worktreeA) ? Date.now() : null;
      let bDoneAt: number | null = hasProviderAfter(worktreeB) ? Date.now() : null;
      let viewing: "A" | "B" = "B";
      while (Date.now() < pollDeadline && (aDoneAt === null || bDoneAt === null)) {
        if (viewing === "B") {
          if (await tickReplayMultiFileWritesDisk(page, worktreeB)) {
            bDoneAt = bDoneAt ?? Date.now();
          }
          if (aDoneAt === null && hasProviderAfter(worktreeA)) aDoneAt = Date.now();
          if (bDoneAt !== null && aDoneAt === null) {
            await openThreadByTitle(page, THREAD_A_TITLE, THREAD_A_MESSAGE);
            viewing = "A";
          }
        } else {
          if (await tickReplayMultiFileWritesDisk(page, worktreeA)) {
            aDoneAt = aDoneAt ?? Date.now();
          }
          if (bDoneAt === null && hasProviderAfter(worktreeB)) bDoneAt = Date.now();
          if (aDoneAt !== null && bDoneAt === null) {
            await openThreadByTitle(page, THREAD_B_TITLE, THREAD_B_MESSAGE);
            viewing = "B";
          }
        }
        await NodeTimersPromises.setTimeout(300);
      }

      if (bDoneAt !== null) {
        markStep(results, "concurrentCompleteB", "PASS");
        assertProviderOwnerAndMainClean({
          ownerPath: worktreeB,
          mainRoot: workspace,
          label: "B-complete",
        });
        markStep(results, "isolationBtoA", "PASS");
      } else {
        throw new Error("B worktree never received provider AFTER bytes");
      }
      await screenshot(page, artifactsDir, "06-concurrent-b-complete.png");
      notes.push(
        `diskDone A=${aDoneAt ? new Date(aDoneAt).toISOString() : "pending"} B=${new Date(bDoneAt).toISOString()}`,
      );

      step = "reopen thread A + ensure A AFTER";
      await openThreadByTitle(page, THREAD_A_TITLE, THREAD_A_MESSAGE);
      markStep(results, "reopenThreadA", "PASS");
      await screenshot(page, artifactsDir, "07-reopen-a-for-complete.png");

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

      if (!hasProviderAfter(worktreeA)) {
        await awaitReplayMultiFileWritesComplete(page, worktreeA);
      }
      if (!hasProviderAfter(worktreeA)) {
        throw new Error("A worktree never received provider AFTER bytes");
      }
      markStep(results, "concurrentCompleteA", "PASS");
      await screenshot(page, artifactsDir, "08-concurrent-a-complete.png");
      assertProviderOwnerAndMainClean({
        ownerPath: worktreeA,
        mainRoot: workspace,
        label: "A-complete",
      });
      markStep(results, "isolationAtoB", "PASS");

      assertFinalConcurrentIsolation({
        worktreeA,
        worktreeB,
        mainRoot: workspace,
      });
      markStep(results, "concurrentIsolation", "PASS");
      notes.push(
        "Concurrent provider isolation: Multi-file AFTER in v106-a and v106-b only; main clean.",
      );
    } else {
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
    }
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
  if (concurrentReplay) {
    notes.push(`concurrentOverlapOk=${concurrentOverlapOk}`);
  }
} catch (error) {
  notes.push(`Failed at ${step}: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
} finally {
  killStrayInstalledZain(executable);
  if (launchHome) cleanupLaunchHome(launchHome);
  // Keep worktrees + marker files under artifactsDir/workspace for post-run inspection.
}

const finishedAt = new Date().toISOString();

const hardSteps = concurrentReplay
  ? ([
      "fixtureSeed",
      "dualWorktreeSeed",
      "dualThreadBind",
      "launch",
      "openThreadA",
      "concurrentStartA",
      "openThreadB",
      "concurrentStartB",
      "concurrentCompleteB",
      "isolationBtoA",
      "reopenThreadA",
      "concurrentCompleteA",
      "isolationAtoB",
      "concurrentIsolation",
      "dbBindings",
    ] as const)
  : ([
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
    ] as const);

const hardFailed = hardSteps.some((s) => results[s] === "FAIL");
const uiAllPass =
  results.worktreeUiA === "PASS" &&
  results.worktreeUiB === "PASS" &&
  results.worktreeUiAAfterSwitch === "PASS";

let status: string;
if (concurrentReplay) {
  const concurrentCore =
    results.concurrentStartA === "PASS" &&
    results.concurrentStartB === "PASS" &&
    results.concurrentCompleteA === "PASS" &&
    results.concurrentCompleteB === "PASS" &&
    results.concurrentIsolation === "PASS" &&
    results.isolationAtoB === "PASS" &&
    results.isolationBtoA === "PASS";
  const overlap = results.concurrentOverlap === "PASS";

  if (concurrentCore && overlap && !hardFailed) {
    status = "V1_06_PASS";
    notes.push(
      "Verdict: PASS — concurrent Multi-file writes into dual worktrees with proven overlap + path isolation. Steer-finished negative still not run (03F negative residual).",
    );
  } else if (concurrentCore && !overlap) {
    status = "V1_06_PARTIAL_SERIALIZED_PROVIDER";
    notes.push(
      "Verdict: PARTIAL — both worktrees received provider AFTER bytes in isolation, but overlap not proven (turns may have serialized). Not full concurrent PASS.",
    );
  } else if (
    results.openThreadA === "PASS" &&
    results.openThreadB === "PASS" &&
    (results.isolationAtoB === "PASS" || results.isolationBtoA === "PASS")
  ) {
    status = "V1_06_PARTIAL_CONCURRENT_FLAKY";
    notes.push(
      "Verdict: PARTIAL — concurrent replay attempted; isolation or dual complete incomplete/flaky. See failed steps.",
    );
  } else {
    status = hardFailed ? "V1_06_GAP" : "V1_06_PARTIAL_CONCURRENT_FLAKY";
    notes.push(
      "Verdict: GAP/PARTIAL — concurrent provider path did not establish dual in-flight turns + isolation.",
    );
  }
} else if (hardFailed) {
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
  providerMode,
  workspace,
  executable,
  artifactsDir,
  startedAt,
  finishedAt,
  notes,
  ...(worktreeA != null ? { worktreePath: worktreeA } : {}),
} satisfies JourneyResult);

process.exitCode = hardFailed ? 1 : 0;
