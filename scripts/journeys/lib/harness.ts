// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Playwright-for-Electron launch helpers, screenshots, and result JSON (Z-30). */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import { patchFixtureDb } from "./fixture-db.ts";
import { seedReplayProviderSettings, resolveRepoRoot } from "./replay-provider.ts";
import type { JourneyResult, LaunchContext, ProviderMode, StepStatus } from "./types.ts";

export const STEP_TIMEOUT_MS = 90_000;
export const PROVIDER_TIMEOUT_MS = 180_000;

export const THREAD_TITLE = "Release launch check";
export const THREAD_MESSAGE = "The release opens and shows this thread.";

export function parseProviderMode(values: { replay?: boolean; live?: boolean }): ProviderMode {
  if (values.replay && values.live) {
    throw new Error("Pass only one of --replay or --live");
  }
  if (values.replay) return "replay";
  if (values.live) return "live";
  return "none";
}

export function createLaunchContext(options: {
  readonly executable: string;
  readonly workspace: string;
  readonly artifactsDir: string;
  readonly providerMode: ProviderMode;
  readonly projectTitle?: string;
  readonly worktreePath?: string;
  readonly branch?: string;
}): LaunchContext {
  if (!NodeFS.existsSync(options.executable)) {
    throw new Error(`Executable missing: ${options.executable}`);
  }
  if (!NodeFS.existsSync(options.workspace)) {
    throw new Error(`Workspace missing: ${options.workspace}`);
  }

  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-journey-"));
  const zainHome = NodePath.join(home, "zain");
  NodeFS.mkdirSync(NodePath.join(zainHome, "userdata"), { recursive: true });
  const targetDb = NodePath.join(zainHome, "userdata/statev2.sqlite");
  patchFixtureDb(targetDb, options.workspace, {
    projectTitle: options.projectTitle,
    ...(options.worktreePath != null && options.branch != null
      ? { worktreePath: options.worktreePath, branch: options.branch }
      : {}),
  });

  if (options.providerMode === "replay") {
    seedReplayProviderSettings({ zainHome });
  }

  NodeFS.mkdirSync(options.artifactsDir, { recursive: true });

  return {
    home,
    zainHome,
    targetDb,
    artifactsDir: options.artifactsDir,
    executable: options.executable,
    workspace: options.workspace,
    providerMode: options.providerMode,
    repoRoot: resolveRepoRoot(),
  };
}

export async function launchInstalledApp(
  ctx: LaunchContext,
): Promise<{ readonly app: ElectronApplication; readonly page: Page }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: NodePath.join(ctx.home, ".config"),
    XDG_DATA_HOME: NodePath.join(ctx.home, ".local/share"),
    ZAIN_HOME: ctx.zainHome,
    ZAIN_TELEMETRY_ENABLED: "false",
    ZAIN_DISABLE_AUTO_UPDATE: "true",
  };
  if (ctx.providerMode === "live") {
    // Prefer ambient Codex login; never copy tokens into ZAIN_HOME.
    env.CODEX_HOME = process.env.CODEX_HOME ?? NodePath.join(NodeOS.homedir(), ".codex");
  }

  const app = await _electron.launch({
    executablePath: ctx.executable,
    args: ["--no-sandbox"],
    env,
    timeout: STEP_TIMEOUT_MS,
  });
  const page = await app.firstWindow({ timeout: STEP_TIMEOUT_MS });
  return { app, page };
}

export async function closeInstalledApp(app: ElectronApplication | undefined) {
  if (!app) return;
  const child = app.process();
  const closed = app.close().catch(() => {});
  await Promise.race([closed, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
  child.kill("SIGKILL");
}

/** Z-21 unclean kill: force Electron PID (no app.close). Then call killStrayInstalledZain. */
export async function killInstalledAppUnclean(app: ElectronApplication | undefined) {
  if (!app) return;
  const child = app.process();
  const pid = child.pid;
  console.log(`JOURNEY_KILL electronPid=${pid ?? "none"} harnessPid=${process.pid}`);
  // Do not taskkill /T while Playwright holds the app — that aborted the harness (exit 13).
  if (HostProcess.Platform.defaultValue() === "win32" && pid !== undefined) {
    NodeChildProcess.spawnSync("taskkill", ["/F", "/PID", String(pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // already dead
    }
  }
  await NodeTimersPromises.setTimeout(1_500, undefined, { ref: false });
}

/** Best-effort: stop leftover installed Zain.exe trees between journey steps. */
export function killStrayInstalledZain(executable: string) {
  const exeName = NodePath.basename(executable);
  if (HostProcess.Platform.defaultValue() !== "win32") return;
  NodeChildProcess.spawnSync("taskkill", ["/F", "/IM", exeName], {
    stdio: "ignore",
    windowsHide: true,
  });
  NodeChildProcess.spawnSync("taskkill", ["/F", "/IM", "zain-resource-monitor.exe"], {
    stdio: "ignore",
    windowsHide: true,
  });
}

export async function screenshot(page: Page, artifactsDir: string, name: string) {
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  await page
    .screenshot({ path: NodePath.join(artifactsDir, name), timeout: 10_000 })
    .catch(() => {});
}

export function markStep(results: Record<string, StepStatus>, step: string, status: StepStatus) {
  results[step] = status;
  console.log(`JOURNEY_STEP ${step}=${status}`);
}

export function writeJourneyResult(result: JourneyResult) {
  NodeFS.mkdirSync(result.artifactsDir, { recursive: true });
  const path = NodePath.join(result.artifactsDir, `${result.journey}-results.json`);
  NodeFS.writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  console.log(`JOURNEY_STATUS=${result.status}`);
  console.log(`JOURNEY_RESULTS=${JSON.stringify(result.results)}`);
  console.log(`JOURNEY_RESULT_JSON=${path}`);
}

export function cleanupLaunchHome(home: string) {
  try {
    NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.warn(
      `cleanupLaunchHome: ${error instanceof Error ? error.message : String(error)} (${home})`,
    );
  }
}
