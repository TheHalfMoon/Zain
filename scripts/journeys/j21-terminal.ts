// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// J21 / GATE-J21: integrated terminal shell matrix + hung-process kill on installed build.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import type { Page } from "playwright-core";

import {
  assertTerminalDrawerResizeKeepsCanvas,
  focusTerminalInput,
  openSeededThread,
  openTerminalDrawer,
  runTerminalMarkerCommand,
} from "./lib/fwb-steps.ts";
import {
  cleanupLaunchHome,
  closeInstalledApp,
  createLaunchContext,
  launchInstalledApp,
  markStep,
  screenshot,
  STEP_TIMEOUT_MS,
  writeJourneyResult,
} from "./lib/harness.ts";
import { startNetworkCaptureHook } from "./lib/network-capture.ts";
import { DEFAULT_INSTALLED_EXE } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    workspace: { type: "string" },
    "artifacts-dir": { type: "string" },
    "capture-network": { type: "boolean", default: false },
  },
});

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? "D:\\zain-build\\journey-j21\\run1",
);
const workspace = values.workspace ?? "D:\\zain-build\\journey-j01-workspace";

if (!NodeFS.existsSync(workspace)) {
  throw new Error(
    `Usage: j21-terminal.ts --workspace <git-repo> [--executable <Zain.exe>] [--artifacts-dir <dir>]\nWorkspace missing: ${workspace}`,
  );
}

const results: Record<string, StepStatus> = {
  launch: "FAIL",
  powershell: "FAIL",
  gitBash: "FAIL",
  wslShell: "FAIL",
  resize: "FAIL",
  killHung: "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "GATE-J21 / Z-30: terminal panel PowerShell + optional Git Bash / wsl.exe + TERM-01 drawer resize + hung kill.",
];
const capture = startNetworkCaptureHook({
  journey: "j21",
  artifactsDir,
  enabled: values["capture-network"] === true,
});

NodeFS.mkdirSync(artifactsDir, { recursive: true });

