// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// FWB-01 packaged smoke: install already assumed; launch, terminal, worktree, diff, provider turn.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

const FIXTURE_DB = NodePath.join(import.meta.dirname, "fixtures/desktop-launch/statev2.sqlite");
const THREAD_TITLE = "Release launch check";
const THREAD_MESSAGE = "The release opens and shows this thread.";
const STEP_TIMEOUT_MS = 90_000;
const PROVIDER_TIMEOUT_MS = 180_000;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    "artifacts-dir": { type: "string" },
    workspace: { type: "string" },
    "skip-provider": { type: "boolean", default: false },
  },
});

const executable = values.executable;
if (!executable) {
  throw new Error(
    "Usage: smoke-fwb01.ts --executable <app> --workspace <git-repo> [--artifacts-dir <dir>] [--skip-provider]",
  );
}
const workspace = values.workspace;
if (!workspace || !NodeFS.existsSync(workspace)) {
  throw new Error(`Workspace missing: ${workspace ?? "(unset)"}`);
}
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "fwb01-smoke");
const skipProvider = values["skip-provider"] === true;

const results: Record<string, "PASS" | "FAIL" | "SKIP"> = {
  launch: "FAIL",
  terminal: "FAIL",
  worktree: "FAIL",
  diff: "FAIL",
  provider: skipProvider ? "SKIP" : "FAIL",
};

function mark(step: keyof typeof results, status: "PASS" | "FAIL" | "SKIP") {
  results[step] = status;
  console.log(`FWB_STEP ${step}=${status}`);
}

async function screenshot(page: Page, name: string) {
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  await page
    .screenshot({ path: NodePath.join(artifactsDir, name), timeout: 10_000 })
    .catch(() => {});
}

function patchFixtureDb(targetDb: string, workspaceRoot: string) {
  NodeFS.copyFileSync(FIXTURE_DB, targetDb);
  const db = new NodeSqlite.DatabaseSync(targetDb);
  try {
    db.prepare(
      `UPDATE projection_projects SET workspace_root = ?, title = ? WHERE project_id = ?`,
    ).run(workspaceRoot, "Zain FWB Smoke", "launch-check-project");

    const rows = db
      .prepare(`SELECT sequence, payload_json FROM orchestration_events`)
      .all() as Array<{ sequence: number; payload_json: string }>;
    const update = db.prepare(
      `UPDATE orchestration_events SET payload_json = ? WHERE sequence = ?`,
    );
    for (const row of rows) {
      if (
        !row.payload_json.includes("t3-launch-check-workspace") &&
        !row.payload_json.includes("/tmp/")
      ) {
        continue;
      }
      const patched = row.payload_json
        .replaceAll("/tmp/t3-launch-check-workspace", workspaceRoot.replaceAll("\\", "/"))
        .replaceAll("t3-launch-check-workspace", "zain-fwb-smoke-workspace");
      update.run(patched, row.sequence);
    }
  } finally {
    db.close();
  }
}

function ensureWorkspaceDirty(workspaceRoot: string): string {
  const dirtyFile = NodePath.join(workspaceRoot, "fwb-smoke-dirty.txt");
  const stamp = `fwb-smoke ${new Date().toISOString()}\n`;
  NodeFS.writeFileSync(dirtyFile, stamp, "utf8");
  return dirtyFile;
}

