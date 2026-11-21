// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Z-22 GATE-PKG-02: snapshot install dir + HKCU before install / after uninstall.
 * Does not delete ~/.zain-ide or project .zain outside the test install path.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  DEFAULT_INSTALLER_SHA256,
  DEFAULT_NSIS_INSTALLER,
  silentNsisInstall,
  silentNsisUninstall,
} from "./lib/nsis-install.ts";

const APP_ID = "io.github.thehalfmoon.zain";
const PROTOCOL_KEYS = ["zain", "zain-dev"] as const;

const { values } = NodeUtil.parseArgs({
  options: {
    installer: { type: "string" },
    "install-dir": { type: "string" },
    "artifacts-dir": { type: "string" },
    /** Skip install; uninstall whatever is already at install-dir, then optionally reinstall. */
    "uninstall-only": { type: "boolean", default: false },
    /** After a successful uninstall check, silent-install again (keeps smoke-install usable). */
    reinstall: { type: "boolean", default: false },
    /** Pass --delete-app-data to the NSIS uninstaller (APPDATA product dirs only). */
    "delete-app-data": { type: "boolean", default: false },
    /** Expected installer SHA-256 (uppercase hex). Empty skips the check. */
    "expect-sha256": { type: "string", default: DEFAULT_INSTALLER_SHA256 },
  },
});

const installer = values.installer ?? DEFAULT_NSIS_INSTALLER;
const installDir = NodePath.resolve(values["install-dir"] ?? "D:\\zain-build\\z22-uninstall-test");
const artifactsDir = NodePath.resolve(
  values["artifacts-dir"] ?? NodePath.join("D:\\zain-build\\z22-uninstall", "run"),
);
const uninstallOnly = values["uninstall-only"] === true;
const reinstall = values.reinstall === true;
const deleteAppData = values["delete-app-data"] === true;
const expectSha256 = (values["expect-sha256"] ?? "").trim().toUpperCase();

NodeFS.mkdirSync(artifactsDir, { recursive: true });

interface Snapshot {
  readonly at: string;
  readonly installDirExists: boolean;
  readonly installDirFileCount: number;
  readonly installDirSample: ReadonlyArray<string>;
  readonly shortcuts: Record<string, boolean>;
  readonly protocolKeys: Record<string, boolean>;
  readonly uninstallKeys: ReadonlyArray<string>;
  readonly installRegistryKeys: ReadonlyArray<string>;
  readonly aumidTileHints: ReadonlyArray<string>;
  readonly userDataObserved: Record<string, boolean>;
}

interface DiffFinding {
  readonly id: string;
  readonly status: "PASS" | "FAIL" | "SKIP" | "INFO";
  readonly detail: string;
}

function shortcutPaths(): Record<string, string> {
  const appData = process.env.APPDATA ?? NodePath.join(NodeOS.homedir(), "AppData", "Roaming");
  const home = NodeOS.homedir();
  return {
    startMenu: NodePath.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Zain.lnk"),
    desktopUser: NodePath.join(home, "Desktop", "Zain.lnk"),
    desktopPublic: NodePath.join(process.env.PUBLIC ?? "C:\\Users\\Public", "Desktop", "Zain.lnk"),
  };
}

function userDataPaths(): Record<string, string> {
  const home = NodeOS.homedir();
  const appData = process.env.APPDATA ?? NodePath.join(home, "AppData", "Roaming");
  return {
    zainIde: NodePath.join(home, ".zain-ide"),
    zainDot: NodePath.join(home, ".zain"),
    appDataZain: NodePath.join(appData, "Zain"),
    appDataZainV2: NodePath.join(appData, "zain-v2"),
  };
}

function listFilesRelative(root: string, limit = 40): { count: number; sample: string[] } {
  if (!NodeFS.existsSync(root)) return { count: 0, sample: [] };
  const sample: string[] = [];
  let count = 0;
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      const rel = NodePath.relative(root, full).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      count += 1;
      if (sample.length < limit) sample.push(rel);
    }
  };
  walk(root);
  sample.sort();
  return { count, sample };
}

