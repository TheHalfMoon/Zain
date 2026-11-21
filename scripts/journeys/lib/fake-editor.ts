// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Compile a tiny Windows .exe that records argv (Z-13 fake editor / canary). */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const DEFAULT_CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

function resolveCsc(): string {
  const fromEnv = process.env.ZAIN_CSC;
  if (fromEnv && NodeFS.existsSync(fromEnv)) return fromEnv;
  if (NodeFS.existsSync(DEFAULT_CSC)) return DEFAULT_CSC;
  const x86 = DEFAULT_CSC.replace("Framework64", "Framework");
  if (NodeFS.existsSync(x86)) return x86;
  throw new Error(`csc.exe not found (tried ${DEFAULT_CSC})`);
}

function compileCs(sourcePath: string, outExe: string) {
  const csc = resolveCsc();
  const result = NodeChildProcess.spawnSync(
    csc,
    ["/nologo", "/optimize+", `/out:${outExe}`, sourcePath],
    { encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0 || !NodeFS.existsSync(outExe)) {
    throw new Error(
      `csc failed (exit=${result.status}):\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }
}

/** Fake VS Code-style editor: writes JSON argv array to ZAIN_FAKE_EDITOR_LOG. */
export function buildFakeEditorExe(binDir: string): string {
  NodeFS.mkdirSync(binDir, { recursive: true });
  const sourcePath = NodePath.join(binDir, "FakeEditor.cs");
  const outExe = NodePath.join(binDir, "code.exe");
  NodeFS.writeFileSync(
    sourcePath,
    [
      "using System;",
      "using System.IO;",
      "using System.Text;",
      "class FakeEditor {",
      "  static int Main(string[] args) {",
      '    string log = Environment.GetEnvironmentVariable("ZAIN_FAKE_EDITOR_LOG");',
      '    if (string.IsNullOrEmpty(log)) { Console.Error.WriteLine("ZAIN_FAKE_EDITOR_LOG unset"); return 2; }',
      "    var sb = new StringBuilder();",
      "    sb.Append('[');",
      "    for (int i = 0; i < args.Length; i++) {",
      "      if (i > 0) sb.Append(',');",
      "      sb.Append('\"');",
      "      foreach (char c in args[i]) {",
      "        if (c == '\\\\' || c == '\"') sb.Append('\\\\');",
      "        sb.Append(c);",
      "      }",
      "      sb.Append('\"');",
      "    }",
      "    sb.Append(']');",
      "    File.WriteAllText(log, sb.ToString(), new UTF8Encoding(false));",
      "    return 0;",
      "  }",
      "}",
      "",
    ].join("\r\n"),
    "utf8",
  );
  compileCs(sourcePath, outExe);
  return outExe;
}

/** Canary that marks ZAIN_CANARY_MARKER if ever executed (shell injection probe). */
export function buildCanaryExe(binDir: string): string {
  NodeFS.mkdirSync(binDir, { recursive: true });
  const sourcePath = NodePath.join(binDir, "Canary.cs");
  const outExe = NodePath.join(binDir, "canary.exe");
  NodeFS.writeFileSync(
    sourcePath,
    [
      "using System;",
      "using System.IO;",
      "using System.Text;",
      "class Canary {",
      "  static int Main(string[] args) {",
      '    string marker = Environment.GetEnvironmentVariable("ZAIN_CANARY_MARKER");',
      '    if (string.IsNullOrEmpty(marker)) marker = Path.Combine(Path.GetTempPath(), "zain-canary-fired.txt");',
      '    File.WriteAllText(marker, "EXECUTED\\n" + string.Join("\\n", args), new UTF8Encoding(false));',
      "    return 0;",
      "  }",
      "}",
      "",
    ].join("\r\n"),
    "utf8",
  );
  compileCs(sourcePath, outExe);
  return outExe;
}

/** Minimal .cmd shim (forces shell:true resolveSpawnCommand path). */
export function writeCodeCmdShim(binDir: string, targetExe: string): string {
  NodeFS.mkdirSync(binDir, { recursive: true });
  const shim = NodePath.join(binDir, "code.cmd");
  // Call the .exe with %* — production prefers resolving to .exe; this shim is only for reject/escape paths.
  NodeFS.writeFileSync(shim, [`@echo off`, `"${targetExe}" %*`, ``].join("\r\n"), "utf8");
  return shim;
}

export function readArgvLog(logPath: string): ReadonlyArray<string> {
  const raw = NodeFS.readFileSync(logPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === "string")) {
    throw new Error(`Fake editor log was not a string array: ${raw}`);
  }
  return parsed;
}

export async function waitForArgvLog(
  logPath: string,
  timeoutMs = 15_000,
): Promise<ReadonlyArray<string>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (NodeFS.existsSync(logPath) && NodeFS.statSync(logPath).size > 0) {
      try {
        return readArgvLog(logPath);
      } catch {
        // partial write
      }
    }
    await NodeTimersPromises.setTimeout(50);
  }
  throw new Error(`Timed out waiting for fake editor log at ${logPath}`);
}

export function assertCanaryNotFired(markerPath: string) {
  if (NodeFS.existsSync(markerPath)) {
    const body = NodeFS.readFileSync(markerPath, "utf8");
    throw new Error(`Canary fired (shell injection?): ${markerPath}\n${body}`);
  }
}
