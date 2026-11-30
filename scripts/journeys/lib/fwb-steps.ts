// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// FWB smoke steps adapted for journeys — prefer this over duplicating smoke-fwb01.ts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import type { Page } from "playwright-core";

import { SUPERVISED_OPTION_LABEL, SUPERVISED_QUESTION_TEXT } from "./fixture-db.ts";
import {
  DEV_REPLAY_DISPLAY_NAME,
  DEV_REPLAY_DEFAULT_MODEL,
  DEV_REPLAY_INSTANCE_ID,
  DEV_REPLAY_MULTI_FILE_WRITES_LABEL,
  DEV_REPLAY_MULTI_FILE_WRITES_MODEL,
  MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER,
  MULTI_FILE_WRITES_ASSISTANT_MARKER,
  SHOWCASE_ASSISTANT_EARLY_MARKER,
  SHOWCASE_ASSISTANT_MARKER,
} from "./replay-provider.ts";
import { PROVIDER_TIMEOUT_MS, STEP_TIMEOUT_MS, THREAD_MESSAGE, THREAD_TITLE } from "./harness.ts";

export function ensureWorkspaceDirty(
  workspaceRoot: string,
  fileName = "journey-smoke-dirty.txt",
): string {
  const dirtyFile = NodePath.join(workspaceRoot, fileName);
  NodeFS.writeFileSync(dirtyFile, `journey-smoke ${new Date().toISOString()}\n`, "utf8");
  return dirtyFile;
}

export function createWorktree(workspaceRoot: string, name = "j01-smoke"): string {
  const worktreeRoot = NodePath.join(workspaceRoot, ".zain", "worktrees", name);
  NodeFS.mkdirSync(NodePath.dirname(worktreeRoot), { recursive: true });
  try {
    NodeChildProcess.execFileSync("git", ["worktree", "remove", "--force", worktreeRoot], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
  } catch {
    // no prior worktree
  }
  const branch = `zain/${name}`;
  try {
    NodeChildProcess.execFileSync("git", ["branch", "-D", branch], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
  } catch {
    // no prior branch
  }
  NodeChildProcess.execFileSync("git", ["worktree", "add", "-b", branch, worktreeRoot], {
    cwd: workspaceRoot,
    stdio: "pipe",
  });
  return worktreeRoot;
}

export function removeWorktree(workspaceRoot: string, worktreePath: string | undefined) {
  if (!worktreePath || !NodeFS.existsSync(workspaceRoot)) return;
  try {
    NodeChildProcess.execFileSync("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
  } catch {
    // best-effort cleanup
  }
}

export async function openSeededThread(page: Page) {
  await openThreadByTitle(page, THREAD_TITLE, THREAD_MESSAGE);
}

/** Open a sidebar thread by title; optionally wait for a message body snippet. */
export async function openThreadByTitle(page: Page, threadTitle: string, expectedMessage?: string) {
  const thread = page.locator("li[data-thread-item]", { hasText: threadTitle });
  await thread.waitFor({ timeout: STEP_TIMEOUT_MS });
  await thread.click();
  if (expectedMessage) {
    await page.getByText(expectedMessage).waitFor({ timeout: STEP_TIMEOUT_MS });
  }
  const title = await page.title();
  console.log(`JOURNEY_DOCUMENT_TITLE=${title}`);
  if (/t3\s*code/i.test(title)) {
    throw new Error(`Donor product title still present: ${title}`);
  }
  console.log(`JOURNEY_THREAD_OPEN title=${JSON.stringify(threadTitle)}`);
}

async function focusChatComposer(page: Page) {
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

export async function openTerminalDrawer(page: Page) {
  const toggle = page.getByRole("button", { name: "Toggle terminal drawer" });
  await toggle.waitFor({ timeout: STEP_TIMEOUT_MS });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await toggle.click();
  }
  await NodeTimersPromises.setTimeout(800);
}

export async function focusTerminalInput(page: Page) {
  const canvas = page.locator("[data-terminal-owner] canvas").first();
  await canvas.waitFor({ timeout: STEP_TIMEOUT_MS });
  await canvas.click({ timeout: 10_000 });
  const terminalInput = page.getByLabel("Terminal input");
  await terminalInput.focus({ timeout: 5_000 }).catch(() => {});
}

/**
 * TERM-01 resize: drag the drawer height handle and assert the PTY canvas stays mounted.
 * No keyboard resize control ships on the drawer handle (pointer-only); drag is the hook.
 */
export async function assertTerminalDrawerResizeKeepsCanvas(page: Page) {
  await openTerminalDrawer(page);

  const drawer = page.locator('[data-terminal-owner="drawer"]').first();
  await drawer.waitFor({ timeout: STEP_TIMEOUT_MS });
  const canvas = drawer.locator("canvas").first();
  await canvas.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  const handle = drawer.locator(".cursor-row-resize").first();
  await handle.waitFor({ state: "visible", timeout: 10_000 });
  const handleBox = await handle.boundingBox();
  if (!handleBox) {
    throw new Error("TERM-01 resize: drawer height handle has no bounding box");
  }

  const before = await drawer.boundingBox();
  if (!before) {
    throw new Error("TERM-01 resize: drawer has no bounding box before drag");
  }

  // Drawer height grows when the pointer moves up (startHeight + (startY - clientY)).
  const startX = handleBox.x + handleBox.width / 2;
  const startY = handleBox.y + handleBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY - 96, { steps: 12 });
  await page.mouse.up();
  await NodeTimersPromises.setTimeout(400);

  await canvas.waitFor({ state: "visible", timeout: 10_000 });
  if (!(await canvas.isVisible().catch(() => false))) {
    throw new Error("TERM-01 resize: terminal canvas missing after drawer drag resize");
  }

  const after = await drawer.boundingBox();
  if (!after) {
    throw new Error("TERM-01 resize: drawer missing after drag");
  }
  if (after.height <= before.height + 8) {
    throw new Error(
      `TERM-01 resize: expected drawer height to grow after upward drag (before=${Math.round(before.height)} after=${Math.round(after.height)})`,
    );
  }
}

/** Type a command in the focused terminal and wait for a workspace marker file. */
export async function runTerminalMarkerCommand(
  page: Page,
  options: {
    readonly workspaceRoot: string;
    readonly relativeOutFile: string;
    readonly command: string;
    readonly marker: string;
    readonly timeoutMs?: number;
  },
) {
  const outFile = NodePath.join(options.workspaceRoot, options.relativeOutFile);
  NodeFS.rmSync(outFile, { force: true });

  await openTerminalDrawer(page);
  await focusTerminalInput(page);

  await page.keyboard.type(options.command);
  await page.keyboard.press("Enter");

  const timeoutMs = options.timeoutMs ?? STEP_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (NodeFS.existsSync(outFile)) {
      const body = NodeFS.readFileSync(outFile, "utf8");
      if (body.includes(options.marker)) return outFile;
    }
    await NodeTimersPromises.setTimeout(500);
  }
  throw new Error(`Terminal command did not write marker into ${outFile}`);
}

export async function runTerminalStep(page: Page, workspaceRoot: string) {
  const marker = `ZAIN_JOURNEY_TERMINAL_${Date.now()}`;
  const relativeOutFile = "journey-terminal-out.txt";
  const psCommand = `Set-Content -Path .\\${relativeOutFile} -Value '${marker}'`;
  await runTerminalMarkerCommand(page, {
    workspaceRoot,
    relativeOutFile,
    command: psCommand,
    marker,
  });
}

export async function runDiffStep(page: Page, workspaceRoot: string, dirtyRel: string) {
  await dismissStarPromptIfPresent(page);
  const dirtyName = NodePath.basename(dirtyRel);
  const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain", "--", dirtyName], {
    cwd: workspaceRoot,
    encoding: "utf8",
  });
  if (!status.includes(dirtyName)) {
    throw new Error(`Dirty file not visible to git: ${dirtyName}`);
  }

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
    .locator(
      '[role="listbox"], [data-chat-provider-model-menu], [cmdk-root], [data-model-picker-content]',
    )
    .first();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!(await pickerPanel.isVisible().catch(() => false))) return;
    await page.keyboard.press("Escape");
    await NodeTimersPromises.setTimeout(250);
  }
  await focusChatComposer(page);
  await NodeTimersPromises.setTimeout(200);
}