function regQuery(key: string): string {
  const result = NodeChildProcess.spawnSync("reg", ["query", key], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return "";
  return result.stdout ?? "";
}

function regKeyExists(key: string): boolean {
  const result = NodeChildProcess.spawnSync("reg", ["query", key], {
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0;
}

function findUninstallKeysForInstallDir(dir: string): string[] {
  const normalized = NodePath.resolve(dir).toLowerCase();
  const root = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
  const listed = regQuery(root);
  const keys = listed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("HKEY_"));
  const hits: string[] = [];
  for (const key of keys) {
    const blob = regQuery(key).toLowerCase();
    // Match by install path in UninstallString / DisplayIcon (DisplayName alone is too broad).
    if (blob.includes(normalized) && blob.includes("zain")) {
      hits.push(key);
    }
  }
  return [...new Set(hits)];
}

function findInstallRegistryKeys(dir: string): string[] {
  const normalized = NodePath.resolve(dir).toLowerCase();
  // electron-builder writes HKCU\Software\<guid> with InstallLocation.
  const software = "HKCU\\Software";
  const listed = NodeChildProcess.spawnSync("reg", ["query", software], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (listed.status !== 0 || !listed.stdout) return [];
  const hits: string[] = [];
  for (const line of listed.stdout.split(/\r?\n/)) {
    const key = line.trim();
    if (!key.startsWith("HKEY_")) continue;
    // Skip deep / unrelated hives we must not walk fully.
    const short = key.replace(/^HKEY_CURRENT_USER\\Software\\/i, "");
    if (short.includes("\\")) continue;
    if (/^(Microsoft|Classes|Clients|Policies|RegisteredApplications)$/i.test(short)) continue;
    const blob = regQuery(key).toLowerCase();
    if (blob.includes("installlocation") && blob.includes(normalized)) {
      hits.push(key);
    }
  }
  return hits;
}

function findAumidTileHints(): string[] {
  const hits: string[] = [];
  const search = NodeChildProcess.spawnSync(
    "reg",
    ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion", "/f", APP_ID, "/k", "/s"],
    { encoding: "utf8", windowsHide: true },
  );
  if (search.status === 0 && search.stdout) {
    for (const line of search.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("HKEY_") && trimmed.toLowerCase().includes(APP_ID.toLowerCase())) {
        hits.push(trimmed);
      }
    }
  }
  return [...new Set(hits)];
}

function takeSnapshot(label: string): Snapshot {
  const files = listFilesRelative(installDir);
  const shortcuts = shortcutPaths();
  const shortcutPresence: Record<string, boolean> = {};
  for (const [name, path] of Object.entries(shortcuts)) {
    shortcutPresence[name] = NodeFS.existsSync(path);
  }
  const protocolKeys: Record<string, boolean> = {};
  for (const scheme of PROTOCOL_KEYS) {
    protocolKeys[scheme] = regKeyExists(`HKCU\\Software\\Classes\\${scheme}`);
  }
  const userPaths = userDataPaths();
  const userDataObserved: Record<string, boolean> = {};
  for (const [name, path] of Object.entries(userPaths)) {
    userDataObserved[name] = NodeFS.existsSync(path);
  }
  const snap: Snapshot = {
    at: new Date().toISOString(),
    installDirExists: NodeFS.existsSync(installDir),
    installDirFileCount: files.count,
    installDirSample: files.sample,
    shortcuts: shortcutPresence,
    protocolKeys,
    uninstallKeys: findUninstallKeysForInstallDir(installDir),
    installRegistryKeys: findInstallRegistryKeys(installDir),
    aumidTileHints: findAumidTileHints(),
    userDataObserved,
  };
  NodeFS.writeFileSync(
    NodePath.join(artifactsDir, `snapshot-${label}.json`),
    `${JSON.stringify(snap, null, 2)}\n`,
    "utf8",
  );
  return snap;
}

function sha256File(path: string): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(path));
  return hash.digest("hex").toUpperCase();
}

