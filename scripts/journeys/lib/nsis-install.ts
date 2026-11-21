// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Silent NSIS /S helper. SmartScreen "More info → Run anyway" stays manual on unsigned builds.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const DEFAULT_NSIS_INSTALLER = "D:\\zain-build\\artifacts\\Zain-0.1.6-x64.exe";
export const DEFAULT_INSTALL_DIR = "D:\\zain-build\\smoke-install";
export const DEFAULT_INSTALLED_EXE = NodePath.join(DEFAULT_INSTALL_DIR, "Zain.exe");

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