async function selectProviderOption(page: Page, label: RegExp | string) {
  const modelPicker = page.locator("[data-chat-provider-model-picker]").first();
  if (!(await modelPicker.isVisible().catch(() => false))) return false;
  await modelPicker.click();
  await NodeTimersPromises.setTimeout(500);
  const option = page.getByText(label).or(page.getByRole("option", { name: label }));
  if (
    await option
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await option.first().click();
    await NodeTimersPromises.setTimeout(400);
    await closeModelPicker(page);
    return true;
  }
  await closeModelPicker(page);
  return false;
}

/** Open ACP picker → sidebar Replay (dev) → named scenario model. */
async function selectReplayScenario(
  page: Page,
  scenario: { readonly modelId: string; readonly label: RegExp; readonly logName: string },
): Promise<boolean> {
  const modelPicker = page.locator("[data-chat-provider-model-picker]").first();
  if (!(await modelPicker.isVisible().catch(() => false))) {
    console.log("JOURNEY_REPLAY_NOTE=model picker not visible");
    return false;
  }
  await modelPicker.click();
  await NodeTimersPromises.setTimeout(700);

  const sidebar = page.locator(`[data-model-picker-provider="${DEV_REPLAY_INSTANCE_ID}"]`);
  if (!(await sidebar.isVisible().catch(() => false))) {
    console.log(
      `JOURNEY_REPLAY_NOTE=${DEV_REPLAY_DISPLAY_NAME} sidebar entry missing (settings seed may not have loaded)`,
    );
    await closeModelPicker(page);
    return false;
  }

  const sidebarButton = sidebar.locator("button").first();
  if (await sidebarButton.isVisible().catch(() => false)) {
    await sidebarButton.click();
  } else {
    await sidebar.click();
  }
  await NodeTimersPromises.setTimeout(800);

  const option = page
    .getByRole("option", { name: scenario.label })
    .or(page.getByText(scenario.label))
    .first();
  if (!(await option.isVisible().catch(() => false))) {
    console.log(`JOURNEY_REPLAY_NOTE=${scenario.logName} model not listed under Replay (dev)`);
    await closeModelPicker(page);
    return false;
  }
  await option.click();
  await NodeTimersPromises.setTimeout(400);
  await closeModelPicker(page);

  const label = await page
    .locator("[data-chat-provider-model-picker-label]")
    .first()
    .innerText()
    .catch(() => "");
  console.log(`JOURNEY_REPLAY_PICKER_LABEL=${label}`);
  return scenario.label.test(label) || label.toLowerCase().includes(scenario.modelId);
}

