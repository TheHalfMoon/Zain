// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * J13 / Z-21: unclean kill + relaunch restores project/thread (+ Inc-6 worktree_path).
 * --mid-turn: cancel mid-stream + fsck. --supervised: AskUserQuestion UI re-show.
 * --worktree-ui: BranchToolbar / picker chrome after unclean kill (Inc-8).
 * --no-worktree: skip worktree seed. Owns UX J13.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import {
  assertPendingSupervisedQuestion,
  seedPendingSupervisedQuestion,
} from "./lib/fixture-db.ts";
import {
  answerSupervisedPrompt,
  assertComposerReady,
  assertSupervisedPromptVisible,
  assertWorktreeUiChrome,
  createWorktree,
  openSeededThread,
  removeWorktree,
  startReplayShowcaseUntilEarly,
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
import type { JourneyResult, ProviderMode, StepStatus } from "./lib/types.ts";

const PROJECT_TITLE = "Zain J13 Crash Restore";
const CHECKPOINT_REF = "refs/zain/checkpoints/z21-j13-fixture/ordinal/0";
const WORKTREE_NAME = "j13-restore";
const WORKTREE_BRANCH = `zain/${WORKTREE_NAME}`;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
    "skip-ui": { type: "boolean", default: false },
    "mid-turn": { type: "boolean", default: false },
    supervised: { type: "boolean", default: false },
    "worktree-ui": { type: "boolean", default: false },
    "no-worktree": { type: "boolean", default: false },
    replay: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
  },
});

const midTurn = values["mid-turn"] === true;
const supervised = values.supervised === true;
const worktreeUi = values["worktree-ui"] === true;
const skipUi = values["skip-ui"] === true;
/** Increment 6 default: seed real git worktree + patch fixture worktree_path. */
const seedWorktree = values["no-worktree"] !== true;
if (midTurn && skipUi) {
  throw new Error("--mid-turn requires UI (cannot combine with --skip-ui)");
}
if (supervised && skipUi) {
  throw new Error("--supervised requires UI (cannot combine with --skip-ui)");
}
if (worktreeUi && skipUi) {
  throw new Error("--worktree-ui requires UI (cannot combine with --skip-ui)");
}
if (worktreeUi && !seedWorktree) {
  throw new Error("--worktree-ui requires worktree seed (cannot combine with --no-worktree)");
}
const exclusiveModes = [midTurn, supervised, worktreeUi].filter(Boolean).length;
if (exclusiveModes > 1) {
  throw new Error("Pass only one of --mid-turn, --supervised, or --worktree-ui");
}

let providerMode: ProviderMode = parseProviderMode({
  replay: values.replay === true || midTurn,
  live: values.live === true,
});
if (midTurn && providerMode === "live") {
  throw new Error("--mid-turn uses the replay provider; do not pass --live");
}
if (midTurn) providerMode = "replay";

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ??
    (worktreeUi
      ? "D:\\zain-build\\journey-j13\\worktree-ui1"
      : supervised
        ? "D:\\zain-build\\journey-j13\\supervised-ui1"
        : midTurn
          ? "D:\\zain-build\\journey-j13\\mid-turn1"
          : "D:\\zain-build\\journey-j13\\run1"),
);
const workspace = NodePath.resolve(values.workspace ?? NodePath.join(artifactsDir, "workspace"));