function diffSnapshots(
  before: Snapshot,
  after: Snapshot,
  installed: Snapshot | null,
): DiffFinding[] {
  const findings: DiffFinding[] = [];

  findings.push({
    id: "install-dir-clean",
    status: after.installDirExists && after.installDirFileCount > 0 ? "FAIL" : "PASS",
    detail: after.installDirExists
      ? `install dir still present with ${after.installDirFileCount} files`
      : "install dir absent after uninstall",
  });

  for (const [name, present] of Object.entries(after.shortcuts)) {
    const beforePresent = before.shortcuts[name] === true;
    if (!beforePresent && present) {
      findings.push({
        id: `shortcut-${name}`,
        status: "FAIL",
        detail: `${name} shortcut appeared and remained after uninstall`,
      });
    } else if (beforePresent && present) {
      findings.push({
        id: `shortcut-${name}`,
        status: "INFO",
        detail: `${name} shortcut existed before install and still exists (not introduced by this run)`,
      });
    } else {
      findings.push({
        id: `shortcut-${name}`,
        status: "PASS",
        detail: `${name} shortcut absent after uninstall (was ${beforePresent ? "present-before" : "absent-before"})`,
      });
    }
  }

  // Shortcuts that install created must be gone.
  if (installed) {
    for (const [name, wasInstalled] of Object.entries(installed.shortcuts)) {
      if (wasInstalled && before.shortcuts[name] !== true && after.shortcuts[name] === true) {
        // already FAIL above
      } else if (
        wasInstalled &&
        before.shortcuts[name] !== true &&
        after.shortcuts[name] !== true
      ) {
        findings.push({
          id: `shortcut-removed-${name}`,
          status: "PASS",
          detail: `install-created ${name} shortcut removed`,
        });
      }
    }
  }

  for (const scheme of PROTOCOL_KEYS) {
    const beforeHad = before.protocolKeys[scheme] === true;
    const afterHad = after.protocolKeys[scheme] === true;
    const installedHad = installed?.protocolKeys[scheme] === true;
    if (!beforeHad && afterHad) {
      findings.push({
        id: `protocol-${scheme}`,
        status: "FAIL",
        detail: `HKCU\\Software\\Classes\\${scheme} remained after uninstall`,
      });
    } else if (installedHad && !afterHad) {
      findings.push({
        id: `protocol-${scheme}`,
        status: "PASS",
        detail: `protocol ${scheme}:// registered on install and removed on uninstall`,
      });
    } else if (!installedHad && !afterHad) {
      findings.push({
        id: `protocol-${scheme}`,
        status: "SKIP",
        detail: `protocol ${scheme}:// not registered by this installer build (macros land on next NSIS rebuild)`,
      });
    } else {
      findings.push({
        id: `protocol-${scheme}`,
        status: beforeHad && afterHad ? "INFO" : "PASS",
        detail: `before=${beforeHad} installed=${installedHad} after=${afterHad}`,
      });
    }
  }

  const leftoverUninstall = after.uninstallKeys.filter((k) => !before.uninstallKeys.includes(k));
  const stuckUninstall =
    installed?.uninstallKeys.filter((k) => after.uninstallKeys.includes(k)) ?? [];
  findings.push({
    id: "uninstall-registry",
    status: leftoverUninstall.length === 0 && stuckUninstall.length === 0 ? "PASS" : "FAIL",
    detail:
      leftoverUninstall.length === 0 && stuckUninstall.length === 0
        ? "Uninstall keys cleared relative to before-install baseline"
        : `leftover=${leftoverUninstall.join(", ") || "none"}; stuck=${stuckUninstall.join(", ") || "none"}`,
  });

  const leftoverInstall = after.installRegistryKeys.filter(
    (k) => !before.installRegistryKeys.includes(k),
  );
  const stuckInstall =
    installed?.installRegistryKeys.filter((k) => after.installRegistryKeys.includes(k)) ?? [];
  findings.push({
    id: "install-registry",
    status: leftoverInstall.length === 0 && stuckInstall.length === 0 ? "PASS" : "FAIL",
    detail:
      leftoverInstall.length === 0 && stuckInstall.length === 0
        ? "InstallLocation keys cleared relative to before-install baseline"
        : `leftover=${leftoverInstall.join(", ") || "none"}; stuck=${stuckInstall.join(", ") || "none"}`,
  });

  // AUMID: installer sets AUMI on the Start Menu .lnk; uninstaller calls UninstAppUserModelId.
  // Windows CloudStore/TileProperties caches may linger — INFO only, not FAIL.
  const newTiles = after.aumidTileHints.filter((k) => !before.aumidTileHints.includes(k));
  if (installed && installed.shortcuts.startMenu && after.shortcuts.startMenu !== true) {
    findings.push({
      id: "aumid-shortcut",
      status: "PASS",
      detail: `Start Menu shortcut with AUMID ${APP_ID} removed (UninstAppUserModelId path)`,
    });
  } else if (!installed?.shortcuts.startMenu) {
    findings.push({
      id: "aumid-shortcut",
      status: "SKIP",
      detail: "Start Menu shortcut was not created during this install observation",
    });
  }
  findings.push({
    id: "aumid-shell-cache",
    status: "INFO",
    detail:
      newTiles.length === 0
        ? "no new CloudStore/TileProperties keys for app id"
        : `Windows shell cache keys may linger (not installer-owned): ${newTiles.slice(0, 5).join("; ")}`,
  });

  // User data: must not be deleted by harness; report keep posture.
  for (const [name, afterPresent] of Object.entries(after.userDataObserved)) {
    const beforePresent = before.userDataObserved[name] === true;
    if (beforePresent && !afterPresent && !deleteAppData) {
      findings.push({
        id: `user-data-${name}`,
        status: "FAIL",
        detail: `${name} disappeared without --delete-app-data (unexpected)`,
      });
    } else {
      findings.push({
        id: `user-data-${name}`,
        status: "INFO",
        detail: `${name}: before=${beforePresent} after=${afterPresent} (kept unless user opts to delete)`,
      });
    }
  }

  return findings;
}

