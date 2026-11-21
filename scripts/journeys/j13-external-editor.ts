// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * J13 installed-build journey: open-in-external-editor via production ExternalLauncher
 * + resolveSpawnCommand, using a fake code.exe that records argv (no VS Code required).
 *
 * UI open-from-diff/chat/terminal on Zain.exe is documented as deferred; this harness
 * exercises the same server launch path the installed build ships (shell.openInEditor).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import {
  CommandResolutionCache,
  resolveSpawnCommand,
  SpawnExecutableResolution,
} from "@thehalfmoon/shared/shell";

import * as ExternalLauncher from "../../apps/server/src/process/externalLauncher.ts";
import {
  assertCanaryNotFired,
  buildCanaryExe,
  buildFakeEditorExe,
  waitForArgvLog,
  writeCodeCmdShim,
} from "./lib/fake-editor.ts";
import { cleanupLaunchHome, markStep, writeJourneyResult } from "./lib/harness.ts";
import { DEFAULT_INSTALLED_EXE } from "./lib/nsis-install.ts";
import type { JourneyResult, StepStatus } from "./lib/types.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    "artifacts-dir": { type: "string" },
    "work-dir": { type: "string" },
  },
});

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? "D:\\zain-build\\journey-j13\\run1",
);
const workRoot = NodePath.resolve(values["work-dir"] ?? NodePath.join(artifactsDir, "work"));

const results: Record<string, StepStatus> = {
  installedExe: "FAIL",
  fakeEditorBuild: "FAIL",
  openGotoExe: "FAIL",
  negativeMetaExe: "FAIL",
  negativeQuoteShim: "FAIL",
  resolveSpawnEscape: "FAIL",
};

const startedAt = new Date().toISOString();
const notes: string[] = [
  "UI open-in-editor on Zain.exe deferred; Node harness mirrors production ExternalLauncher + resolveSpawnCommand with fake code.exe argv recorder.",
  `RPC path in product: WS_METHODS.shellOpenInEditor → externalLauncher.launchEditor; client shellEnvironment.openInEditor.`,
];

NodeFS.mkdirSync(artifactsDir, { recursive: true });
NodeFS.mkdirSync(workRoot, { recursive: true });

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-j13-"));
const binDir = NodePath.join(workRoot, "bin");
const workspaceDir = NodePath.join(workRoot, "workspace");
const logPath = NodePath.join(workRoot, "fake-editor-argv.json");
const canaryMarker = NodePath.join(workRoot, "canary-marker.txt");

function resetLogs() {
  for (const path of [logPath, canaryMarker]) {
    try {
      NodeFS.rmSync(path, { force: true });
    } catch {
      // ignore
    }
  }
}

function launcherLayer(env: NodeJS.ProcessEnv) {
  return Layer.mergeAll(
    ExternalLauncher.layer.pipe(Layer.provide(NodeServices.layer)),
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(HostProcess.Environment, env),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
  );
}

function baseEnv(bin: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: bin,
    Path: bin,
    path: bin,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    ZAIN_FAKE_EDITOR_LOG: logPath,
    ZAIN_CANARY_MARKER: canaryMarker,
    // Keep PowerShell probes from leaking into editor discovery PATH.
    SYSTEMROOT: process.env.SYSTEMROOT ?? "C:\\Windows",
    windir: process.env.windir ?? process.env.SYSTEMROOT ?? "C:\\Windows",
  };
}

async function launchEditor(
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<Exit.Exit<void, ExternalLauncher.ExternalLauncherError>> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      return yield* launcher.launchEditor({ editor: "vscode", cwd }).pipe(Effect.exit);
    }).pipe(Effect.provide(launcherLayer(env))),
  );
}

function writeWorkspaceFile(relativeName: string, body: string): string {
  const full = NodePath.join(workspaceDir, relativeName);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, body, "utf8");
  return full;
}