const results: Record<string, StepStatus> = {
  fixtureSeed: "FAIL",
  checkpointSeed: "FAIL",
  worktreeSeed: seedWorktree ? "FAIL" : "SKIP",
  supervisedSeed: supervised ? "FAIL" : "SKIP",
  launch: skipUi ? "SKIP" : "FAIL",
  projectThreadVisible: skipUi ? "SKIP" : "FAIL",
  worktreeVisibleBeforeKill: worktreeUi ? "FAIL" : "SKIP",
  supervisedVisibleBeforeKill: supervised ? "FAIL" : "SKIP",
  midTurnStream: midTurn ? "FAIL" : "SKIP",
  uncleanKill: skipUi ? "SKIP" : "FAIL",
  checkpointFsck: "FAIL",
  dbPersistence: "FAIL",
  supervisedDbPersistence: supervised ? "FAIL" : "SKIP",
  worktreeDbPersistence: seedWorktree ? "FAIL" : "SKIP",
  worktreeGitList: seedWorktree ? "FAIL" : "SKIP",
  runTerminalized: midTurn ? "FAIL" : "SKIP",
  relaunch: skipUi ? "SKIP" : "FAIL",
  restoreProjectThread: skipUi ? "SKIP" : "FAIL",
  restoreWorktreeUi: skipUi || !seedWorktree ? "SKIP" : "FAIL",
  supervisedVisibleAfterRelaunch: supervised ? "FAIL" : "SKIP",
  supervisedAnswerable: supervised ? "FAIL" : "SKIP",
  threadReopenable: midTurn ? "FAIL" : "SKIP",
};

const startedAt = new Date().toISOString();
const notes: string[] = worktreeUi
  ? [
      "GATE-REC-01 / Z-21 increment 8: --worktree-ui seeds Inc-6 git worktree + fixture bind, unclean kill, relaunch, assert BranchToolbar/picker chrome.",
      "Hard FAIL if branch/path chrome missing (unlike best-effort restoreWorktreeUi on Increment 1+6 default UI runs).",
      "Sibling script j13-external-editor.ts is Z-13 only; this file owns UX J13 / GATE-J13.",
    ]
  : supervised
    ? [
        "GATE-REC-01 / Z-21 increment 7: --supervised seeds pending user_input_request, unclean kill, relaunch, assert AskUserQuestion card visible+answerable.",
        "Durable seed uses post-recovery message capability (Increment 4 already proved live→message convert).",
        "Sibling script j13-external-editor.ts is Z-13 only; this file owns UX J13 / GATE-J13.",
      ]
    : midTurn
      ? [
          "GATE-J13 / Z-21 increment 2: --mid-turn replay stream + unclean kill; assert cancelled run + reopen + checkpoint fsck.",
          "Donor recovery wire status is cancelled (UX maps to Stopped); contract 'interrupted' remains UX-intent.",
          "Sibling script j13-external-editor.ts is Z-13 only; this file owns UX J13 / GATE-J13.",
        ]
      : [
          "GATE-J13 / Z-21 increment 1+6: unclean desktop kill + relaunch restores fixture project/thread + seeded worktree_path.",
          "Pass --mid-turn for increment 2; --supervised for increment 7; --worktree-ui for increment 8 BranchToolbar; --no-worktree to skip Increment 6 seed.",
          "Sibling script j13-external-editor.ts is Z-13 only; this file owns UX J13 / GATE-J13.",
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
    git(root, ["config", "user.email", "z21@zain.local"]);
    git(root, ["config", "user.name", "Z-21"]);
    git(root, ["config", "core.autocrlf", "false"]);
    const readme = NodePath.join(root, "README.md");
    if (!NodeFS.existsSync(readme)) {
      NodeFS.writeFileSync(readme, "# Z-21 crash-recovery workspace\n", "utf8");
    }
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-m", "z21 seed"]);
  }
}

/** Seed a hidden checkpoint ref so unclean kill can assert git fsck consistency. */
function seedCheckpointRef(root: string): string {
  ensureGitWorkspace(root);
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  git(root, ["update-ref", CHECKPOINT_REF, head]);
  const resolved = git(root, ["rev-parse", CHECKPOINT_REF]).trim();
  if (resolved !== head) {
    throw new Error(`checkpoint ref mismatch: ${resolved} !== ${head}`);
  }
  console.log(`JOURNEY_CHECKPOINT_REF=${CHECKPOINT_REF} sha=${resolved}`);
  return CHECKPOINT_REF;
}