function writeReport(payload: unknown) {
  const path = NodePath.join(artifactsDir, "z22-uninstall-diff.json");
  NodeFS.writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return path;
}

const startedAt = new Date().toISOString();
const notes: string[] = [];
const findings: DiffFinding[] = [];

if (expectSha256) {
  if (!NodeFS.existsSync(installer)) {
    findings.push({
      id: "installer-sha256",
      status: "FAIL",
      detail: `installer missing: ${installer}`,
    });
  } else {
    const actual = sha256File(installer);
    findings.push({
      id: "installer-sha256",
      status: actual === expectSha256 ? "PASS" : "FAIL",
      detail: `expected ${expectSha256}; actual ${actual}`,
    });
  }
}

const before = takeSnapshot("before");
let installed: Snapshot | null = null;

if (!uninstallOnly) {
  notes.push(`silent install → ${installDir}`);
  silentNsisInstall({ installer, installDir });
  installed = takeSnapshot("installed");
  if (!installed.installDirExists || installed.installDirFileCount === 0) {
    findings.push({
      id: "install-produced-files",
      status: "FAIL",
      detail: "install did not produce files",
    });
  } else {
    findings.push({
      id: "install-produced-files",
      status: "PASS",
      detail: `${installed.installDirFileCount} files under install dir`,
    });
  }
  if (installed.uninstallKeys.length === 0) {
    findings.push({
      id: "install-uninstall-key",
      status: "FAIL",
      detail: "no HKCU Uninstall key found after install",
    });
  } else {
    findings.push({
      id: "install-uninstall-key",
      status: "PASS",
      detail: installed.uninstallKeys.join(", "),
    });
  }
} else {
  notes.push("uninstall-only mode: skipping install");
  installed = takeSnapshot("installed-pre-uninstall");
}

notes.push(`silent uninstall (deleteAppData=${deleteAppData})`);
const uninstall = silentNsisUninstall({ installDir, deleteAppData });
notes.push(`uninstall command: ${uninstall.command}; exit=${uninstall.exitCode}`);

// Give shell a moment to flush shortcut/registry deletes.
NodeChildProcess.spawnSync("cmd", ["/c", "ping", "-n", "2", "127.0.0.1", ">nul"], {
  windowsHide: true,
});

const after = takeSnapshot("after");
findings.push(...diffSnapshots(before, after, installed));

if (reinstall) {
  notes.push(`reinstall → ${installDir}`);
  silentNsisInstall({ installer, installDir });
  const restored = takeSnapshot("reinstalled");
  findings.push({
    id: "reinstall",
    status: restored.installDirExists && restored.installDirFileCount > 0 ? "PASS" : "FAIL",
    detail: `reinstall file count=${restored.installDirFileCount}`,
  });
}

const hardFails = findings.filter((f) => f.status === "FAIL");
const status = hardFails.length === 0 ? "PASS" : "FAIL";
const finishedAt = new Date().toISOString();
const reportPath = writeReport({
  journey: "z22-uninstall-diff",
  status,
  gate: "GATE-PKG-02",
  installer,
  installDir,
  expectSha256: expectSha256 || null,
  deleteAppData,
  uninstallOnly,
  reinstall,
  startedAt,
  finishedAt,
  notes,
  findings,
  before,
  installed,
  after,
});

const summaryLines = [
  `Z22_UNINSTALL_DIFF=${status}`,
  `artifacts=${reportPath}`,
  ...findings.map((f) => `${f.status}\t${f.id}\t${f.detail}`),
];
NodeFS.writeFileSync(
  NodePath.join(artifactsDir, "z22-uninstall-diff.txt"),
  `${summaryLines.join("\n")}\n`,
  "utf8",
);
console.log(summaryLines.join("\n"));
process.exitCode = status === "PASS" ? 0 : 1;