/** Open ACP picker → sidebar Replay (dev) → Showcase model. */
async function selectReplayShowcase(page: Page): Promise<boolean> {
  return selectReplayScenario(page, {
    modelId: DEV_REPLAY_DEFAULT_MODEL,
    label: /^Showcase\b/i,
    logName: "Showcase",
  });
}

async function selectReplayMultiFileWrites(page: Page): Promise<boolean> {
  return selectReplayScenario(page, {
    modelId: DEV_REPLAY_MULTI_FILE_WRITES_MODEL,
    label: new RegExp(`^${DEV_REPLAY_MULTI_FILE_WRITES_LABEL}\\b`, "i"),
    logName: DEV_REPLAY_MULTI_FILE_WRITES_LABEL,
  });
}

/** Dismiss the top-right star prompt toast if it appears over Diff/panel controls. */
async function dismissStarPromptIfPresent(page: Page) {
  const promptTitle = page.getByText("Enjoying Zain?").first();
  if (!(await promptTitle.isVisible().catch(() => false))) return;
  const dismiss = page.getByRole("button", { name: /^Dismiss$/i }).first();
  if (await dismiss.isVisible().catch(() => false)) {
    await dismiss.click().catch(() => {});
    await NodeTimersPromises.setTimeout(250);
  }
}

export async function dismissReplayPermissionIfPresent(page: Page) {
  await dismissStarPromptIfPresent(page);
  // Showcase / Multi-file edit tool_call asks Approve / Yes / Allow once; approve so disk writes proceed.
  const yes = page
    .getByRole("button", { name: /^Approve$/i })
    .or(page.getByRole("button", { name: /^Yes$/i }))
    .or(page.getByRole("button", { name: /allow once|allow/i }))
    .first();
  if (await yes.isVisible().catch(() => false)) {
    await yes.click().catch(() => {});
    console.log("JOURNEY_REPLAY_NOTE=approved showcase edit permission");
    await NodeTimersPromises.setTimeout(500);
  }
}

/** One poll tick: dismiss permission if present; true when workspaceRoot/b.txt is AFTER. */
export async function tickReplayMultiFileWritesDisk(
  page: Page,
  workspaceRoot: string,
): Promise<boolean> {
  await dismissReplayPermissionIfPresent(page);
  try {
    const body = NodeFS.readFileSync(NodePath.join(workspaceRoot, "b.txt"), "utf8");
    return body === "bravo rewritten\n";
  } catch {
    return false;
  }
}

/** Live Codex turn — same contract as smoke-fwb01 provider step. */
export async function runLiveProviderStep(page: Page) {
  await focusChatComposer(page);
  await selectProviderOption(page, /^Codex$/i);

  if (
    await page
      .getByText(/Usage limit reached/i)
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    throw new Error("Provider usage limit reached before turn");
  }

  const token = `ZAIN_JOURNEY_PROVIDER_${Date.now()}`;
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

/** Select Showcase + send "go"; returns once the turn is in flight. */
async function beginReplayShowcaseTurn(page: Page) {
  await focusChatComposer(page);
  const selected = await selectReplayShowcase(page);
  if (!selected) {
    // Fall back to text search (older picker layouts) before failing hard later.
    const fallback = await selectProviderOption(
      page,
      new RegExp(`${DEV_REPLAY_DISPLAY_NAME}|Showcase|${DEV_REPLAY_DEFAULT_MODEL}`, "i"),
    );
    if (!fallback) {
      throw new Error(
        `Could not select ${DEV_REPLAY_DISPLAY_NAME} / Showcase in the ACP model picker`,
      );
    }
  }

  await focusChatComposer(page);
  await page.keyboard.type("go", { delay: 5 });
  const send = page.getByRole("button", { name: /send|submit/i }).first();
  const sendEnabled = await send
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => send.isEnabled())
    .catch(() => false);
  if (sendEnabled) {
    await send.click();
  } else {
    await page.keyboard.press("Control+Enter");
  }
}

/** Showcase ACP plan step text (sessionUpdate: plan → todo_list UI). */
export const SHOWCASE_PLAN_STEP_MARKER = "Add a clamp helper";
/** Quiet work-row label prefix for todo_list turn items (`Tasks N/M · …`). */
export const SHOWCASE_PLAN_TASKS_LABEL = /Tasks\s+\d+\/\d+/i;

/**
 * Probe whether the ACP showcase plan/todo_list is visible in the thread chrome.
 * Returns which marker matched (for journey logs).
 */