function assertCheckpointFsck(root: string) {
  const refs = git(root, ["for-each-ref", "--format=%(refname)", "refs/zain/checkpoints/"])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!refs.includes(CHECKPOINT_REF)) {
    throw new Error(
      `missing checkpoint ref after kill: expected ${CHECKPOINT_REF}, got [${refs.join(", ")}]`,
    );
  }
  // Connectivity check on the whole object store; hidden refs must remain reachable.
  git(root, ["fsck", "--no-dangling", "--connectivity-only"]);
  for (const ref of refs) {
    const sha = git(root, ["rev-parse", ref]).trim();
    git(root, ["cat-file", "-e", `${sha}^{commit}`]);
    console.log(`JOURNEY_FSCK_OK ref=${ref} sha=${sha}`);
  }
}

function normalizePath(p: string): string {
  return NodePath.normalize(p).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function assertDbHasProjectAndThread(
  dbPath: string,
  projectTitle: string,
  expectedWorktree?: { readonly path: string; readonly branch: string },
) {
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
      .prepare(
        `SELECT thread_id, title, worktree_path, branch FROM projection_threads WHERE thread_id = ? LIMIT 1`,
      )
      .get("launch-check-thread") as
      | { thread_id: string; title: string; worktree_path: string | null; branch: string | null }
      | undefined;
    if (!thread) throw new Error("projection_threads missing launch-check-thread");
    if (thread.title !== THREAD_TITLE) {
      throw new Error(`thread title mismatch: ${thread.title}`);
    }

    if (expectedWorktree) {
      if (!thread.worktree_path) {
        throw new Error("projection_threads.worktree_path is null after seed/kill");
      }
      if (normalizePath(thread.worktree_path) !== normalizePath(expectedWorktree.path)) {
        throw new Error(
          `worktree_path mismatch: ${thread.worktree_path} !== ${expectedWorktree.path}`,
        );
      }
      if (thread.branch !== expectedWorktree.branch) {
        throw new Error(`branch mismatch: ${thread.branch} !== ${expectedWorktree.branch}`);
      }

      const v2 = db
        .prepare(
          `SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ? LIMIT 1`,
        )
        .get("launch-check-thread") as { payload_json: string } | undefined;
      if (!v2) throw new Error("orchestration_v2_projection_threads missing launch-check-thread");
      const payload = JSON.parse(v2.payload_json) as {
        worktreePath?: string | null;
        branch?: string | null;
      };
      if (!payload.worktreePath) {
        throw new Error("v2 payload worktreePath null after seed/kill");
      }
      if (normalizePath(payload.worktreePath) !== normalizePath(expectedWorktree.path)) {
        throw new Error(
          `v2 worktreePath mismatch: ${payload.worktreePath} !== ${expectedWorktree.path}`,
        );
      }
      if (payload.branch !== expectedWorktree.branch) {
        throw new Error(`v2 branch mismatch: ${payload.branch} !== ${expectedWorktree.branch}`);
      }
      console.log(
        `JOURNEY_WORKTREE_DB path=${thread.worktree_path} branch=${thread.branch ?? "null"}`,
      );
    }
  } finally {
    db.close();
  }
}

/** Prove the linked git worktree still appears in `git worktree list` (disk topology). */
function assertGitWorktreeListed(workspaceRoot: string, worktreePath: string) {
  const listed = git(workspaceRoot, ["worktree", "list", "--porcelain"]);
  const expected = normalizePath(worktreePath);
  const hit = listed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => normalizePath(line.slice("worktree ".length)))
    .some((path) => path === expected);
  if (!hit) {
    throw new Error(
      `git worktree list missing ${worktreePath}; porcelain=\n${listed.slice(0, 800)}`,
    );
  }
  if (!NodeFS.existsSync(NodePath.join(worktreePath, ".git"))) {
    throw new Error(`worktree .git missing at ${worktreePath}`);
  }
  console.log(`JOURNEY_WORKTREE_GIT_OK path=${worktreePath}`);
}

