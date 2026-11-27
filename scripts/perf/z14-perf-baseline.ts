// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Z-14 perf baseline: Zain installed build only; T3 comparison needs founder download approval. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import type { ElectronApplication, Page } from "playwright-core";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import {
  cleanupLaunchHome,
  closeInstalledApp,
  createLaunchContext,
  THREAD_TITLE,
} from "../journeys/lib/harness.ts";
import { DEFAULT_INSTALLED_EXE } from "../journeys/lib/nsis-install.ts";
import { openSeededThread, runReplayProviderStep } from "../journeys/lib/fwb-steps.ts";

const DEFAULT_OUT_DIR = "D:\\zain-build\\perf";
const DEFAULT_FIXTURE_ROOT = "D:\\zain-build\\perf\\fixtures";
const PRODUCT = "zain";
const T3_STATUS = "BLOCKED_PENDING_FOUNDER_APPROVAL";

type MetricName =
  | "cold_start_ms"
  | "warm_start_ms"
  | "idle_rss_bytes"
  | "terminal_open_ms"
  | "large_repo_open_ms"
  | "git_status_refresh_ms"
  | "diff_render_ms"
  | "agent_turn_overhead_ms";

interface CsvRow {
  readonly timestamp: string;
  readonly product: string;
  readonly metric: string;
  readonly run_index: number;
  readonly value: number | "";
  readonly unit: string;
  readonly free_ram_before_mb: number;
  readonly status: string;
  readonly notes: string;
}

interface SummaryRow {
  readonly product: string;
  readonly metric: string;
  readonly n: number;
  readonly median: number | "";
  readonly p95: number | "";
  readonly status: string;
  readonly notes: string;
}

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    "out-dir": { type: "string" },
    iterations: { type: "string", default: "5" },
    "idle-settle-ms": { type: "string", default: "60000" },
    "file-count": { type: "string", default: "10000" },
    "diff-lines": { type: "string", default: "5000" },
    workspace: { type: "string" },
    "skip-ui-extras": { type: "boolean", default: false },
    "core-only": { type: "boolean", default: false },
    "diff-probe": { type: "boolean", default: false },
    "terminal-probe": { type: "boolean", default: false },
    "agent-probe": { type: "boolean", default: false },
  },
});

const executable = values.executable ?? DEFAULT_INSTALLED_EXE;
const outDir = NodePath.resolve(values["out-dir"] ?? DEFAULT_OUT_DIR);
const diffProbe = values["diff-probe"] === true;
const terminalProbe = values["terminal-probe"] === true;
const agentProbe = values["agent-probe"] === true;
// --diff-probe / --terminal-probe / --agent-probe use --iterations for n (probe-only launches); defaults stay 5.
const iterations = Math.max(1, Number.parseInt(values.iterations ?? "5", 10) || 5);
const idleSettleMs =
  diffProbe || terminalProbe || agentProbe
    ? 2_000
    : Math.max(5_000, Number.parseInt(values["idle-settle-ms"] ?? "60000", 10) || 60_000);
const targetFileCount = Math.max(
  100,
  Number.parseInt(values["file-count"] ?? "10000", 10) || 10_000,
);
const diffLines = Math.max(100, Number.parseInt(values["diff-lines"] ?? "5000", 10) || 5_000);
const coreOnly = values["core-only"] === true;
const skipUiExtras =
  diffProbe || terminalProbe || agentProbe ? false : values["skip-ui-extras"] === true || coreOnly;

if (!NodeFS.existsSync(executable)) {
  throw new Error(`Executable missing: ${executable}`);
}

NodeFS.mkdirSync(outDir, { recursive: true });
NodeFS.mkdirSync(DEFAULT_FIXTURE_ROOT, { recursive: true });

const runId = new Date().toISOString().replace(/[:.]/g, "-");
const csvPath = NodePath.join(outDir, `z14-baseline-${runId}.csv`);
const summaryPath = NodePath.join(outDir, `z14-summary-${runId}.csv`);
const machinePath = NodePath.join(outDir, `z14-machine-${runId}.json`);
const rows: CsvRow[] = [];
const notesGlobal: string[] = [];