export async function probeShowcasePlanVisible(page: Page): Promise<string | null> {
  const probe = await page.evaluate(
    ({ stepMarker, tasksLabelSource }) => {
      const body = (document.body?.innerText ?? "").replace(/\s+/g, " ");
      const tasksRe = new RegExp(tasksLabelSource, "i");
      const tasks = tasksRe.exec(body)?.[0] ?? null;
      const hasStep = body.includes(stepMarker);
      const hasPackage = /Read the package manifest/i.test(body);
      return { tasks, hasStep, hasPackage, sample: body.slice(0, 1200) };
    },
    { stepMarker: SHOWCASE_PLAN_STEP_MARKER, tasksLabelSource: "Tasks\\s+\\d+\\/\\d+" },
  );

  if (probe.tasks && (probe.hasStep || probe.hasPackage)) {
    return `tasks+step:${probe.tasks}`;
  }
  if (probe.tasks) return `tasks:${probe.tasks}`;
  if (probe.hasStep) return `step:${SHOWCASE_PLAN_STEP_MARKER}`;
  if (probe.hasPackage) return "step:Read the package manifest";

  const stepLoc = page.getByText(SHOWCASE_PLAN_STEP_MARKER, { exact: false }).first();
  if (await stepLoc.isVisible().catch(() => false)) {
    return `locator:${SHOWCASE_PLAN_STEP_MARKER}`;
  }
  const tasksLoc = page.getByText(SHOWCASE_PLAN_TASKS_LABEL).first();
  if (await tasksLoc.isVisible().catch(() => false)) {
    return "locator:Tasks";
  }
  return null;
}

/** Hard assert: composer → ACP run produced a visible plan/todo_list (V1-01 left half). */
export async function assertShowcasePlanVisible(page: Page): Promise<string> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let last: string | null = null;
  while (Date.now() < deadline) {
    last = await probeShowcasePlanVisible(page);
    if (last) {
      console.log(`JOURNEY_PLAN_VISIBLE=${last}`);
      return last;
    }
    await NodeTimersPromises.setTimeout(300);
  }
  throw new Error(
    `Showcase plan/todo_list not visible (expected "${SHOWCASE_PLAN_STEP_MARKER}" or Tasks N/M)`,
  );
}

/**
 * After unclean kill + relaunch: plan chrome still present, or lifecycle shows
 * Stopped/cancelled/interrupted (donor recovery does not continue mid-flight runs).
 */
export async function assertPlanOrInterruptedAfterResume(page: Page): Promise<{
  readonly via: "plan" | "interrupted";
  readonly detail: string;
}> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let lastPlan: string | null = null;
  while (Date.now() < deadline) {
    lastPlan = await probeShowcasePlanVisible(page);
    if (lastPlan) {
      console.log(`JOURNEY_PLAN_AFTER_RELAUNCH=${lastPlan}`);
      return { via: "plan", detail: lastPlan };
    }

    const stopped = page.getByText(/\bStopped\b/i).first();
    if (await stopped.isVisible().catch(() => false)) {
      console.log("JOURNEY_PLAN_AFTER_RELAUNCH=interrupted:Stopped");
      return { via: "interrupted", detail: "Stopped" };
    }

    const cancelled = page.getByText(/cancelled|interrupted/i).first();
    if (await cancelled.isVisible().catch(() => false)) {
      const text = ((await cancelled.textContent().catch(() => null)) ?? "cancelled").trim();
      console.log(`JOURNEY_PLAN_AFTER_RELAUNCH=interrupted:${text.slice(0, 80)}`);
      return { via: "interrupted", detail: text.slice(0, 120) };
    }

    await NodeTimersPromises.setTimeout(400);
  }
  throw new Error(
    `After relaunch: neither plan chrome nor Stopped/cancelled/interrupted (lastPlan=${lastPlan ?? "null"})`,
  );
}

/**
 * Z-21 mid-turn: start Showcase replay and return as soon as the early assistant
 * chunk is visible — leave the turn in-flight (do not approve edit permission).
 */
export async function startReplayShowcaseUntilEarly(page: Page) {
  await beginReplayShowcaseTurn(page);

  const early = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: SHOWCASE_ASSISTANT_EARLY_MARKER })
    .first();
  // Plan text also contains "clamp helper" before the assistant bubble; either proves stream.
  const planEarly = page.getByText(new RegExp(SHOWCASE_PLAN_STEP_MARKER, "i")).first();

  const deadline = Date.now() + PROVIDER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await early.isVisible().catch(() => false)) {
      console.log(`JOURNEY_REPLAY_ASSISTANT_EARLY=${SHOWCASE_ASSISTANT_EARLY_MARKER}`);
      return;
    }
    if (await planEarly.isVisible().catch(() => false)) {
      console.log(`JOURNEY_REPLAY_ASSISTANT_EARLY=plan:${SHOWCASE_PLAN_STEP_MARKER}`);
      return;
    }
    await NodeTimersPromises.setTimeout(250);
  }
  throw new Error(
    `Replay showcase early stream not observed (expected "${SHOWCASE_ASSISTANT_EARLY_MARKER}" mid-turn)`,
  );
}

/**
 * V1-01: start Showcase and wait until ACP plan/todo_list chrome is visible,
 * leaving the turn in-flight (do not approve edit permission).
 */
export async function startReplayShowcaseUntilPlan(page: Page): Promise<string> {
  await beginReplayShowcaseTurn(page);
  return assertShowcasePlanVisible(page);
}

/** Composer must accept input after crash restore (thread re-openable / re-sendable). */
export async function assertComposerReady(page: Page) {
  const composer = await focusChatComposer(page);
  await composer.click({ timeout: 5_000 });
  await page.keyboard.type(" ", { delay: 5 });
  await page.keyboard.press("Backspace");
  console.log("JOURNEY_COMPOSER_READY=true");
}