function resolveGitBashPath(): string | undefined {
  const fromEnv: string[] = [];
  try {
    const where = NodeChildProcess.execFileSync("where.exe", ["bash.exe"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of where.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) fromEnv.push(trimmed);
    }
  } catch {
    // where.exe miss is fine — fall through to typical paths
  }

  const typical = [
    NodePath.join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    NodePath.join(
      process.env["ProgramFiles"] ?? "C:\\Program Files",
      "Git",
      "usr",
      "bin",
      "bash.exe",
    ),
    NodePath.join(
      process.env["ProgramFiles(X86)"] ?? "C:\\Program Files (x86)",
      "Git",
      "bin",
      "bash.exe",
    ),
  ];

  const candidates = [...fromEnv, ...typical];
  for (const candidate of candidates) {
    // Prefer real Git Bash over the WSL stub at System32\bash.exe / WindowsApps.
    const normalized = candidate.replaceAll("/", "\\").toLowerCase();
    if (normalized.includes("\\windows\\system32\\bash.exe")) continue;
    if (normalized.includes("\\windowsapps\\bash.exe")) continue;
    if (NodeFS.existsSync(candidate)) return candidate;
  }

  // Last resort: any bash.exe that exists (may be WSL's bash launcher).
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveWsl():
  | { readonly available: true; readonly distro: string }
  | {
      readonly available: false;
      readonly reason: string;
    } {
  try {
    NodeChildProcess.execFileSync("where.exe", ["wsl.exe"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return { available: false, reason: "wsl.exe not on PATH" };
  }

  let listingBuf: Buffer;
  try {
    listingBuf = NodeChildProcess.execFileSync("wsl.exe", ["-l", "-q"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return {
      available: false,
      reason: `wsl.exe -l -q failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  // wsl.exe may emit UTF-16LE (NUL between chars) or plain UTF-8 depending on host/build.
  const looksUtf16 =
    listingBuf.length >= 2 && listingBuf[1] === 0 && listingBuf[0] !== 0 && listingBuf[0]! < 0x80;
  const listing = (
    looksUtf16 ? listingBuf.toString("utf16le") : listingBuf.toString("utf8")
  ).replace(/\0/g, "");

  const distros = listing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (distros.length === 0) {
    return { available: false, reason: "wsl.exe present but no distros listed by wsl -l -q" };
  }
  return { available: true, distro: distros[0]! };
}

function toWslPath(windowsPath: string): string {
  const resolved = NodePath.resolve(windowsPath);
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(resolved);
  if (!match) return resolved.replaceAll("\\", "/");
  return `/mnt/${match[1]!.toLowerCase()}/${match[2]!.replaceAll("\\", "/")}`;
}

function psSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function findShellProfileControl(page: Page, labels: ReadonlyArray<RegExp>) {
  for (const label of labels) {
    const candidates = [
      page.getByRole("menuitem", { name: label }),
      page.getByRole("option", { name: label }),
      page.getByRole("button", { name: label }),
      page.getByText(label),
    ];
    for (const loc of candidates) {
      if (
        await loc
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        return loc.first();
      }
    }
  }
  return null;
}

const KILL_CONTROL_SEARCH = [
  "getByRole(button,{name:/kill terminal|kill|stop process|terminate/i})",
  "getByLabel(/kill (process|terminal|session)|stop process/i)",
  "getByRole(menuitem,{name:/kill|terminate/i})",
] as const;

async function findKillControl(page: Page) {
  const dedicated = [
    page.getByRole("button", { name: /kill terminal/i }),
    page.getByRole("button", { name: /kill|stop process|terminate/i }),
    page.getByLabel(/kill (process|terminal|session)|stop process/i),
    page.getByRole("menuitem", { name: /kill|terminate/i }),
  ];
  for (const loc of dedicated) {
    if (
      await loc
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      return { kind: "dedicated" as const, locator: loc.first() };
    }
  }
  return null;
}

const ctx = createLaunchContext({
  executable,
  workspace,
  artifactsDir,
  providerMode: "none",
  projectTitle: "Zain J21 Terminal",
});

let step = "launching the app";

try {
  const { app, page } = await launchInstalledApp(ctx);
  capture.attach(app);

  try {
    step = "opening seeded thread";
    await openSeededThread(page);
    markStep(results, "launch", "PASS");
    await screenshot(page, artifactsDir, "01-launch.png");

    step = "PowerShell marker";
    try {
      const marker = `ZAIN_J21_PS_${Date.now()}`;
      const relativeOutFile = "j21-powershell-out.txt";
      await runTerminalMarkerCommand(page, {
        workspaceRoot: workspace,
        relativeOutFile,
        command: `Set-Content -Path .\\${relativeOutFile} -Value '${marker}'`,
        marker,
      });
      markStep(results, "powershell", "PASS");
      notes.push(`powershell: wrote ${relativeOutFile}`);
      await screenshot(page, artifactsDir, "02-powershell.png");
    } catch (error) {
      markStep(results, "powershell", "FAIL");
      await screenshot(page, artifactsDir, "02-powershell-fail.png");
      notes.push(`powershell FAIL: ${error instanceof Error ? error.message : String(error)}`);
      console.error(error instanceof Error ? error.message : error);
    }

    step = "Git Bash marker";
    const gitBash = resolveGitBashPath();
    if (!gitBash) {
      markStep(results, "gitBash", "SKIP");
      notes.push(
        "gitBash SKIP: bash.exe not on PATH and not under typical Git install paths (Program Files\\Git\\bin).",
      );
    } else {
      try {
        await openTerminalDrawer(page);
        const profile = await findShellProfileControl(page, [/Git Bash/i, /bash\.exe/i, /^bash$/i]);
        if (profile) {
          await profile.click();
          await NodeTimersPromises.setTimeout(800);
          notes.push(`gitBash: selected shell profile control for ${gitBash}`);
        } else {
          notes.push(
            `gitBash: no shell-profile UI (searched menuitem/option/button/text for Git Bash|bash); nesting via ${gitBash}`,
          );
        }

        const marker = `ZAIN_J21_BASH_${Date.now()}`;
        const relativeOutFile = "j21-gitbash-out.txt";
        const outAbs = NodePath.join(workspace, relativeOutFile).replaceAll("\\", "/");
        const bashCmd = `& ${psSingleQuoted(gitBash)} -lc ${psSingleQuoted(`printf '%s\\n' '${marker}' > '${outAbs}'`)}`;
        await runTerminalMarkerCommand(page, {
          workspaceRoot: workspace,
          relativeOutFile,
          command: bashCmd,
          marker,
          timeoutMs: STEP_TIMEOUT_MS,
        });
        markStep(results, "gitBash", "PASS");
        notes.push(`gitBash: wrote ${relativeOutFile} via ${gitBash}`);
        await screenshot(page, artifactsDir, "03-gitbash.png");
      } catch (error) {
        markStep(results, "gitBash", "FAIL");
        await screenshot(page, artifactsDir, "03-gitbash-fail.png");
        notes.push(`gitBash FAIL: ${error instanceof Error ? error.message : String(error)}`);
        console.error(error instanceof Error ? error.message : error);
      }
    }

    step = "wsl.exe marker";
    const wsl = resolveWsl();
    if (!wsl.available) {
      markStep(results, "wslShell", "SKIP");
      notes.push(`wslShell SKIP: ${wsl.reason}`);
    } else {
      try {
        await openTerminalDrawer(page);
        const profile = await findShellProfileControl(page, [/wsl\.exe/i, /^WSL$/i, /Ubuntu/i]);
        if (profile) {
          await profile.click();
          await NodeTimersPromises.setTimeout(800);
          notes.push(`wslShell: selected shell profile control (distro=${wsl.distro})`);
        } else {
          notes.push(
            `wslShell: no shell-profile UI (searched WSL|wsl.exe|Ubuntu); nesting via wsl.exe -d ${wsl.distro}`,
          );
        }

        const marker = `ZAIN_J21_WSL_${Date.now()}`;
        const relativeOutFile = "j21-wsl-out.txt";
        const wslOut = toWslPath(NodePath.join(workspace, relativeOutFile));
        // Keep the command trivial: echo marker into the workspace via the default distro.
        const wslCmd = `wsl.exe -d ${psSingleQuoted(wsl.distro)} -- bash -lc ${psSingleQuoted(`echo '${marker}' > '${wslOut}'`)}`;
        await runTerminalMarkerCommand(page, {
          workspaceRoot: workspace,
          relativeOutFile,
          command: wslCmd,
          marker,
          timeoutMs: STEP_TIMEOUT_MS,
        });
        markStep(results, "wslShell", "PASS");
        notes.push(`wslShell: wrote ${relativeOutFile} via wsl.exe distro=${wsl.distro}`);
        await screenshot(page, artifactsDir, "04-wsl.png");
      } catch (error) {
        markStep(results, "wslShell", "FAIL");
        await screenshot(page, artifactsDir, "04-wsl-fail.png");
        notes.push(`wslShell FAIL: ${error instanceof Error ? error.message : String(error)}`);
        console.error(error instanceof Error ? error.message : error);
      }
    }

    step = "resize";
    try {
      await assertTerminalDrawerResizeKeepsCanvas(page);
      // Prove the PTY survived the drawer drag (canvas alone is not enough for TERM-01).
      const marker = `ZAIN_J21_RESIZE_${Date.now()}`;
      const relativeOutFile = "j21-resize-out.txt";
      await runTerminalMarkerCommand(page, {
        workspaceRoot: workspace,
        relativeOutFile,
        command: `Set-Content -Path .\\${relativeOutFile} -Value '${marker}'`,
        marker,
        timeoutMs: 30_000,
      });
      markStep(results, "resize", "PASS");
      notes.push(
        "resize: dragged drawer height handle upward; canvas stayed visible; shell wrote j21-resize-out.txt (TERM-01).",
      );
      await screenshot(page, artifactsDir, "04b-resize.png");
    } catch (error) {
      markStep(results, "resize", "FAIL");
      await screenshot(page, artifactsDir, "04b-resize-fail.png");
      notes.push(`resize FAIL: ${error instanceof Error ? error.message : String(error)}`);
      console.error(error instanceof Error ? error.message : error);
    }

    step = "killHung";
    try {
      await openTerminalDrawer(page);
      await focusTerminalInput(page);
      await page.keyboard.type("Start-Sleep -Seconds 600");
      await page.keyboard.press("Enter");
      await NodeTimersPromises.setTimeout(1_500);

      const kill = await findKillControl(page);
      if (!kill) {
        markStep(results, "killHung", "SKIP");
        notes.push(
          `killHung SKIP: no dedicated Kill Terminal control after starting Start-Sleep -Seconds 600. Searched: ${KILL_CONTROL_SEARCH.join("; ")}. Close Terminal uses native Electron confirm and is not used here.`,
        );
        await screenshot(page, artifactsDir, "05-killHung-skip.png");
      } else {
        await kill.locator.click();
        // Kill Terminal → terminal.close → stopProcess (SIGTERM→SIGKILL). Closing the last
        // session resets UI to terminalOpen=false (drawer hides); empty-state copy is not shown.
        const toggle = page.getByRole("button", { name: "Toggle terminal drawer" });
        await page
          .getByRole("button", { name: /kill terminal/i })
          .first()
          .waitFor({ state: "hidden", timeout: 15_000 })
          .catch(() => undefined);
        await toggle.waitFor({ timeout: 5_000 });
        const deadline = Date.now() + 15_000;
        let drawerClosed = false;
        while (Date.now() < deadline) {
          if ((await toggle.getAttribute("aria-pressed").catch(() => null)) !== "true") {
            drawerClosed = true;
            break;
          }
          await NodeTimersPromises.setTimeout(250);
        }
        if (!drawerClosed) {
          throw new Error(
            "Kill Terminal clicked but drawer stayed open (aria-pressed=true); expected last-session close to hide the drawer.",
          );
        }
        // Re-open a fresh shell and write a marker — proves hung Start-Sleep is gone.
        const marker = `ZAIN_J21_KILL_${Date.now()}`;
        const relativeOutFile = "j21-killhung-out.txt";
        await runTerminalMarkerCommand(page, {
          workspaceRoot: workspace,
          relativeOutFile,
          command: `Set-Content -Path .\\${relativeOutFile} -Value '${marker}'`,
          marker,
          timeoutMs: 30_000,
        });
        markStep(results, "killHung", "PASS");
        notes.push(
          "killHung: clicked Kill Terminal after Start-Sleep -Seconds 600; drawer closed (PTY killed via terminal.close); reopened shell wrote j21-killhung-out.txt.",
        );
        await screenshot(page, artifactsDir, "05-killHung.png");
      }
    } catch (error) {
      markStep(results, "killHung", "FAIL");
      await screenshot(page, artifactsDir, "05-killHung-fail.png");
      notes.push(`killHung FAIL: ${error instanceof Error ? error.message : String(error)}`);
      console.error(error instanceof Error ? error.message : error);
    }
  } finally {
    await closeInstalledApp(app);
  }

  const failed = Object.values(results).includes("FAIL");
  const skipped = Object.values(results).includes("SKIP");
  let status: string;
  if (results.powershell === "PASS" && !failed && !skipped) status = "J21_PASSED";
  else if (results.powershell === "PASS" && !failed && skipped) status = "J21_PARTIAL";
  else status = "J21_FAILED";

  const captureStop = await capture.stop();
  notes.push(`networkCapture=${captureStop.reason}`);
  if (captureStop.path) {
    notes.push(`networkCapturePath=${captureStop.path}`);
    notes.push(`networkCaptureRows=${captureStop.rowCount}`);
  }

  const result: JourneyResult = {
    journey: "j21",
    status,
    results,
    providerMode: "none",
    workspace,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  };
  writeJourneyResult(result);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(`J21 failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(ctx.zainHome, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
  }
  const captureStop = await capture.stop().catch(() => null);
  const errNotes = [...notes, String(error instanceof Error ? error.message : error)];
  if (captureStop) {
    errNotes.push(`networkCapture=${captureStop.reason}`);
    if (captureStop.path) {
      errNotes.push(`networkCapturePath=${captureStop.path}`);
      errNotes.push(`networkCaptureRows=${captureStop.rowCount}`);
    }
  }
  writeJourneyResult({
    journey: "j21",
    status: "J21_FAILED",
    results,
    providerMode: "none",
    workspace,
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes: errNotes,
  });
  process.exitCode = 1;
} finally {
  cleanupLaunchHome(ctx.home);
}