function csvEscape(value: string | number): string {
  const s = String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function writeCsv(
  path: string,
  header: ReadonlyArray<string>,
  body: ReadonlyArray<ReadonlyArray<string | number>>,
) {
  const lines = [header.join(",")];
  for (const row of body) {
    lines.push(row.map(csvEscape).join(","));
  }
  NodeFS.writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

function freeRamMb(): number {
  try {
    const out = NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "[math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1024,1)",
      ],
      { encoding: "utf8", windowsHide: true },
    ).trim();
    return Number.parseFloat(out) || 0;
  } catch {
    return Math.round(NodeOS.freemem() / (1024 * 1024));
  }
}

function machineDescription(): Record<string, unknown> {
  let cpu = "unknown";
  let totalMb = Math.round(NodeOS.totalmem() / (1024 * 1024));
  try {
    cpu = NodeChildProcess.execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "(Get-CimInstance Win32_Processor).Name"],
      { encoding: "utf8", windowsHide: true },
    ).trim();
  } catch {
    // keep unknown
  }
  try {
    const os = NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "[math]::Round((Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize/1024,1)",
      ],
      { encoding: "utf8", windowsHide: true },
    ).trim();
    totalMb = Number.parseFloat(os) || totalMb;
  } catch {
    // keep NodeOS
  }

  const contention = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 12 Name,Id,@{N='WS_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}} | ConvertTo-Json -Compress`,
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();

  let exeSha = "";
  try {
    const hash = NodeCrypto.createHash("sha256");
    const fd = NodeFS.openSync(executable, "r");
    const buf = Buffer.alloc(1024 * 1024);
    try {
      let n = 0;
      while ((n = NodeFS.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, n));
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    exeSha = hash.digest("hex").toUpperCase();
  } catch (error) {
    exeSha = `hash_failed:${error instanceof Error ? error.message : String(error)}`;
  }

  return {
    capturedAt: new Date().toISOString(),
    cpu,
    totalRamMb: totalMb,
    freeRamMb: freeRamMb(),
    os: `${NodeOS.type()} ${NodeOS.release()}`,
    platform: HostProcess.Platform.defaultValue(),
    arch: HostProcess.Architecture.defaultValue(),
    executable,
    executableSha256: exeSha,
    contentionTop12: (() => {
      try {
        return JSON.parse(contention);
      } catch {
        return contention;
      }
    })(),
    notes: [
      "AC power / reboot-free cold start (no StandbyList flush unless admin).",
      "Upstream T3 comparison BLOCKED_PENDING_FOUNDER_APPROVAL — do not download.",
    ],
  };
}

function killZainProcesses(): { readonly killed: number; readonly remaining: number } {
  try {
    NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Get-Process -Name 'Zain' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 400; (Get-Process -Name 'Zain' -ErrorAction SilentlyContinue | Measure-Object).Count`,
      ],
      { encoding: "utf8", windowsHide: true },
    );
  } catch {
    // ignore
  }
  // Also catch orphaned helpers whose ImageName still contains Zain
  try {
    NodeChildProcess.execFileSync("taskkill.exe", ["/F", "/IM", "Zain.exe"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // no process
  }
  const remaining = Number.parseInt(
    NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `(Get-Process -Name 'Zain' -ErrorAction SilentlyContinue | Measure-Object).Count`,
      ],
      { encoding: "utf8", windowsHide: true },
    ).trim() || "0",
    10,
  );
  return { killed: remaining === 0 ? 1 : 0, remaining };
}

function sumZainRssBytes(): {
  readonly bytes: number;
  readonly pids: number[];
  readonly names: string[];
} {
  const raw = NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `$procs = Get-Process -Name 'Zain' -ErrorAction SilentlyContinue; if (-not $procs) { '{"bytes":0,"pids":[],"names":[]}' } else { $bytes = ($procs | Measure-Object WorkingSet64 -Sum).Sum; $pids = @($procs.Id); $names = @($procs.ProcessName); @{ bytes = [int64]$bytes; pids = $pids; names = $names } | ConvertTo-Json -Compress }`,
    ],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  try {
    const parsed = JSON.parse(raw) as {
      bytes: number;
      pids: number[] | number;
      names: string[] | string;
    };
    const pids = Array.isArray(parsed.pids) ? parsed.pids : [parsed.pids];
    const names = Array.isArray(parsed.names) ? parsed.names : [parsed.names];
    return { bytes: Number(parsed.bytes) || 0, pids, names };
  } catch {
    return { bytes: 0, pids: [], names: [] };
  }
}

function tryClearFileCache(): string {
  // EmptyStandbyList requires admin + Sysinternals-style helper; skip honestly.
  return "file_cache_clear=SKIPPED_NO_ADMIN_HELPER";
}

function ensureGitRepo(root: string) {
  if (!NodeFS.existsSync(NodePath.join(root, ".git"))) {
    NodeChildProcess.execFileSync("git", ["init"], { cwd: root, stdio: "pipe" });
    NodeChildProcess.execFileSync("git", ["config", "user.email", "z14@zain.local"], {
      cwd: root,
      stdio: "pipe",
    });
    NodeChildProcess.execFileSync("git", ["config", "user.name", "Z14 Perf"], {
      cwd: root,
      stdio: "pipe",
    });
  }
}

function countFiles(root: string): number {
  let n = 0;
  const walk = (dir: string) => {
    for (const ent of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === ".zain") continue;
      const p = NodePath.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else n += 1;
    }
  };
  walk(root);
  return n;
}

/** Build or reuse a synthetic git fixture. Prefer honesty over forcing 50k under RAM pressure. */
function ensureSyntheticWorkspace(fileCount: number): {
  readonly workspace: string;
  readonly fileCount: number;
  readonly note: string;
} {
  if (values.workspace) {
    const ws = NodePath.resolve(values.workspace);
    if (!NodeFS.existsSync(ws)) throw new Error(`Workspace missing: ${ws}`);
    const n = countFiles(ws);
    return {
      workspace: ws,
      fileCount: n,
      note: `using_provided_workspace files=${n}`,
    };
  }

  const tag = `synth-${fileCount}`;
  const workspace = NodePath.join(DEFAULT_FIXTURE_ROOT, tag);
  const marker = NodePath.join(workspace, ".z14-file-count");
  if (NodeFS.existsSync(marker)) {
    const existing = Number.parseInt(NodeFS.readFileSync(marker, "utf8").trim(), 10);
    if (existing >= fileCount) {
      return {
        workspace,
        fileCount: existing,
        note: `reused_fixture files=${existing} target=${fileCount}`,
      };
    }
  }

  NodeFS.mkdirSync(workspace, { recursive: true });
  ensureGitRepo(workspace);

  const started = Date.now();
  const budgetMs = 180_000;
  let created = 0;
  const batchSize = 500;
  while (created < fileCount) {
    if (Date.now() - started > budgetMs) {
      notesGlobal.push(
        `synthetic_repo_stopped_at_${created}_of_${fileCount}_after_${Date.now() - started}ms_budget`,
      );
      break;
    }
    const end = Math.min(created + batchSize, fileCount);
    for (let i = created; i < end; i++) {
      const bucket = String(i % 200);
      const dir = NodePath.join(workspace, "tree", bucket);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, `f${i}.txt`), `z14 ${i}\n`, "utf8");
    }
    created = end;
  }

  // Diff fixture file (committed baseline).
  const diffPath = NodePath.join(workspace, "DIFF_FIXTURE.txt");
  const baseline = Array.from({ length: diffLines }, (_, i) => `base line ${i}`).join("\n") + "\n";
  NodeFS.writeFileSync(diffPath, baseline, "utf8");
  NodeFS.writeFileSync(
    NodePath.join(workspace, "README.md"),
    `# Z14 synthetic (${created} files)\n`,
    "utf8",
  );

  NodeChildProcess.execFileSync("git", ["add", "-A"], { cwd: workspace, stdio: "pipe" });
  try {
    NodeChildProcess.execFileSync("git", ["commit", "-m", `z14 fixture ${created} files`], {
      cwd: workspace,
      stdio: "pipe",
    });
  } catch {
    // maybe nothing new
  }
  NodeFS.writeFileSync(marker, String(created), "utf8");

  const note =
    created < 50_000
      ? `scaled_fixture files=${created} (50k target deferred under time/RAM; honest scale)`
      : `full_50k_fixture files=${created}`;
  return { workspace, fileCount: created, note };
}

function prepareDiffFixture(workspace: string, lines: number): string {
  const diffPath = NodePath.join(workspace, "DIFF_FIXTURE.txt");
  const changed =
    Array.from({ length: lines }, (_, i) => `changed line ${i} ${Date.now()}`).join("\n") + "\n";
  NodeFS.writeFileSync(diffPath, changed, "utf8");
  return "DIFF_FIXTURE.txt";
}

function pushRow(partial: Omit<CsvRow, "timestamp">) {
  rows.push({ timestamp: new Date().toISOString(), ...partial });
  console.log(
    `Z14_METRIC product=${partial.product} metric=${partial.metric} run=${partial.run_index} value=${partial.value} status=${partial.status}`,
  );
}

function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!;
}