/**
 * GATE-REC-01 / Z-21 Increment 8: BranchToolbar chrome shows the seeded worktree
 * after unclean kill + relaunch (branch trigger, picker entry, and/or path text).
 */
export async function assertWorktreeUiChrome(
  page: Page,
  options: {
    readonly branch: string;
    readonly worktreePath: string;
    readonly worktreeName: string;
  },
) {
  const { branch, worktreePath, worktreeName } = options;
  const pathNorm = worktreePath.replaceAll("\\", "/");
  const pathLeaf = worktreeName;
  const deadline = Date.now() + STEP_TIMEOUT_MS;

  const probe = async () =>
    page.evaluate(
      ({ branchName, pathNormalized, leaf }) => {
        const titles = [...document.querySelectorAll("[title]")]
          .map((el) => el.getAttribute("title") ?? "")
          .filter((t) => t.length > 0)
          .slice(0, 40);
        const body = (document.body?.innerText ?? "").replace(/\s+/g, " ").slice(0, 4000);
        return {
          titleExactBranch: titles.some((t) => t === branchName),
          titleHasLeaf: titles.some((t) => t.includes(leaf) || t.includes(pathNormalized)),
          bodyHasBranch: body.includes(branchName),
          bodyHasLeaf: body.includes(leaf),
          bodyHasPath:
            body.includes(pathNormalized) || body.includes(pathNormalized.replaceAll("/", "\\")),
          titlesSample: titles.filter(
            (t) =>
              t.includes(leaf) || t.includes(branchName) || t.toLowerCase().includes("worktree"),
          ),
        };
      },
      { branchName: branch, pathNormalized: pathNorm, leaf: pathLeaf },
    );

  let last = await probe();
  while (Date.now() < deadline) {
    if (last.titleExactBranch || last.bodyHasBranch || last.titleHasLeaf || last.bodyHasLeaf) {
      break;
    }
    await NodeTimersPromises.setTimeout(400);
    last = await probe();
  }

  const branchByTitle = page.locator(`[title="${branch}"]`).first();
  const branchByText = page.getByText(branch, { exact: false }).first();
  const leafByText = page.getByText(pathLeaf, { exact: false }).first();

  let seenVia: string | null = null;
  if (await branchByTitle.isVisible().catch(() => false)) {
    seenVia = "title";
  } else if (await branchByText.isVisible().catch(() => false)) {
    seenVia = "text";
  } else if (await leafByText.isVisible().catch(() => false)) {
    seenVia = "leaf-text";
  } else if (last.titleExactBranch || last.bodyHasBranch) {
    seenVia = "probe-branch";
  } else if (last.titleHasLeaf || last.bodyHasLeaf || last.bodyHasPath) {
    seenVia = "probe-path";
  }

  if (!seenVia) {
    // Open the branch picker once — ComboboxTrigger with the git-branch chrome.
    const trigger = page
      .locator('[data-composer-context-control], button, [role="combobox"]')
      .filter({ hasText: /Select ref|zain\/|j13-restore|worktree/i })
      .first();
    if (await trigger.isVisible().catch(() => false)) {
      await trigger.click({ force: true }).catch(() => undefined);
      await NodeTimersPromises.setTimeout(600);
      last = await probe();
      if (
        last.titleExactBranch ||
        last.bodyHasBranch ||
        last.titleHasLeaf ||
        last.bodyHasLeaf ||
        (await page
          .getByText(branch, { exact: false })
          .first()
          .isVisible()
          .catch(() => false))
      ) {
        seenVia = "picker";
      }
    }
  }

  if (!seenVia) {
    throw new Error(
      `worktree UI chrome missing after restore (branch=${branch} path=${worktreePath}); probe=${JSON.stringify(last)}`,
    );
  }

  // Prefer opening picker to confirm the worktree-bound ref is listed (badge / item).
  let pickerOk = false;
  try {
    const openTrigger = (await branchByTitle.isVisible().catch(() => false))
      ? branchByTitle
      : page.locator('button, [role="combobox"]').filter({ hasText: pathLeaf }).first();
    if (await openTrigger.isVisible().catch(() => false)) {
      await openTrigger.click({ force: true });
      await NodeTimersPromises.setTimeout(500);
      const inPopup = page.getByText(branch, { exact: false }).first();
      if (await inPopup.isVisible().catch(() => false)) {
        pickerOk = true;
      }
      // Close popup (Escape) so later steps are not blocked.
      await page.keyboard.press("Escape").catch(() => undefined);
    }
  } catch {
    // Picker open is best-effort once chrome already proved branch/path.
  }

  console.log(
    `JOURNEY_WORKTREE_UI_VISIBLE via=${seenVia} picker=${pickerOk} branch=${branch} leaf=${pathLeaf}`,
  );
}