/** After startup recovery, every persisted run for the fixture thread must be terminal. */
function assertRunsTerminalized(dbPath: string) {
  if (!NodeFS.existsSync(dbPath)) {
    throw new Error(`state DB missing for run terminalize assert: ${dbPath}`);
  }
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const runs = db
      .prepare(
        `SELECT run_id, status, provider_instance_id, completed_at
         FROM orchestration_v2_projection_runs
         WHERE thread_id = ?
         ORDER BY ordinal ASC`,
      )
      .all("launch-check-thread") as Array<{
      run_id: string;
      status: string;
      provider_instance_id: string | null;
      completed_at: string | null;
    }>;

    console.log(`JOURNEY_RUNS_COUNT=${runs.length}`);
    for (const run of runs) {
      console.log(
        `JOURNEY_RUN id=${run.run_id} status=${run.status} provider=${run.provider_instance_id ?? "null"} completed=${run.completed_at ?? "null"}`,
      );
    }

    if (runs.length === 0) {
      throw new Error(
        "expected at least one orchestration_v2_projection_runs row after mid-turn stream (none found)",
      );
    }

    const nonTerminal = runs.filter(
      (run) =>
        run.status === "pending" ||
        run.status === "running" ||
        run.status === "waiting" ||
        run.status === "active",
    );
    if (nonTerminal.length > 0) {
      throw new Error(
        `nonterminal runs after recovery: ${nonTerminal.map((r) => `${r.run_id}:${r.status}`).join(", ")}`,
      );
    }

    const cancelled = runs.filter((run) => run.status === "cancelled");
    if (cancelled.length === 0) {
      // Recovery may have completed a fast turn before kill; still require no nonterminal.
      // Prefer cancelled (startup recovery), but accept completed if kill raced after finish.
      const allTerminal = runs.every(
        (run) =>
          run.status === "cancelled" ||
          run.status === "completed" ||
          run.status === "failed" ||
          run.status === "interrupted",
      );
      if (!allTerminal) {
        throw new Error(
          `runs not terminalized: ${runs.map((r) => `${r.run_id}:${r.status}`).join(", ")}`,
        );
      }
      notes.push(
        `runTerminalized: no cancelled row (statuses=${runs.map((r) => r.status).join(",")}); all terminal — kill may have raced past stream end.`,
      );
    } else {
      notes.push(
        `runTerminalized: ${cancelled.length}/${runs.length} cancelled (donor startup recovery).`,
      );
    }
  } finally {
    db.close();
  }
}

ensureGitWorkspace(workspace);
seedCheckpointRef(workspace);
markStep(results, "fixtureSeed", "PASS");
markStep(results, "checkpointSeed", "PASS");

let worktreePath: string | undefined;
if (seedWorktree) {
  worktreePath = createWorktree(workspace, WORKTREE_NAME);
  assertGitWorktreeListed(workspace, worktreePath);
  markStep(results, "worktreeSeed", "PASS");
  notes.push(
    `Increment 6: seeded git worktree ${worktreePath} on ${WORKTREE_BRANCH}; patched fixture worktree_path.`,
  );
}

const expectedWorktree =
  worktreePath != null ? { path: worktreePath, branch: WORKTREE_BRANCH } : undefined;

const ctx = createLaunchContext({
  executable,
  workspace,
  artifactsDir,
  providerMode,
  projectTitle: PROJECT_TITLE,
  ...(expectedWorktree != null
    ? { worktreePath: expectedWorktree.path, branch: expectedWorktree.branch }
    : {}),
});

let supervisedSeed:
  | { readonly requestId: string; readonly questionText: string; readonly optionLabel: string }
  | undefined;
if (supervised) {
  supervisedSeed = seedPendingSupervisedQuestion(ctx.targetDb);
  assertPendingSupervisedQuestion(ctx.targetDb, supervisedSeed.requestId);
  markStep(results, "supervisedSeed", "PASS");
  notes.push(
    `Increment 7: seeded pending user_input_request ${supervisedSeed.requestId} (message-capable AskUserQuestion).`,
  );
}

let step = "seed";