function p95(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1);
  return s[Math.max(0, idx)]!;
}

async function waitInteractive(page: Page, timeoutMs = 90_000) {
  const thread = page.locator("li[data-thread-item]", { hasText: THREAD_TITLE });
  await thread.waitFor({ timeout: timeoutMs });
  // Title proves shell painted.
  await page.waitForFunction(() => document.title.length > 0, { timeout: 15_000 }).catch(() => {});
}

async function measureTerminalOpen(page: Page): Promise<number> {
  const toggle = page.getByRole("button", { name: "Toggle terminal drawer" });
  await toggle.waitFor({ timeout: 30_000 });
  if ((await toggle.getAttribute("aria-pressed")) === "true") {
    await toggle.click();
    await NodeTimersPromises.setTimeout(400);
  }
  const t0 = performance.now();
  await toggle.click();
  const canvas = page.locator("[data-terminal-owner] canvas").first();
  await canvas.waitFor({ timeout: 60_000 });
  return performance.now() - t0;
}

async function measureGitStatusRefresh(workspace: string): Promise<number> {
  // App-mediated refresh is hard to hook; measure host git status as the lower bound
  // and note that UI refresh path needs a later probe.
  const t0 = performance.now();
  NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
    cwd: workspace,
    stdio: "pipe",
  });
  return performance.now() - t0;
}