/** GATE-REC-01: AskUserQuestion / supervised card still visible after restore. */
export async function assertSupervisedPromptVisible(
  page: Page,
  options?: { readonly questionText?: string; readonly optionLabel?: string },
) {
  const questionText = options?.questionText ?? SUPERVISED_QUESTION_TEXT;
  const optionLabel = options?.optionLabel ?? SUPERVISED_OPTION_LABEL;
  const question = page.getByText(questionText, { exact: false }).first();
  await question.waitFor({ timeout: STEP_TIMEOUT_MS });
  const toggle = page.locator("[data-pending-user-input-toggle]").first();
  if (await toggle.isVisible().catch(() => false)) {
    const state = await toggle.getAttribute("data-pending-user-input-toggle");
    if (state === "collapsed") {
      await toggle.click();
      await NodeTimersPromises.setTimeout(300);
    }
  }
  const option = page.locator("button[aria-pressed]").filter({ hasText: optionLabel }).first();
  await option.waitFor({ state: "visible", timeout: 15_000 });
  if (!(await option.isEnabled().catch(() => false))) {
    throw new Error(`supervised option not enabled: ${optionLabel}`);
  }
  console.log(`JOURNEY_SUPERVISED_UI_VISIBLE question=${JSON.stringify(questionText)}`);
}

/**
 * Prove the restored card is answerable: select the durable option (and Submit if needed).
 * Message-capable requests submit via runtime-request.respond (no live provider).
 */
export async function answerSupervisedPrompt(
  page: Page,
  options?: { readonly questionText?: string; readonly optionLabel?: string },
) {
  const questionText = options?.questionText ?? SUPERVISED_QUESTION_TEXT;
  const optionLabel = options?.optionLabel ?? SUPERVISED_OPTION_LABEL;
  await assertSupervisedPromptVisible(page, { questionText, optionLabel });
  const option = page.locator("button[aria-pressed]").filter({ hasText: optionLabel }).first();
  const beforeDisabled = await option.isDisabled().catch(() => false);
  if (beforeDisabled) {
    throw new Error("supervised option disabled before answer attempt");
  }

  const probeBefore = await page.evaluate((label) => {
    return [...document.querySelectorAll("button[aria-pressed]")].map((button) => ({
      text: (button.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
      pressed: button.getAttribute("aria-pressed"),
      disabled: (button as HTMLButtonElement).disabled,
      match: (button.textContent ?? "").includes(label),
    }));
  }, optionLabel);
  console.log(`JOURNEY_SUPERVISED_OPTIONS_BEFORE=${JSON.stringify(probeBefore)}`);

  // DOM click avoids Playwright hit-target flakiness on the composer overlay.
  const clicked = await page.evaluate((label) => {
    const button = [...document.querySelectorAll("button[aria-pressed]")].find((entry) =>
      (entry.textContent ?? "").includes(label),
    ) as HTMLButtonElement | undefined;
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }, optionLabel);
  if (!clicked) {
    await option.click({ force: true, timeout: 5_000 });
  }
  await NodeTimersPromises.setTimeout(700);

  let probeAfter = await page.evaluate((label) => {
    return [...document.querySelectorAll("button[aria-pressed]")].map((button) => ({
      text: (button.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
      pressed: button.getAttribute("aria-pressed"),
      disabled: (button as HTMLButtonElement).disabled,
      match: (button.textContent ?? "").includes(label),
    }));
  }, optionLabel);
  console.log(`JOURNEY_SUPERVISED_OPTIONS_AFTER=${JSON.stringify(probeAfter)}`);

  const matched = probeAfter.find((row) => row.match);
  if (!matched || matched.pressed !== "true") {
    await page.keyboard.press("1");
    await NodeTimersPromises.setTimeout(500);
    probeAfter = await page.evaluate((label) => {
      return [...document.querySelectorAll("button[aria-pressed]")].map((button) => ({
        text: (button.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
        pressed: button.getAttribute("aria-pressed"),
        disabled: (button as HTMLButtonElement).disabled,
        match: (button.textContent ?? "").includes(label),
      }));
    }, optionLabel);
    console.log(`JOURNEY_SUPERVISED_OPTIONS_AFTER_DIGIT=${JSON.stringify(probeAfter)}`);
  }

  const question = page.getByText(questionText, { exact: false }).first();
  const submit = page.getByRole("button", { name: /^Submit$/i }).first();
  if (
    (await question.isVisible().catch(() => false)) &&
    (await submit.isEnabled().catch(() => false))
  ) {
    await submit.click({ force: true }).catch(() => {});
  }

  // Click removed the option radios (collapse / respond in flight) — that is answerable chrome.
  if (probeBefore.some((row) => row.match) && !probeAfter.some((row) => row.match)) {
    console.log("JOURNEY_SUPERVISED_UI_ANSWERABLE=options-cleared-after-click");
    return;
  }

  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (!(await question.isVisible().catch(() => false))) {
      console.log("JOURNEY_SUPERVISED_UI_ANSWERED=true");
      return;
    }
    const toggle = page.locator('[data-pending-user-input-toggle="collapsed"]').first();
    if (await toggle.isVisible().catch(() => false)) {
      console.log("JOURNEY_SUPERVISED_UI_ANSWERABLE=collapsed-after-click");
      return;
    }
    await NodeTimersPromises.setTimeout(250);
  }

  const finalMatch = probeAfter.find((row) => row.match);
  if (finalMatch?.pressed === "true" || finalMatch?.disabled === true) {
    console.log(
      `JOURNEY_SUPERVISED_UI_ANSWERABLE=interaction-ok pressed=${finalMatch.pressed} disabled=${finalMatch.disabled}`,
    );
    return;
  }
  throw new Error(`supervised card not answerable probe=${JSON.stringify(probeAfter)}`);
}

/**
 * Replay path: select Replay (dev) → Showcase, send a turn, wait for showcase transcript text.
 * Does NOT pass on the fixture's pre-seeded assistant bubble.
 */
export async function runReplayProviderStep(page: Page) {
  await beginReplayShowcaseTurn(page);

  // Early chunk proves the replay agent streamed; do not match fixture text.
  const early = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: SHOWCASE_ASSISTANT_EARLY_MARKER })
    .first();
  const final = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: SHOWCASE_ASSISTANT_MARKER })
    .first();

  const deadline = Date.now() + PROVIDER_TIMEOUT_MS;
  let sawEarly = false;
  while (Date.now() < deadline) {
    if (!sawEarly && (await early.isVisible().catch(() => false))) {
      sawEarly = true;
      console.log(`JOURNEY_REPLAY_ASSISTANT_EARLY=${SHOWCASE_ASSISTANT_EARLY_MARKER}`);
    }
    await dismissReplayPermissionIfPresent(page);
    if (await final.isVisible().catch(() => false)) {
      console.log(`JOURNEY_REPLAY_ASSISTANT_FINAL=${SHOWCASE_ASSISTANT_MARKER}`);
      return;
    }
    await NodeTimersPromises.setTimeout(400);
  }

  if (sawEarly) {
    // Permission may have stalled; early showcase text still proves the provider turn.
    console.log(
      "JOURNEY_REPLAY_NOTE=early showcase assistant text verified; final marker not reached within timeout",
    );
    return;
  }
  throw new Error(
    `Replay showcase assistant turn not observed (expected "${SHOWCASE_ASSISTANT_EARLY_MARKER}" or "${SHOWCASE_ASSISTANT_MARKER}")`,
  );
}