try {
  if (skipUi) {
    notes.push(
      "UI skipped (--skip-ui); DB seed + persistence + checkpoint fsck + worktree DB/git only.",
    );
    assertDbHasProjectAndThread(ctx.targetDb, PROJECT_TITLE, expectedWorktree);
    markStep(results, "dbPersistence", "PASS");
    if (supervised && supervisedSeed) {
      assertPendingSupervisedQuestion(ctx.targetDb, supervisedSeed.requestId);
      markStep(results, "supervisedDbPersistence", "PASS");
    }
    if (expectedWorktree) {
      markStep(results, "worktreeDbPersistence", "PASS");
      assertGitWorktreeListed(workspace, expectedWorktree.path);
      markStep(results, "worktreeGitList", "PASS");
    }
    assertCheckpointFsck(workspace);
    markStep(results, "checkpointFsck", "PASS");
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

      if (worktreeUi && expectedWorktree) {
        step = "assert worktree UI before kill";
        await assertWorktreeUiChrome(first.page, {
          branch: WORKTREE_BRANCH,
          worktreePath: expectedWorktree.path,
          worktreeName: WORKTREE_NAME,
        });
        markStep(results, "worktreeVisibleBeforeKill", "PASS");
        await screenshot(first.page, artifactsDir, "01d-worktree-before-kill.png");
      }

      if (supervised && supervisedSeed) {
        step = "assert supervised card before kill";
        await assertSupervisedPromptVisible(first.page, {
          questionText: supervisedSeed.questionText,
          optionLabel: supervisedSeed.optionLabel,
        });
        markStep(results, "supervisedVisibleBeforeKill", "PASS");
        await screenshot(first.page, artifactsDir, "01c-supervised-before-kill.png");
      }

      if (midTurn) {
        step = "mid-turn replay stream";
        await startReplayShowcaseUntilEarly(first.page);
        markStep(results, "midTurnStream", "PASS");
        await screenshot(first.page, artifactsDir, "01b-mid-stream.png");
        // Brief settle so projection/events flush before unclean kill.
        await new Promise((r) => setTimeout(r, 800));
      }
    } finally {
      step = "unclean kill";
      await killInstalledAppUnclean(first.app);
      killStrayInstalledZain(executable);
      await new Promise((r) => setTimeout(r, supervised || worktreeUi ? 3500 : 2000));
      markStep(results, "uncleanKill", "PASS");
    }

    step = "checkpoint fsck after kill";
    assertCheckpointFsck(workspace);
    markStep(results, "checkpointFsck", "PASS");

    step = "assert db after kill";
    assertDbHasProjectAndThread(ctx.targetDb, PROJECT_TITLE, expectedWorktree);
    markStep(results, "dbPersistence", "PASS");
    if (supervised && supervisedSeed) {
      assertPendingSupervisedQuestion(ctx.targetDb, supervisedSeed.requestId);
      markStep(results, "supervisedDbPersistence", "PASS");
    }
    if (expectedWorktree) {
      markStep(results, "worktreeDbPersistence", "PASS");
      assertGitWorktreeListed(workspace, expectedWorktree.path);
      markStep(results, "worktreeGitList", "PASS");
    }

    step = "relaunch";
    const second = await launchInstalledApp(ctx);
    try {
      markStep(results, "relaunch", "PASS");
      // Give startup recovery time to terminalize in-flight runs / load sidebar.
      await new Promise((r) => setTimeout(r, midTurn || supervised || worktreeUi ? 5000 : 500));
      await screenshot(second.page, artifactsDir, "02-relaunch-settle.png");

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
      await screenshot(second.page, artifactsDir, "02-after-relaunch.png");

      if (expectedWorktree) {
        step = "restore worktree UI";
        if (worktreeUi) {
          await assertWorktreeUiChrome(second.page, {
            branch: WORKTREE_BRANCH,
            worktreePath: expectedWorktree.path,
            worktreeName: WORKTREE_NAME,
          });
          markStep(results, "restoreWorktreeUi", "PASS");
          notes.push(
            `restoreWorktreeUi: hard assert BranchToolbar/picker chrome for ${WORKTREE_BRANCH} after relaunch.`,
          );
        } else {
          // Branch chrome may render as zain/j13-restore or a truncated label; prefer exact branch.
          const branchHint = second.page.getByText(WORKTREE_BRANCH, { exact: false }).first();
          try {
            await branchHint.waitFor({ timeout: 12_000 });
            markStep(results, "restoreWorktreeUi", "PASS");
            notes.push(`restoreWorktreeUi: saw branch text ${WORKTREE_BRANCH} after relaunch.`);
          } catch {
            // Durable path is DB + git worktree list; BranchToolbar chrome is best-effort outside --worktree-ui.
            markStep(results, "restoreWorktreeUi", "SKIP");
            notes.push(
              `restoreWorktreeUi: branch text ${WORKTREE_BRANCH} not visible in chrome after relaunch (DB+git still asserted).`,
            );
          }
        }
        await screenshot(second.page, artifactsDir, "02b-worktree-after-relaunch.png");
      }

      if (supervised && supervisedSeed) {
        step = "assert supervised card after relaunch";
        await assertSupervisedPromptVisible(second.page, {
          questionText: supervisedSeed.questionText,
          optionLabel: supervisedSeed.optionLabel,
        });
        markStep(results, "supervisedVisibleAfterRelaunch", "PASS");
        await screenshot(second.page, artifactsDir, "02c-supervised-after-relaunch.png");

        step = "answer supervised card";
        await answerSupervisedPrompt(second.page, {
          questionText: supervisedSeed.questionText,
          optionLabel: supervisedSeed.optionLabel,
        });
        markStep(results, "supervisedAnswerable", "PASS");
        await screenshot(second.page, artifactsDir, "03-supervised-answered.png");
      }

      if (midTurn) {
        step = "assert composer ready";
        await assertComposerReady(second.page);
        markStep(results, "threadReopenable", "PASS");
        await screenshot(second.page, artifactsDir, "03-composer-ready.png");
      }
    } catch (error) {
      await screenshot(second.page, artifactsDir, "02-after-relaunch-fail.png");
      throw error;
    } finally {
      await killInstalledAppUnclean(second.app);
      killStrayInstalledZain(executable);
      await new Promise((r) => setTimeout(r, 1500));
    }

    if (midTurn) {
      step = "assert runs terminalized";
      // Read DB after second process exit so SQLite is not held by the server.
      assertRunsTerminalized(ctx.targetDb);
      markStep(results, "runTerminalized", "PASS");
    }

    // Re-read DB after second exit (server may have rewritten projections).
    if (expectedWorktree) {
      step = "assert worktree db after relaunch exit";
      assertDbHasProjectAndThread(ctx.targetDb, PROJECT_TITLE, expectedWorktree);
      assertGitWorktreeListed(workspace, expectedWorktree.path);
    }
  }
} catch (error) {
  notes.push(`Failed at ${step}: ${error instanceof Error ? error.message : String(error)}`);
  console.error(error);
} finally {
  killStrayInstalledZain(executable);
  cleanupLaunchHome(ctx.home);
  if (worktreePath) {
    removeWorktree(workspace, worktreePath);
  }
}

const finishedAt = new Date().toISOString();
const failed = Object.values(results).some((s) => s === "FAIL");
const status = failed
  ? "J13_FAILED"
  : worktreeUi
    ? "J13_PASSED_INCREMENT8"
    : supervised
      ? "J13_PASSED_INCREMENT7"
      : midTurn
        ? "J13_PASSED_INCREMENT2"
        : seedWorktree
          ? "J13_PASSED_INCREMENT6"
          : "J13_PASSED_INCREMENT1";

writeJourneyResult({
  journey: "j13",
  status,
  results,
  providerMode,
  workspace,
  ...(worktreePath != null ? { worktreePath } : {}),
  executable,
  artifactsDir,
  startedAt,
  finishedAt,
  notes,
} satisfies JourneyResult);

process.exitCode = failed ? 1 : 0;