async function openDiffPanel(page: Page) {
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
}

async function selectUncommittedDiffScope(page: Page) {
  const scopeTrigger = page.getByRole("button", { name: /Diff scope:/i }).first();
  await scopeTrigger.waitFor({ timeout: 45_000 });
  // Already on Uncommitted — skip menu churn.
  const label = (await scopeTrigger.getAttribute("aria-label").catch(() => null)) ?? "";
  if (/Uncommitted/i.test(label)) return;
  await scopeTrigger.click();
  const uncommitted = page
    .getByRole("menuitemradio", { name: /^Uncommitted$/i })
    .or(page.getByRole("menuitem", { name: /^Uncommitted$/i }))
    .or(page.getByText(/^Uncommitted$/));
  await uncommitted.first().waitFor({ timeout: 15_000 });
  await uncommitted.first().click();
  await NodeTimersPromises.setTimeout(600);
}

async function measureDiffRender(page: Page, dirtyName: string): Promise<number> {
  await openDiffPanel(page);
  await selectUncommittedDiffScope(page);
  const refresh = page.getByRole("button", { name: /^Refresh diff$/i });
  const canRefresh = await refresh.isVisible().catch(() => false);
  // Start the timer immediately before the refresh click with no artificial sleep inside the timed window.
  const t0 = performance.now();
  if (canRefresh) {
    await refresh.click().catch(() => {});
  }
  // Prefer the file-row hit; basename alone can match unrelated chrome text.
  const hit = page
    .getByText(dirtyName, { exact: false })
    .or(page.getByRole("button", { name: new RegExp(dirtyName.replace(".", "\\."), "i") }))
    .first();
  await hit.waitFor({ timeout: 90_000 });
  return performance.now() - t0;
}

async function measureAgentTurnOverhead(page: Page): Promise<number> {
  // Replay provider: local, no remote model — wall time ≈ orchestration overhead.
  const t0 = performance.now();
  await runReplayProviderStep(page);
  return performance.now() - t0;
}

async function launchTimed(options: {
  readonly workspace: string;
  readonly artifactsDir: string;
  readonly providerMode: "none" | "replay";
}): Promise<{
  readonly app: ElectronApplication;
  readonly page: Page;
  readonly home: string;
  readonly startMs: number;
}> {
  const ctx = createLaunchContext({
    executable,
    workspace: options.workspace,
    artifactsDir: options.artifactsDir,
    providerMode: options.providerMode,
    projectTitle: "Zain Z14 Perf",
  });

  const t0 = performance.now();
  const { _electron } = await import("playwright-core");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_CONFIG_HOME: NodePath.join(ctx.home, ".config"),
    XDG_DATA_HOME: NodePath.join(ctx.home, ".local/share"),
    ZAIN_HOME: ctx.zainHome,
    ZAIN_TELEMETRY_ENABLED: "false",
    ZAIN_DISABLE_AUTO_UPDATE: "true",
  };
  const app = await _electron.launch({
    executablePath: ctx.executable,
    args: ["--no-sandbox"],
    env,
    timeout: 90_000,
  });
  const page = await app.firstWindow({ timeout: 90_000 });
  await waitInteractive(page);
  // Diff / terminal probes need an active thread + cwd; list visibility alone is not enough.
  await openSeededThread(page);
  const startMs = performance.now() - t0;
  return { app, page, home: ctx.home, startMs };
}

