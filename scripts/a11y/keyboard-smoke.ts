#!/usr/bin/env node
/**
 * F-14 source gate: aria/focus markers + TipTap focus-visible ring.
 * Optional --electron probe SKIPs when Zain.exe is missing or busy.
 * Does NOT claim GATE-A11Y-01.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../..");
const WEB_SRC = NodePath.join(ROOT, "apps", "web", "src");

type CheckResult = Readonly<{
  id: string;
  surface: string;
  file: string;
  pattern: string;
  pass: boolean;
  detail?: string;
}>;

const REQUIRED: ReadonlyArray<{
  id: string;
  surface: string;
  file: string;
  pattern: RegExp;
  description: string;
}> = [
  {
    id: "composer-region",
    surface: "composer",
    file: "components/ChatView.tsx",
    pattern: /workspaceAreaProps\(\s*"composer"\s*,\s*2\s*,\s*"Message input"\s*\)/,
    description: "composer workspace region labeled Message input",
  },
  {
    id: "composer-message-label",
    surface: "composer",
    file: "components/chat/ChatComposer.tsx",
    pattern: /ariaLabel=\{activeThread \? `Message \$\{activeThread\.title\}` : "Message"\}/,
    description: "composer prompt ariaLabel Message / Message {title}",
  },
  {
    id: "composer-textbox-role",
    surface: "composer",
    file: "components/ComposerPromptEditorTiptap.tsx",
    pattern: /role:\s*"textbox"/,
    description: "TipTap editor role=textbox",
  },
  {
    id: "composer-tiptap-focus-visible-css",
    surface: "composer",
    file: "index.css",
    pattern: /\.composer-tiptap:focus-visible[\s\S]{0,160}?outline:\s*2px\s+solid\s+var\(--ring\)/,
    description: "TipTap composer :focus-visible ring uses var(--ring)",
  },
  {
    id: "composer-tiptap-focus-visible-class",
    surface: "composer",
    file: "components/ComposerPromptEditorTiptap.tsx",
    pattern:
      /composer-tiptap[\s\S]{0,280}?focus-visible:outline-2[\s\S]{0,80}?focus-visible:outline-ring/,
    description: "TipTap editor className exposes focus-visible outline-ring",
  },
  {
    id: "diff-scope-label",
    surface: "DiffPanel",
    file: "components/DiffPanel.tsx",
    pattern: /aria-label=\{`Diff scope: \$\{selectedScopeLabel\}`\}/,
    description: "Diff scope trigger accessible name",
  },
  {
    id: "diff-focus-default",
    surface: "DiffPanel",
    file: "components/DiffPanel.tsx",
    pattern: /data-workspace-focus-default/,
    description: "Diff scope is workspace focus default",
  },
  {
    id: "diff-refresh-label",
    surface: "DiffPanel",
    file: "components/DiffPanel.tsx",
    pattern: /aria-label=\{isRefreshingDiff \? "Refreshing diff" : "Refresh diff"\}/,
    description: "Refresh diff control labeled",
  },
  {
    id: "diff-layout-label",
    surface: "DiffPanel",
    file: "components/DiffPanel.tsx",
    pattern: /aria-label="Diff layout"/,
    description: "Diff layout group labeled",
  },
  {
    id: "settings-search-label",
    surface: "Settings",
    file: "components/settings/SettingsSidebarNav.tsx",
    pattern: /aria-label="Search settings"/,
    description: "Settings search labeled",
  },
  {
    id: "settings-tree-label",
    surface: "Settings",
    file: "components/settings/SettingsSidebarNav.tsx",
    pattern: /aria-label="Settings sections"/,
    description: "Settings nav tree labeled",
  },
  {
    id: "settings-content-region",
    surface: "Settings",
    file: "routes/_chat.settings.tsx",
    pattern: /workspaceAreaProps\(\s*"settings"\s*,\s*1\s*,\s*"Settings content"\s*\)/,
    description: "Settings content workspace region",
  },
  {
    id: "terminal-toggle-label",
    surface: "terminal-toggle",
    file: "components/chat/PanelLayoutControls.tsx",
    pattern: /aria-label="Toggle terminal drawer"/,
    description: "Terminal toggle accessible name",
  },
  {
    id: "terminal-region",
    surface: "terminal-drawer",
    file: "components/ThreadTerminalDrawer.tsx",
    pattern: /workspaceAreaProps\(\s*"terminal"\s*,\s*5\s*,\s*"Terminal"\s*\)/,
    description: "Terminal workspace region",
  },
  {
    id: "terminal-focus-default",
    surface: "terminal-drawer",
    file: "components/ThreadTerminalDrawer.tsx",
    pattern: /setAttribute\(\s*"data-workspace-focus-default"\s*,\s*""\s*\)/,
    description: "Terminal input is workspace focus default",
  },
  {
    id: "terminal-input-label",
    surface: "terminal-drawer",
    file: "terminal/ghostty/surface.ts",
    pattern: /setAttribute\(\s*"aria-label"\s*,\s*"Terminal input"\s*\)/,
    description: "Ghostty input aria-label Terminal input",
  },
];

function readRelative(rel: string): string {
  return NodeFS.readFileSync(NodePath.join(WEB_SRC, rel), "utf8");
}

export function runSourceChecks(): ReadonlyArray<CheckResult> {
  return REQUIRED.map((req) => {
    let source: string;
    try {
      source = readRelative(req.file);
    } catch (error) {
      return {
        id: req.id,
        surface: req.surface,
        file: req.file,
        pattern: req.description,
        pass: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    const pass = req.pattern.test(source);
    return {
      id: req.id,
      surface: req.surface,
      file: req.file,
      pattern: req.description,
      pass,
      detail: pass ? undefined : `pattern not found: ${req.pattern}`,
    };
  });
}

function zainProcessCount(): number {
  if (NodeProcess.platform !== "win32") {
    try {
      const out = NodeChildProcess.execFileSync("pgrep", ["-x", "Zain"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean).length;
    } catch {
      return 0;
    }
  }
  try {
    const out = NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "(Get-Process -Name 'Zain' -ErrorAction SilentlyContinue | Measure-Object).Count",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return Number.parseInt(out.trim(), 10) || 0;
  } catch {
    return 0;
  }
}

function defaultInstalledExe(): string {
  if (NodeProcess.platform === "win32") {
    return NodePath.join(
      NodeProcess.env.LOCALAPPDATA ?? NodePath.join(NodeOS.homedir(), "AppData", "Local"),
      "Programs",
      "Zain",
      "Zain.exe",
    );
  }
  return "/Applications/Zain.app/Contents/MacOS/Zain";
}

export type ElectronProbe = Readonly<{
  status: "SKIP" | "READY";
  reason: string;
  executable: string;
  runningCount: number;
}>;

export function probeElectron(executable = defaultInstalledExe()): ElectronProbe {
  const runningCount = zainProcessCount();
  if (runningCount > 0) {
    return {
      status: "SKIP",
      reason: `honest SKIP: ${runningCount} Zain process(es) already running (Electron busy)`,
      executable,
      runningCount,
    };
  }
  if (!NodeFS.existsSync(executable)) {
    return {
      status: "SKIP",
      reason: `honest SKIP: installed executable missing at ${executable}`,
      executable,
      runningCount,
    };
  }
  return {
    status: "READY",
    reason:
      "executable present and no Zain process detected — UI keyboard walkthrough not automated in Increment 1–2",
    executable,
    runningCount,
  };
}

function main(): number {
  const asJson = NodeProcess.argv.includes("--json");
  const wantElectron = NodeProcess.argv.includes("--electron");
  const results = runSourceChecks();
  const failed = results.filter((r) => !r.pass).length;
  const electron = wantElectron ? probeElectron() : undefined;

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          gate: "GATE-A11Y-01",
          claim: "source_aria_markers_only",
          gateClaimed: false,
          root: ROOT,
          passed: results.length - failed,
          failed,
          results,
          electron,
        },
        null,
        2,
      ),
    );
  } else {
    console.log("F-14 keyboard smoke — source aria / focus markers");
    console.log(`Source root: ${WEB_SRC}`);
    console.log("");
    for (const result of results) {
      const mark = result.pass ? "PASS" : "FAIL";
      console.log(
        `${mark}  ${result.id.padEnd(28)}  [${result.surface}]  ${result.file}${
          result.detail ? ` — ${result.detail}` : ""
        }`,
      );
    }
    console.log("");
    console.log(`${results.length - failed} passed, ${failed} failed`);
    if (electron) {
      console.log(`Electron probe: ${electron.status} — ${electron.reason}`);
    }
    console.log("GATE-A11Y-01 is NOT claimed (keyboard walkthrough + contrast still open).");
  }

  // Source failures fail the script. Electron SKIP/READY never fails Increment 1.
  return failed === 0 ? 0 : 1;
}

const isDirectRun = (() => {
  const entry = NodeProcess.argv[1];
  if (!entry) return false;
  try {
    return NodePath.resolve(entry) === NodeURL.fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  NodeProcess.exit(main());
}