function createWorktree(workspaceRoot: string): string {
  const worktreeRoot = NodePath.join(workspaceRoot, ".zain", "worktrees", "fwb-smoke");
  NodeFS.mkdirSync(NodePath.dirname(worktreeRoot), { recursive: true });
  try {
    NodeChildProcess.execFileSync("git", ["worktree", "remove", "--force", worktreeRoot], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
  } catch {
    // no prior worktree
  }
  try {
    NodeChildProcess.execFileSync("git", ["branch", "-D", "zain/fwb-smoke"], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
  } catch {
    // no prior branch
  }
  NodeChildProcess.execFileSync("git", ["worktree", "add", "-b", "zain/fwb-smoke", worktreeRoot], {
    cwd: workspaceRoot,
    stdio: "pipe",
  });
  return worktreeRoot;
}

async function openSeededThread(page: Page) {
  const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
  await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
  await thread.click();
  await page.getByText(THREAD_MESSAGE).waitFor({ timeout: STEP_TIMEOUT_MS });
  const title = await page.title();
  console.log(`FWB_DOCUMENT_TITLE=${title}`);
  if (/t3\s*code/i.test(title)) {
    throw new Error(`Donor product title still present: ${title}`);
  }
}

async function focusChatComposer(page: Page) {
  // Close terminal drawer so it does not steal focus / intercept clicks.
  const toggle = page.getByRole("button", { name: "Toggle terminal drawer" });
  if ((await toggle.getAttribute("aria-pressed").catch(() => null)) === "true") {
    await toggle.click();
    await NodeTimersPromises.setTimeout(400);
  }
  const composer = page
    .locator(
      '[data-composer-prompt-surface="true"] [contenteditable="true"], .ProseMirror[contenteditable="true"], [aria-placeholder*="Ask anything"]',
    )
    .first();
  await composer.click({ timeout: STEP_TIMEOUT_MS });
  return composer;
}

async function runTerminalStep(page: Page, workspaceRoot: string) {
  const marker = `ZAIN_FWB_TERMINAL_${Date.now()}`;
  const outFile = NodePath.join(workspaceRoot, "fwb-terminal-out.txt");
  NodeFS.rmSync(outFile, { force: true });

  const toggle = page.getByRole("button", { name: "Toggle terminal drawer" });
  await toggle.waitFor({ timeout: STEP_TIMEOUT_MS });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
  }
  await NodeTimersPromises.setTimeout(800);

  // Ghostty uses an aria-hidden canvas plus a 1px textarea; click the canvas then type.
  const canvas = page.locator("[data-terminal-owner] canvas").first();
  await canvas.waitFor({ timeout: STEP_TIMEOUT_MS });
  await canvas.click({ timeout: 10_000 });
  const terminalInput = page.getByLabel("Terminal input");
  await terminalInput.focus({ timeout: 5_000 }).catch(() => {});

  // PowerShell-compatible file write proves the command executed in the project cwd.
  const psCommand = `Set-Content -Path .\\fwb-terminal-out.txt -Value '${marker}'`;
  await page.keyboard.type(psCommand);
  await page.keyboard.press("Enter");

  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (NodeFS.existsSync(outFile)) {
      const body = NodeFS.readFileSync(outFile, "utf8");
      if (body.includes(marker)) return;
    }
    await NodeTimersPromises.setTimeout(500);
  }
  throw new Error(`Terminal command did not write ${outFile}`);
}

async function runDiffStep(page: Page, workspaceRoot: string, dirtyRel: string) {
  const dirtyName = NodePath.basename(dirtyRel);
  const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain", "--", dirtyName], {
    cwd: workspaceRoot,
    encoding: "utf8",
  });
  if (!status.includes(dirtyName)) {
    throw new Error(`Dirty file not visible to git: ${dirtyName}`);
  }

  // Open Diff surface from the right panel launcher (avoids polluting the chat composer).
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
  const hit = page.getByText(dirtyName, { exact: false }).first();
  await hit.waitFor({ timeout: 20_000 });
}

async function closeModelPicker(page: Page) {
  const pickerPanel = page
    .locator('[role="listbox"], [data-chat-provider-model-menu], [cmdk-root]')
    .first();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!(await pickerPanel.isVisible().catch(() => false))) return;
    await page.keyboard.press("Escape");
    await NodeTimersPromises.setTimeout(250);
  }
  // Click the composer to dismiss overlays that ignore Escape.
  await focusChatComposer(page);
  await NodeTimersPromises.setTimeout(200);
}

async function runProviderStep(page: Page) {
  await focusChatComposer(page);

  // Prefer Codex when the picker is available (declared R0a route).
  const modelPicker = page.locator("[data-chat-provider-model-picker]").first();
  if (await modelPicker.isVisible().catch(() => false)) {
    await modelPicker.click();
    await NodeTimersPromises.setTimeout(500);
    const codexOption = page.getByText(/^Codex$/i).or(page.getByRole("option", { name: /Codex/i }));
    if (
      await codexOption
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      await codexOption.first().click();
      await NodeTimersPromises.setTimeout(400);
    }
    await closeModelPicker(page);
  }

  if (
    await page
      .getByText(/Usage limit reached/i)
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    throw new Error("Provider usage limit reached before turn");
  }

  const token = `ZAIN_FWB_PROVIDER_${Date.now()}`;
  const prompt = `Reply with exactly this token and nothing else: ${token}`;
  await focusChatComposer(page);
  await page.keyboard.type(prompt, { delay: 5 });

  const send = page.getByRole("button", { name: /send|submit/i }).first();
  const sendEnabled = await send
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => send.isEnabled())
    .catch(() => false);
  if (sendEnabled) {
    await send.click();
  } else {
    // Composer accepts Ctrl+Enter even when the button stays disabled briefly.
    await page.keyboard.press("Control+Enter");
  }

  const assistantHit = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: token })
    .first();
  try {
    await assistantHit.waitFor({ timeout: PROVIDER_TIMEOUT_MS });
  } catch (error) {
    if (
      await page
        .getByText(/Usage limit reached/i)
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      throw new Error("Provider usage limit reached during turn", { cause: error });
    }
    throw error;
  }
}

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-fwb01-"));
const zainHome = NodePath.join(home, "zain");
NodeFS.mkdirSync(NodePath.join(zainHome, "userdata"), { recursive: true });
const targetDb = NodePath.join(zainHome, "userdata/statev2.sqlite");
patchFixtureDb(targetDb, workspace);