async function safeClose(app: ElectronApplication | undefined, home: string | undefined) {
  await closeInstalledApp(app);
  killZainProcesses();
  if (home) cleanupLaunchHome(home);
  await NodeTimersPromises.setTimeout(1_000);
}

function emitBlockedT3Rows() {
  const metrics: MetricName[] = [
    "cold_start_ms",
    "warm_start_ms",
    "idle_rss_bytes",
    "terminal_open_ms",
    "large_repo_open_ms",
    "git_status_refresh_ms",
    "diff_render_ms",
    "agent_turn_overhead_ms",
  ];
  for (const metric of metrics) {
    pushRow({
      product: "t3_upstream",
      metric,
      run_index: 0,
      value: "",
      unit: metric.endsWith("_bytes") ? "bytes" : "ms",
      free_ram_before_mb: freeRamMb(),
      status: T3_STATUS,
      notes: "Founder approval required before downloading upstream T3 release pin; not measured.",
    });
  }
}

async function main() {
  console.log(`Z14_START executable=${executable}`);
  console.log(`Z14_OUT=${outDir}`);
  console.log(
    `Z14_ITERATIONS=${iterations} idleSettleMs=${idleSettleMs} fileCount=${targetFileCount}`,
  );

  const machine = machineDescription();
  NodeFS.writeFileSync(machinePath, `${JSON.stringify(machine, null, 2)}\n`, "utf8");
  console.log(`Z14_MACHINE_JSON=${machinePath}`);
  notesGlobal.push(tryClearFileCache());

  const fixture = ensureSyntheticWorkspace(targetFileCount);
  notesGlobal.push(fixture.note);
  console.log(`Z14_WORKSPACE=${fixture.workspace} files=${fixture.fileCount} (${fixture.note})`);

  killZainProcesses();
  emitBlockedT3Rows();

  const artifactsRoot = NodePath.join(outDir, `artifacts-${runId}`);
  NodeFS.mkdirSync(artifactsRoot, { recursive: true });

  // Lean path: only Uncommitted diff_render, n from --iterations; kill Zain between runs.
  if (diffProbe) {
    for (let i = 1; i <= iterations; i++) {
      console.log(`\nZ14_ITER ${i}/${iterations} diff-probe`);
      killZainProcesses();
      await NodeTimersPromises.setTimeout(1_500);

      let app: ElectronApplication | undefined;
      let home: string | undefined;
      const freeBefore = freeRamMb();
      try {
        const launched = await launchTimed({
          workspace: fixture.workspace,
          artifactsDir: NodePath.join(artifactsRoot, `diff-probe-${i}`),
          providerMode: "none",
        });
        app = launched.app;
        home = launched.home;
        console.log(`Z14_DIFF_PROBE_SETTLE_MS=${idleSettleMs}`);
        await NodeTimersPromises.setTimeout(idleSettleMs);
        const dirty = prepareDiffFixture(fixture.workspace, diffLines);
        const diffMs = await measureDiffRender(launched.page, dirty);
        const value = Math.round(diffMs);
        pushRow({
          product: PRODUCT,
          metric: "diff_render_ms",
          run_index: i,
          value,
          unit: "ms",
          free_ram_before_mb: freeBefore,
          status: diffLines >= 5_000 ? "OK" : "SCALED_FIXTURE",
          notes: `dirty=${dirty}; lines=${diffLines}; scope=Uncommitted; refresh=clicked; mode=diff-probe; files=${fixture.fileCount}; ${fixture.note}`,
        });
        console.log(`Z14_DIFF_RENDER_MS iter=${i} value=${value}`);
      } catch (error) {
        pushRow({
          product: PRODUCT,
          metric: "diff_render_ms",
          run_index: i,
          value: "",
          unit: "ms",
          free_ram_before_mb: freeBefore,
          status: "FAIL",
          notes: String(error instanceof Error ? error.message : error),
        });
        console.error(error);
      } finally {
        await safeClose(app, home);
      }
      flushCsv();
    }
  } else if (terminalProbe) {
    // Lean path: only terminal_open_ms, n from --iterations; kill Zain between runs.
    // launchTimed already opens the seeded thread (needed for terminal drawer cwd).
    for (let i = 1; i <= iterations; i++) {
      console.log(`\nZ14_ITER ${i}/${iterations} terminal-probe`);
      killZainProcesses();
      await NodeTimersPromises.setTimeout(1_500);

      let app: ElectronApplication | undefined;
      let home: string | undefined;
      const freeBefore = freeRamMb();
      try {
        const launched = await launchTimed({
          workspace: fixture.workspace,
          artifactsDir: NodePath.join(artifactsRoot, `terminal-probe-${i}`),
          providerMode: "none",
        });
        app = launched.app;
        home = launched.home;
        console.log(`Z14_TERMINAL_PROBE_SETTLE_MS=${idleSettleMs}`);
        await NodeTimersPromises.setTimeout(idleSettleMs);
        const termMs = await measureTerminalOpen(launched.page);
        const value = Math.round(termMs);
        pushRow({
          product: PRODUCT,
          metric: "terminal_open_ms",
          run_index: i,
          value,
          unit: "ms",
          free_ram_before_mb: freeBefore,
          status: "OK",
          notes: `toggle=Toggle terminal drawer; canvas=[data-terminal-owner] canvas; mode=terminal-probe; files=${fixture.fileCount}; ${fixture.note}`,
        });
        console.log(`Z14_TERMINAL_OPEN_MS iter=${i} value=${value}`);
      } catch (error) {
        pushRow({
          product: PRODUCT,
          metric: "terminal_open_ms",
          run_index: i,
          value: "",
          unit: "ms",
          free_ram_before_mb: freeBefore,
          status: "FAIL",
          notes: String(error instanceof Error ? error.message : error),
        });
        console.error(error);
      } finally {
        await safeClose(app, home);
      }
      flushCsv();
    }
  } else if (agentProbe) {
    // Lean path: only agent_turn_overhead_ms via replay provider; n from --iterations; kill Zain between runs.
    for (let i = 1; i <= iterations; i++) {
      console.log(`\nZ14_ITER ${i}/${iterations} agent-probe`);
      killZainProcesses();
      await NodeTimersPromises.setTimeout(1_500);

      let app: ElectronApplication | undefined;
      let home: string | undefined;
      const freeBefore = freeRamMb();
      try {
        const launched = await launchTimed({
          workspace: fixture.workspace,
          artifactsDir: NodePath.join(artifactsRoot, `agent-probe-${i}`),
          providerMode: "replay",
        });
        app = launched.app;
        home = launched.home;
        console.log(`Z14_AGENT_PROBE_SETTLE_MS=${idleSettleMs}`);
        await NodeTimersPromises.setTimeout(idleSettleMs);
        const overhead = await measureAgentTurnOverhead(launched.page);
        const value = Math.round(overhead);
        pushRow({
          product: PRODUCT,
          metric: "agent_turn_overhead_ms",
          run_index: i,
          value,
          unit: "ms",
          free_ram_before_mb: freeBefore,
          status: "OK_REPLAY",
          notes: `replay_provider; excludes remote model time by construction (local showcase stream); mode=agent-probe; files=${fixture.fileCount}; ${fixture.note}`,
        });
        console.log(`Z14_AGENT_TURN_OVERHEAD_MS iter=${i} value=${value}`);
      } catch (error) {
        pushRow({
          product: PRODUCT,
          metric: "agent_turn_overhead_ms",
          run_index: i,
          value: "",
          unit: "ms",
          free_ram_before_mb: freeBefore,
          status: "FAIL",
          notes: String(error instanceof Error ? error.message : error),
        });
        console.error(error);
      } finally {
        await safeClose(app, home);
      }
      flushCsv();
    }
  } else {
    for (let i = 1; i <= iterations; i++) {
      console.log(`\nZ14_ITER ${i}/${iterations} core`);
      killZainProcesses();
      await NodeTimersPromises.setTimeout(1_500);

      const freeBeforeCold = freeRamMb();
      let app: ElectronApplication | undefined;
      let home: string | undefined;
      try {
        const launched = await launchTimed({
          workspace: fixture.workspace,
          artifactsDir: NodePath.join(artifactsRoot, `cold-${i}`),
          providerMode: "none",
        });
        app = launched.app;
        home = launched.home;
        pushRow({
          product: PRODUCT,
          metric: "cold_start_ms",
          run_index: i,
          value: Math.round(launched.startMs),
          unit: "ms",
          free_ram_before_mb: freeBeforeCold,
          status: "OK",
          notes: `${fixture.note}; interactive=thread_item`,
        });

        // Large-repo open is the same cold open when workspace is the synthetic fixture.
        pushRow({
          product: PRODUCT,
          metric: "large_repo_open_ms",
          run_index: i,
          value: Math.round(launched.startMs),
          unit: "ms",
          free_ram_before_mb: freeBeforeCold,
          status: fixture.fileCount >= 50_000 ? "OK" : "SCALED_FIXTURE",
          notes: `same_as_cold_start_with_workspace; ${fixture.note}`,
        });

        console.log(`Z14_IDLE_SETTLE_MS=${idleSettleMs}`);
        await NodeTimersPromises.setTimeout(idleSettleMs);
        const rss = sumZainRssBytes();
        pushRow({
          product: PRODUCT,
          metric: "idle_rss_bytes",
          run_index: i,
          value: rss.bytes,
          unit: "bytes",
          free_ram_before_mb: freeRamMb(),
          status: rss.bytes > 0 ? "OK" : "WARN_NO_PROCESS",
          notes: `settle_ms=${idleSettleMs}; pids=${rss.pids.join("|")}; names=${rss.names.join("|")}; GATE wants 5min idle — this run uses configured settle`,
        });

        if (!skipUiExtras && i === 1) {
          // One-shot UI extras on first iteration to limit RAM pressure.
          try {
            const termMs = await measureTerminalOpen(launched.page);
            pushRow({
              product: PRODUCT,
              metric: "terminal_open_ms",
              run_index: 1,
              value: Math.round(termMs),
              unit: "ms",
              free_ram_before_mb: freeRamMb(),
              status: "OK",
              notes: "single_run_under_ram_budget; expand to 5 later",
            });
          } catch (error) {
            pushRow({
              product: PRODUCT,
              metric: "terminal_open_ms",
              run_index: 1,
              value: "",
              unit: "ms",
              free_ram_before_mb: freeRamMb(),
              status: "FAIL",
              notes: String(error instanceof Error ? error.message : error),
            });
          }

          try {
            const gitMs = await measureGitStatusRefresh(fixture.workspace);
            pushRow({
              product: PRODUCT,
              metric: "git_status_refresh_ms",
              run_index: 1,
              value: Math.round(gitMs * 1000) / 1000,
              unit: "ms",
              free_ram_before_mb: freeRamMb(),
              status: "HOST_GIT_ONLY",
              notes:
                "host `git status --porcelain` wall time; UI-mediated refresh not instrumented yet",
            });
          } catch (error) {
            pushRow({
              product: PRODUCT,
              metric: "git_status_refresh_ms",
              run_index: 1,
              value: "",
              unit: "ms",
              free_ram_before_mb: freeRamMb(),
              status: "FAIL",
              notes: String(error instanceof Error ? error.message : error),
            });
          }

          try {
            const dirty = prepareDiffFixture(fixture.workspace, diffLines);
            const diffMs = await measureDiffRender(launched.page, dirty);
            pushRow({
              product: PRODUCT,
              metric: "diff_render_ms",
              run_index: 1,
              value: Math.round(diffMs),
              unit: "ms",
              free_ram_before_mb: freeRamMb(),
              status: diffLines >= 5_000 ? "OK" : "SCALED_FIXTURE",
              notes: `dirty=${dirty}; lines=${diffLines}; scope=Uncommitted; refresh=clicked`,
            });
          } catch (error) {
            pushRow({
              product: PRODUCT,
              metric: "diff_render_ms",
              run_index: 1,
              value: "",
              unit: "ms",
              free_ram_before_mb: freeRamMb(),
              status: "FAIL",
              notes: String(error instanceof Error ? error.message : error),
            });
          }
        }
      } catch (error) {
        pushRow({
          product: PRODUCT,
          metric: "cold_start_ms",
          run_index: i,
          value: "",
          unit: "ms",
          free_ram_before_mb: freeBeforeCold,
          status: "FAIL",
          notes: String(error instanceof Error ? error.message : error),
        });
        console.error(error);
      } finally {
        await safeClose(app, home);
      }

      // Warm start within 60 s of close.
      const freeBeforeWarm = freeRamMb();
      let warmApp: ElectronApplication | undefined;
      let warmHome: string | undefined;
      try {
        const warm = await launchTimed({
          workspace: fixture.workspace,
          artifactsDir: NodePath.join(artifactsRoot, `warm-${i}`),
          providerMode: "none",
        });
        warmApp = warm.app;
        warmHome = warm.home;
        pushRow({
          product: PRODUCT,
          metric: "warm_start_ms",
          run_index: i,
          value: Math.round(warm.startMs),
          unit: "ms",
          free_ram_before_mb: freeBeforeWarm,
          status: "OK",
          notes: "relaunch_within_60s_of_prior_close",
        });
      } catch (error) {
        pushRow({
          product: PRODUCT,
          metric: "warm_start_ms",
          run_index: i,
          value: "",
          unit: "ms",
          free_ram_before_mb: freeBeforeWarm,
          status: "FAIL",
          notes: String(error instanceof Error ? error.message : error),
        });
        console.error(error);
      } finally {
        await safeClose(warmApp, warmHome);
      }

      // Persist CSV after each iteration so a mid-run abort still leaves evidence.
      flushCsv();
    }
  }

  // Optional agent-turn overhead (replay) — one run, separate launch to avoid compounding RSS.
  // Skipped when --agent-probe already measured n from --iterations.
  if (!skipUiExtras && !diffProbe && !terminalProbe && !agentProbe) {
    console.log("\nZ14_AGENT_TURN_OVERHEAD");
    killZainProcesses();
    let app: ElectronApplication | undefined;
    let home: string | undefined;
    const freeBefore = freeRamMb();
    try {
      const launched = await launchTimed({
        workspace: fixture.workspace,
        artifactsDir: NodePath.join(artifactsRoot, "agent-turn"),
        providerMode: "replay",
      });
      app = launched.app;
      home = launched.home;
      const overhead = await measureAgentTurnOverhead(launched.page);
      pushRow({
        product: PRODUCT,
        metric: "agent_turn_overhead_ms",
        run_index: 1,
        value: Math.round(overhead),
        unit: "ms",
        free_ram_before_mb: freeBefore,
        status: "OK_REPLAY",
        notes:
          "replay_provider; excludes remote model time by construction (local showcase stream)",
      });
    } catch (error) {
      pushRow({
        product: PRODUCT,
        metric: "agent_turn_overhead_ms",
        run_index: 1,
        value: "",
        unit: "ms",
        free_ram_before_mb: freeBefore,
        status: "FAIL",
        notes: String(error instanceof Error ? error.message : error),
      });
      console.error(error);
    } finally {
      await safeClose(app, home);
    }
  }

  flushCsv();
  const summary = buildSummary();
  writeCsv(
    summaryPath,
    ["product", "metric", "n", "median", "p95", "status", "notes"],
    summary.map((s) => [s.product, s.metric, s.n, s.median, s.p95, s.status, s.notes]),
  );

  console.log(`\nZ14_CSV=${csvPath}`);
  console.log(`Z14_SUMMARY=${summaryPath}`);
  console.log(`Z14_NOTES=${notesGlobal.join("; ")}`);
  console.log(`Z14_T3_COMPARISON=${T3_STATUS}`);
}