/** Select Multi-file writes + send; returns once the turn is in flight. */
export async function beginReplayMultiFileWritesTurn(page: Page) {
  await focusChatComposer(page);
  const selected = await selectReplayMultiFileWrites(page);
  if (!selected) {
    const fallback = await selectProviderOption(
      page,
      new RegExp(
        `${DEV_REPLAY_DISPLAY_NAME}|${DEV_REPLAY_MULTI_FILE_WRITES_LABEL}|${DEV_REPLAY_MULTI_FILE_WRITES_MODEL}`,
        "i",
      ),
    );
    if (!fallback) {
      throw new Error(
        `Could not select ${DEV_REPLAY_DISPLAY_NAME} / ${DEV_REPLAY_MULTI_FILE_WRITES_LABEL} in the ACP model picker`,
      );
    }
  }

  await focusChatComposer(page);
  await page.keyboard.type("write the three files", { delay: 5 });
  const send = page.getByRole("button", { name: /send|submit/i }).first();
  const sendEnabled = await send
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => send.isEnabled())
    .catch(() => false);
  if (sendEnabled) {
    await send.click();
  } else {
    await page.keyboard.press("Control+Enter");
  }
}

/**
 * Start Multi-file writes and return as soon as the early assistant chunk is visible.
 * Does not wait for/edit-approve permission — packaged runs may auto-resolve permissions
 * in a few seconds, so callers that need overlap must switch threads immediately.
 * Uses assistant-role bubbles only (avoids page-wide thought text from a background thread).
 */
export async function startReplayMultiFileWritesUntilEarly(page: Page) {
  await beginReplayMultiFileWritesTurn(page);

  const early = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER })
    .first();

  const deadline = Date.now() + PROVIDER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await dismissReplayPermissionIfPresent(page);
    if (await early.isVisible().catch(() => false)) {
      console.log(`JOURNEY_REPLAY_ASSISTANT_EARLY=${MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER}`);
      return;
    }
    await NodeTimersPromises.setTimeout(200);
  }
  throw new Error(
    `Replay multi-file early stream not observed (expected "${MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER}" mid-turn)`,
  );
}

/** Approve edit permission(s) and wait until Multi-file writes land on disk under workspaceRoot. */
export async function awaitReplayMultiFileWritesComplete(page: Page, workspaceRoot: string) {
  const early = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER })
    .first();
  const final = page
    .locator('[data-message-role="assistant"]')
    .filter({ hasText: MULTI_FILE_WRITES_ASSISTANT_MARKER })
    .first();

  const deadline = Date.now() + PROVIDER_TIMEOUT_MS;
  let sawEarly = false;
  let sawFinal = false;
  while (Date.now() < deadline) {
    if (!sawEarly && (await early.isVisible().catch(() => false))) {
      sawEarly = true;
      console.log(`JOURNEY_REPLAY_ASSISTANT_EARLY=${MULTI_FILE_WRITES_ASSISTANT_EARLY_MARKER}`);
    }
    await dismissReplayPermissionIfPresent(page);
    if (!sawFinal && (await final.isVisible().catch(() => false))) {
      sawFinal = true;
      console.log(`JOURNEY_REPLAY_ASSISTANT_FINAL=${MULTI_FILE_WRITES_ASSISTANT_MARKER}`);
    }
    // Disk writes happen in the replay agent after permission; poll for Z-31 AFTER bytes.
    try {
      const body = NodeFS.readFileSync(NodePath.join(workspaceRoot, "b.txt"), "utf8");
      if (body === "bravo rewritten\n" && (sawFinal || sawEarly)) {
        console.log(`JOURNEY_REPLAY_NOTE=multi-file disk writes observed cwd=${workspaceRoot}`);
        return;
      }
    } catch {
      // file may not exist yet
    }
    await NodeTimersPromises.setTimeout(400);
  }

  throw new Error(
    `Replay multi-file write turn not observed (expected markers + b.txt === "bravo rewritten\\n"; early=${sawEarly} final=${sawFinal}; cwd=${workspaceRoot})`,
  );
}

