// @effect-diagnostics nodeBuiltinImport:off
// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REJECTED_SHELL_NAMES = new Set(["nologin", "false", "true", "git-shell", "tmux", "screen"]);

export interface ResolvedDeskGateShell {
  readonly shell: string;
  readonly kind: "pwsh" | "powershell" | "cmd" | "zsh" | "bash" | "sh";
}

function isExecutableOnPathWithoutCwd(
  executable: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  existsSync: (candidate: string) => boolean,
): string | null {
  if (NodePath.isAbsolute(executable) || /[\\/]/u.test(executable)) {
    return existsSync(executable) ? executable : null;
  }
  const pathVar = env.PATH ?? env.Path ?? "";
  const entries = pathVar.split(platform === "win32" ? ";" : ":").filter((e) => e.length > 0);
  const exts =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => ext.length > 0)
      : [""];

  for (const dir of entries) {
    // Defense against binary planting: never resolve relative `.` from CWD.
    if (platform === "win32" && (dir === "." || dir === "./" || dir === ".\\")) {
      continue;
    }
    for (const ext of exts) {
      const candidate =
        platform === "win32" && !executable.toLowerCase().endsWith(ext.toLowerCase())
          ? NodePath.join(dir, `${executable}${ext}`)
          : NodePath.join(dir, executable);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

export function classifyShellName(shellPath: string): ResolvedDeskGateShell["kind"] {
  const base = NodePath.basename(shellPath).toLowerCase();
  if (base.startsWith("pwsh")) return "pwsh";
  if (base.startsWith("powershell")) return "powershell";
  if (base === "cmd.exe" || base === "cmd") return "cmd";
  if (base.startsWith("zsh")) return "zsh";
  if (base.startsWith("bash")) return "bash";
  return "sh";
}

export function isRejectedShellPath(shellPath: string): boolean {
  const base = NodePath.basename(shellPath)
    .toLowerCase()
    .replace(/\.exe$/u, "");
  return REJECTED_SHELL_NAMES.has(base);
}

/**
 * Resolve an interactive shell without allowing CWD binary planting on Windows or
 * non-interactive shells (`nologin`, `git-shell`, `tmux`, `screen`).
 */
export function resolveDeskGateShell(input: {
  readonly requestedShell?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly existsSync?: ((candidate: string) => boolean) | undefined;
}): ResolvedDeskGateShell {
  const exists = input.existsSync ?? NodeFS.existsSync;

  if (input.requestedShell !== undefined && input.requestedShell.trim().length > 0) {
    const trimmed = input.requestedShell.trim();
    if (isRejectedShellPath(trimmed)) {
      throw new Error(`Refused non-interactive shell candidate '${trimmed}'.`);
    }
    const found = isExecutableOnPathWithoutCwd(trimmed, input.env, input.platform, exists);
    if (found === null) {
      throw new Error(`Requested shell '${trimmed}' could not be resolved outside CWD.`);
    }
    return { shell: found, kind: classifyShellName(found) };
  }

  if (input.platform === "win32") {
    const systemRoot = input.env.SystemRoot ?? "C:\\Windows";
    const candidates = [
      "powershell.exe",
      NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      input.env.ComSpec ?? NodePath.join(systemRoot, "System32", "cmd.exe"),
    ];
    for (const candidate of candidates) {
      if (isRejectedShellPath(candidate)) continue;
      const found = isExecutableOnPathWithoutCwd(candidate, input.env, input.platform, exists);
      if (found !== null) {
        return { shell: found, kind: classifyShellName(found) };
      }
    }
    return {
      shell: NodePath.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      kind: "powershell",
    };
  }

  const posixCandidates =
    input.platform === "darwin"
      ? [input.env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"]
      : [input.env.SHELL, "/bin/bash", "/bin/sh"];

  for (const candidate of posixCandidates) {
    if (candidate === undefined || candidate.trim().length === 0) continue;
    if (isRejectedShellPath(candidate)) continue;
    if (exists(candidate)) {
      return { shell: candidate, kind: classifyShellName(candidate) };
    }
  }
  return { shell: "/bin/sh", kind: "sh" };
}