function flushCsv() {
  writeCsv(
    csvPath,
    [
      "timestamp",
      "product",
      "metric",
      "run_index",
      "value",
      "unit",
      "free_ram_before_mb",
      "status",
      "notes",
    ],
    rows.map((r) => [
      r.timestamp,
      r.product,
      r.metric,
      r.run_index,
      r.value,
      r.unit,
      r.free_ram_before_mb,
      r.status,
      r.notes,
    ]),
  );
}

function buildSummary(): SummaryRow[] {
  const out: SummaryRow[] = [];
  const byKey = new Map<string, CsvRow[]>();
  for (const row of rows) {
    const key = `${row.product}::${row.metric}`;
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }
  for (const [key, list] of byKey) {
    const [product, metric] = key.split("::") as [string, string];
    const ok = list.filter(
      (r) => typeof r.value === "number" && r.status !== "FAIL" && r.status !== T3_STATUS,
    );
    const values = ok.map((r) => r.value as number);
    out.push({
      product,
      metric,
      n: values.length,
      median: values.length ? Math.round(median(values) * 1000) / 1000 : "",
      p95: values.length ? Math.round(p95(values) * 1000) / 1000 : "",
      status: product === "t3_upstream" ? T3_STATUS : values.length ? "MEASURED" : "NO_SAMPLES",
      notes: list.map((r) => r.status).join("|"),
    });
  }
  return out;
}

main().catch((error) => {
  console.error(error);
  flushCsv();
  process.exitCode = 1;
});