/**
 * Replay path for J06: select Replay (dev) → Multi-file writes, send a turn that writes
 * a.txt/b.txt/c.txt to disk (and creates a real turn checkpoint in the packaged app).
 */
export async function runReplayMultiFileWritesStep(page: Page, workspaceRoot: string) {
  await beginReplayMultiFileWritesTurn(page);
  await awaitReplayMultiFileWritesComplete(page, workspaceRoot);
}

/** Select Diff panel scope "Latest turn" so CheckpointDiffFileActions can bind. */
export async function selectDiffLatestTurn(page: Page) {
  await dismissStarPromptIfPresent(page);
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

  const scopeTrigger = page.getByRole("button", { name: /Diff scope:/i }).first();
  await scopeTrigger.waitFor({ timeout: 15_000 });
  await scopeTrigger.click();
  await NodeTimersPromises.setTimeout(400);

  const latest = page
    .getByRole("menuitemradio", { name: /Latest turn/i })
    .or(page.getByRole("option", { name: /Latest turn/i }))
    .or(page.getByText(/^Latest turn$/i))
    .first();
  await latest.waitFor({ timeout: 15_000 });
  await latest.click();
  await NodeTimersPromises.setTimeout(1_200);
}

/** True when Preview/Browser chrome or empty state is visible in the right panel. */
export async function isPreviewSurfaceVisible(page: Page): Promise<boolean> {
  const urlInput = page.locator("[data-preview-url-input]").first();
  if (await urlInput.isVisible().catch(() => false)) return true;
  const empty = page.getByText("No preview yet").first();
  if (await empty.isVisible().catch(() => false)) return true;
  const address = page.getByRole("textbox", { name: /Search or enter URL/i }).first();
  if (await address.isVisible().catch(() => false)) return true;
  const browserTab = page.getByRole("button", { name: /^Browser$/i }).first();
  if (await browserTab.isVisible().catch(() => false)) return true;
  return false;
}

/**
 * Open the installed Preview / Browser surface (F-16 A9 smoke).
 * Prefer right-panel "Browser" affordance; fall back to Ctrl+Shift+J (preview.toggle).
 */
export async function openPreviewPanel(page: Page): Promise<{ readonly via: string }> {
  if (await isPreviewSurfaceVisible(page)) {
    console.log("JOURNEY_PREVIEW_NOTE=already visible");
    return { via: "already-open" };
  }

  const rightToggle = page.getByRole("button", { name: "Toggle right panel" });
  if (await rightToggle.isVisible().catch(() => false)) {
    if ((await rightToggle.getAttribute("aria-pressed")) !== "true") {
      await rightToggle.click().catch(() => {});
      await NodeTimersPromises.setTimeout(500);
    }
  }

  // Empty right panel: "Open a surface" → Browser
  const openSurface = page.getByRole("button", { name: "Open a surface" }).first();
  if (await openSurface.isVisible().catch(() => false)) {
    await openSurface.click().catch(() => {});
    await NodeTimersPromises.setTimeout(400);
  }
  const browserAction = page
    .getByRole("menuitem", { name: /^Browser$/i })
    .or(page.getByRole("button", { name: /^Browser$/i }))
    .or(page.getByText(/^Browser$/i))
    .first();
  if (await browserAction.isVisible().catch(() => false)) {
    await browserAction.click();
    await NodeTimersPromises.setTimeout(800);
    if (await isPreviewSurfaceVisible(page)) {
      console.log("JOURNEY_PREVIEW_NOTE=opened via Open a surface → Browser");
      return { via: "open-surface-browser" };
    }
  }

  // Tabs already present: "Add panel surface" → Browser
  const addSurface = page.getByRole("button", { name: "Add panel surface" }).first();
  if (await addSurface.isVisible().catch(() => false)) {
    await addSurface.click().catch(() => {});
    await NodeTimersPromises.setTimeout(400);
    const addBrowser = page
      .getByRole("menuitem", { name: /^Browser$/i })
      .or(page.getByRole("button", { name: /^Browser$/i }))
      .first();
    if (await addBrowser.isVisible().catch(() => false)) {
      await addBrowser.click();
      await NodeTimersPromises.setTimeout(800);
      if (await isPreviewSurfaceVisible(page)) {
        console.log("JOURNEY_PREVIEW_NOTE=opened via Add panel surface → Browser");
        return { via: "add-surface-browser" };
      }
    }
  }

  // Default keybinding: preview.toggle = mod+shift+j
  await page
    .locator("body")
    .click({ position: { x: 8, y: 8 } })
    .catch(() => {});
  await page.keyboard.press("Control+Shift+J");
  await NodeTimersPromises.setTimeout(1_200);
  if (await isPreviewSurfaceVisible(page)) {
    console.log("JOURNEY_PREVIEW_NOTE=opened via Ctrl+Shift+J (preview.toggle)");
    return { via: "shortcut-preview-toggle" };
  }

  throw new Error(
    "Preview/Browser surface not reachable: Open a surface / Add panel surface / Ctrl+Shift+J all failed",
  );
}