let step = "launching the app";
let app: ElectronApplication | undefined;
let worktreePath: string | undefined;

try {
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  worktreePath = createWorktree(workspace);
  const dirtyFile = ensureWorkspaceDirty(workspace);

  app = await _electron.launch({
    executablePath: executable,
    args: ["--no-sandbox"],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      XDG_DATA_HOME: NodePath.join(home, ".local/share"),
      ZAIN_HOME: zainHome,
      ZAIN_TELEMETRY_ENABLED: "false",
      ZAIN_DISABLE_AUTO_UPDATE: "true",
      // Prefer ambient Codex login; never copy tokens into ZAIN_HOME.
      CODEX_HOME: process.env.CODEX_HOME ?? NodePath.join(NodeOS.homedir(), ".codex"),
    },
    timeout: STEP_TIMEOUT_MS,
  });

  step = "waiting for the first window";
  const page = await app.firstWindow({ timeout: STEP_TIMEOUT_MS });

  step = "opening seeded thread";
  await openSeededThread(page);
  mark("launch", "PASS");
  await screenshot(page, "01-launch.png");

  step = "terminal command";
  try {
    await runTerminalStep(page, workspace);
    mark("terminal", "PASS");
    await screenshot(page, "02-terminal.png");
  } catch (error) {
    mark("terminal", "FAIL");
    await screenshot(page, "02-terminal-fail.png");
    console.error(error instanceof Error ? error.message : error);
  }

  step = "worktree exists";
  try {
    if (!worktreePath || !NodeFS.existsSync(NodePath.join(worktreePath, ".git"))) {
      throw new Error(`worktree missing at ${worktreePath}`);
    }
    // Confirm the app still has the project open after worktree creation under .zain/
    await page.getByText("Zain FWB Smoke", { exact: false }).first().waitFor({ timeout: 10_000 });
    mark("worktree", "PASS");
    await screenshot(page, "03-worktree.png");
  } catch (error) {
    mark("worktree", "FAIL");
    await screenshot(page, "03-worktree-fail.png");
    console.error(error instanceof Error ? error.message : error);
  }

  step = "diff review";
  try {
    await runDiffStep(page, workspace, dirtyFile);
    mark("diff", "PASS");
    await screenshot(page, "04-diff.png");
  } catch (error) {
    mark("diff", "FAIL");
    await screenshot(page, "04-diff-fail.png");
    console.error(error instanceof Error ? error.message : error);
  }

  step = "provider turn";
  if (skipProvider) {
    mark("provider", "SKIP");
  } else {
    try {
      await runProviderStep(page);
      mark("provider", "PASS");
      await screenshot(page, "05-provider.png");
    } catch (error) {
      mark("provider", "FAIL");
      await screenshot(page, "05-provider-fail.png");
      console.error(error instanceof Error ? error.message : error);
    }
  }

  const failed = Object.values(results).includes("FAIL");
  const corePassed =
    results.launch === "PASS" &&
    results.terminal === "PASS" &&
    results.worktree === "PASS" &&
    results.diff === "PASS";

  let status: string;
  if (!failed && results.provider === "PASS") status = "FIRST_WORKING_BUILD_PASSED";
  else if (corePassed && results.provider === "SKIP") status = "PARTIAL_SMOKE_NO_CREDENTIALS";
  else status = "FEASIBILITY_COMPLETE_WITH_FAILURES";

  console.log(`FWB_STATUS=${status}`);
  console.log(`FWB_RESULTS=${JSON.stringify(results)}`);
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, "fwb01-results.json"),
    JSON.stringify({ status, results, workspace, worktreePath }, null, 2),
  );
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`FWB smoke failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(zainHome, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
  }
  console.log(`FWB_STATUS=FEASIBILITY_COMPLETE_WITH_FAILURES`);
  console.log(`FWB_RESULTS=${JSON.stringify(results)}`);
  process.exitCode = 1;
} finally {
  if (app) {
    const child = app.process();
    const closed = app.close().catch(() => {});
    await Promise.race([closed, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  if (worktreePath && NodeFS.existsSync(workspace)) {
    try {
      NodeChildProcess.execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
        cwd: workspace,
        stdio: "ignore",
      });
    } catch {
      // best-effort cleanup
    }
  }
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
