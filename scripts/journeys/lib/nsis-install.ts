// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Silent NSIS /S helper. SmartScreen "More info → Run anyway" stays manual on unsigned builds.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const DEFAULT_NSIS_INSTALLER = "D:\\zain-build\\artifacts\\Zain-0.1.6-x64.exe";
export const DEFAULT_INSTALL_DIR = "D:\\zain-build\\smoke-install";
export const DEFAULT_INSTALLED_EXE = NodePath.join(DEFAULT_INSTALL_DIR, "Zain.exe");
export const DEFAULT_INSTALLER_SHA256 =
  "28E3EAD79D61BB750A0FBD7D1854052E58898379F855D3109CFCF8D11FB7CFE2";

export function silentNsisInstall(options?: {
  readonly installer?: string;
  readonly installDir?: string;
}): { readonly exePath: string; readonly exitCode: number | null } {
  const installer = options?.installer ?? DEFAULT_NSIS_INSTALLER;
  const installDir = options?.installDir ?? DEFAULT_INSTALL_DIR;
  if (!NodeFS.existsSync(installer)) {
    throw new Error(`NSIS installer missing: ${installer}`);
  }
  NodeFS.mkdirSync(installDir, { recursive: true });
  const result = NodeChildProcess.spawnSync(installer, ["/S", `/D=${installDir}`], {
    stdio: "inherit",
    windowsHide: true,
  });
  const exePath = NodePath.join(installDir, "Zain.exe");
  if (!NodeFS.existsSync(exePath)) {
    throw new Error(
      `Silent install finished but ${exePath} is missing (exit=${result.status}). If SmartScreen blocked the installer, run it once interactively.`,
    );
  }
  return { exePath, exitCode: result.status };
}

/** Resolve QuietUninstallString / UninstallString for an install dir (HKCU current-user NSIS). */
export function findQuietUninstallCommand(installDir: string): string | undefined {
  const normalized = NodePath.resolve(installDir).toLowerCase();
  const uninstallRoot = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
  const listed = NodeChildProcess.spawnSync("reg", ["query", uninstallRoot], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (listed.status !== 0 || !listed.stdout) return undefined;
  const keyLines = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("HKEY_"));
  for (const key of keyLines) {
    const props = NodeChildProcess.spawnSync("reg", ["query", key], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (props.status !== 0 || !props.stdout) continue;
    const blob = props.stdout;
    const quiet = /QuietUninstallString\s+REG_SZ\s+(.+)/i.exec(blob)?.[1]?.trim();
    const normal = /UninstallString\s+REG_SZ\s+(.+)/i.exec(blob)?.[1]?.trim();
    const icon = /DisplayIcon\s+REG_SZ\s+(.+)/i.exec(blob)?.[1]?.trim() ?? "";
    const candidate = `${quiet ?? ""} ${normal ?? ""} ${icon}`.toLowerCase();
    if (!candidate.includes(normalized) && !candidate.includes("zain")) continue;
    if (quiet) return quiet;
    if (normal) return normal;
  }
  // Fallback: uninstaller next to Zain.exe (electron-builder name).
  const localUninstaller = NodePath.join(installDir, "Uninstall Zain.exe");
  if (NodeFS.existsSync(localUninstaller)) {
    return `"${localUninstaller}" /currentuser /S`;
  }
  return undefined;
}

export function silentNsisUninstall(options?: {
  readonly installDir?: string;
  /** When true, pass electron-builder `--delete-app-data` (APPDATA product dirs only). */
  readonly deleteAppData?: boolean;
  /** Max time to wait for the NSIS uninstall to finish (ms). */
  readonly settleTimeoutMs?: number;
}): { readonly exitCode: number | null; readonly command: string } {
  const installDir = NodePath.resolve(options?.installDir ?? DEFAULT_INSTALL_DIR);
  const command = findQuietUninstallCommand(installDir);
  if (!command) {
    throw new Error(`No Zain uninstaller found for install dir: ${installDir}`);
  }
  const args = parseWindowsCommandLine(command);
  if (options?.deleteAppData === true && !args.includes("--delete-app-data")) {
    args.push("--delete-app-data");
  }
  const [exe, ...rest] = args;
  if (!exe) throw new Error(`Could not parse uninstall command: ${command}`);
  if (!NodeFS.existsSync(exe)) {
    throw new Error(`Uninstaller exe missing: ${exe}`);
  }

  // NSIS: running Uninstall.exe from $INSTDIR with `_?=` skips the temp copy and cannot
  // delete itself. Copy to %TEMP% first, then ExecWait-equivalent with `_?=$INSTDIR`.
  const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-nsis-uninst-"));
  const tempUninstaller = NodePath.join(tempRoot, NodePath.basename(exe));
  NodeFS.copyFileSync(exe, tempUninstaller);
  const runArgs = [...rest.filter((a) => !a.startsWith("_?=")), `_?=${installDir}`];
  try {
    const result = NodeChildProcess.spawnSync(tempUninstaller, runArgs, {
      stdio: "inherit",
      windowsHide: true,
    });
    const settleTimeoutMs = options?.settleTimeoutMs ?? 60_000;
    const exePath = NodePath.join(installDir, "Zain.exe");
    const localUninstaller = NodePath.join(installDir, "Uninstall Zain.exe");
    const deadline = Date.now() + settleTimeoutMs;
    while (Date.now() < deadline) {
      const exeGone = !NodeFS.existsSync(exePath);
      const uninstallerGone = !NodeFS.existsSync(localUninstaller);
      if (exeGone && uninstallerGone) break;
      NodeChildProcess.spawnSync("cmd", ["/c", "ping", "-n", "2", "127.0.0.1", ">nul"], {
        windowsHide: true,
      });
    }
    if (NodeFS.existsSync(exePath)) {
      throw new Error(
        `Uninstall exited ${result.status} but ${exePath} is still present after ${settleTimeoutMs}ms settle`,
      );
    }
    // Empty install dir is ideal; tolerate a leftover empty folder (Windows may keep it briefly).
    return {
      exitCode: result.status,
      command: [tempUninstaller, ...runArgs].join(" "),
    };
  } finally {
    try {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Temp uninstaller may still be briefly locked; ignore.
    }
  }
}

/** Minimal argv split for `"path with spaces" /flags` style uninstall strings. */
function parseWindowsCommandLine(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) out.push(current);
  return out;
}