try {
  if (!NodeFS.existsSync(executable)) {
    throw new Error(`Installed executable missing: ${executable}`);
  }
  markStep(results, "installedExe", "PASS");
  notes.push(`Installed exe present: ${executable}`);

  NodeFS.mkdirSync(binDir, { recursive: true });
  NodeFS.mkdirSync(workspaceDir, { recursive: true });
  const fakeExe = buildFakeEditorExe(binDir);
  const canaryExe = buildCanaryExe(binDir);
  // Tempt PATH so a naive `& canary.exe &` / `& calc.exe &` split would execute the canary.
  NodeFS.copyFileSync(canaryExe, NodePath.join(binDir, "calc.exe"));
  markStep(results, "fakeEditorBuild", "PASS");
  notes.push(`Fake editor: ${fakeExe}`);
  notes.push(`Canary: ${canaryExe}`);

  const envExe = baseEnv(binDir);

  resetLogs();
  const safeFile = writeWorkspaceFile("note.ts", "export const n = 1;\n");
  const gotoTarget = `${safeFile}:12:4`;
  {
    const exit = await launchEditor(envExe, gotoTarget);
    if (Exit.isFailure(exit)) {
      throw new Error(`openGotoExe launch failed: ${Cause.pretty(exit.cause)}`);
    }
    const argv = await waitForArgvLog(logPath);
    assertCanaryNotFired(canaryMarker);
    if (argv[0] !== "--goto" || argv[1] !== gotoTarget) {
      throw new Error(`Unexpected argv: ${JSON.stringify(argv)}`);
    }
    NodeFS.writeFileSync(
      NodePath.join(artifactsDir, "open-goto-argv.json"),
      `${JSON.stringify(argv, null, 2)}\n`,
      "utf8",
    );
    markStep(results, "openGotoExe", "PASS");
    notes.push(`openGotoExe argv=${JSON.stringify(argv)}`);
  }

  resetLogs();
  const metaName = "R&D (100%) ^draft.ts";
  const metaFile = writeWorkspaceFile(metaName, "// meta\n");
  const metaTarget = `${metaFile}:3:7`;
  {
    const exit = await launchEditor(envExe, metaTarget);
    if (Exit.isFailure(exit)) {
      throw new Error(`negativeMetaExe launch failed: ${Cause.pretty(exit.cause)}`);
    }
    const argv = await waitForArgvLog(logPath);
    assertCanaryNotFired(canaryMarker);
    if (argv.length !== 2 || argv[0] !== "--goto" || argv[1] !== metaTarget) {
      throw new Error(`Meta argv not a single path arg: ${JSON.stringify(argv)}`);
    }
    NodeFS.writeFileSync(
      NodePath.join(artifactsDir, "negative-meta-argv.json"),
      `${JSON.stringify(argv, null, 2)}\n`,
      "utf8",
    );
    markStep(results, "negativeMetaExe", "PASS");
    notes.push(`negativeMetaExe argv=${JSON.stringify(argv)}; canary not fired`);
  }

  resetLogs();
  const shimBin = NodePath.join(workRoot, "shim-bin");
  NodeFS.mkdirSync(shimBin, { recursive: true });
  // .cmd-only PATH forces resolveSpawnCommand into shell:true (quote-reject path).
  writeCodeCmdShim(shimBin, fakeExe);
  NodeFS.copyFileSync(canaryExe, NodePath.join(shimBin, "canary.exe"));
  NodeFS.copyFileSync(canaryExe, NodePath.join(shimBin, "calc.exe"));
  const envShim = baseEnv(shimBin);
  const quotedTarget = `${workspaceDir}\\file.ts" & canary.exe & "evil.ts:1:1`;
  {
    const exit = await launchEditor(envShim, quotedTarget);
    assertCanaryNotFired(canaryMarker);
    if (NodeFS.existsSync(logPath)) {
      throw new Error("Fake editor ran despite quote reject path");
    }
    if (!Exit.isFailure(exit)) {
      throw new Error("Expected UnsupportedTargetError for quote in shim path");
    }
    const error = Cause.squash(exit.cause);
    if (!(error instanceof ExternalLauncher.ExternalLauncherUnsupportedTargetError)) {
      throw new Error(`Expected ExternalLauncherUnsupportedTargetError, got ${String(error)}`);
    }
    markStep(results, "negativeQuoteShim", "PASS");
    notes.push(
      "negativeQuoteShim: ExternalLauncherUnsupportedTargetError; canary not fired; fake editor not spawned",
    );
  }

  {
    const escaped = await Effect.runPromise(
      resolveSpawnCommand("vp", ["--goto", String.raw`D:\ws\R&D (100%)\a^b"c.ts:1:1`, "%PATH%"], {
        env: { PATH: "", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.provideService(SpawnExecutableResolution, () => String.raw`C:\tools\vp.cmd`),
        Effect.provide(NodeServices.layer),
      ),
    );
    if (!escaped.shell || escaped.args.length !== 0) {
      throw new Error(`Expected shell:true empty args, got ${JSON.stringify(escaped)}`);
    }
    const line = escaped.command;
    // escapeWindowsShellArg quotes then caret-escapes meta chars including & % ^ "
    const required = ["^&", "^%", "^^", "^%PATH^%", String.raw`\^"`] as const;
    for (const needle of required) {
      if (!line.includes(needle)) {
        throw new Error(`Missing escape ${JSON.stringify(needle)} in: ${line}`);
      }
    }
    NodeFS.writeFileSync(
      NodePath.join(artifactsDir, "resolve-spawn-escape.txt"),
      `${line}\n`,
      "utf8",
    );
    markStep(results, "resolveSpawnEscape", "PASS");
    notes.push(`resolveSpawnEscape ok; line=${line}`);
  }

  const failed = Object.values(results).includes("FAIL");
  const status = failed ? "J13_FAILED" : "J13_PASSED";
  writeJourneyResult({
    journey: "j13",
    status,
    results,
    providerMode: "none",
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes,
  } satisfies JourneyResult);
  cleanupLaunchHome(home);
  // Detached editor spawns can keep the event loop alive; exit explicitly.
  process.exit(failed ? 1 : 0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  const failedSteps = Object.entries(results)
    .filter(([, status]) => status === "FAIL")
    .map(([step]) => step);
  notes.push(String(error instanceof Error ? error.message : error));
  writeJourneyResult({
    journey: "j13",
    status: "J13_FAILED",
    results,
    providerMode: "none",
    executable,
    artifactsDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    notes: [...notes, `failedSteps=${failedSteps.join(",")}`],
  });
  cleanupLaunchHome(home);
  process.exit(1);
}
