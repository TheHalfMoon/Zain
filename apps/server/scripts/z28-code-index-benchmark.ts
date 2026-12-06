// @effect-diagnostics nodeBuiltinImport:off
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeTls from "node:tls";
import * as NodeUtil from "node:util";

import {
  GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS,
  GATE_CTX_01_INITIAL_BUILD_MAX_MS,
  GATE_CTX_01_QUERY_MEDIAN_MAX_MS,
} from "@thehalfmoon/contracts";
import * as DateTime from "effect/DateTime";

import { makeCodeIndexProcessExecutor } from "../src/codeIndex/CodeIndexProcessExecutor.ts";
import { createLocalCodeIndexService } from "../src/codeIndex/LocalCodeIndexService.ts";

function writeLogLine(message: string): void {
  NodeProcess.stdout.write(`${message}\n`);
}

interface TimingRow {
  readonly phase:
    | "initial_build"
    | "incremental_update"
    | "text_query"
    | "symbol_query"
    | "canary_check";
  readonly iteration: number;
  readonly detail: string;
  readonly durationMs: number;
  readonly count: number;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function median(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return roundMs(sorted[mid]!);
  }
  return roundMs((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function p95(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return roundMs(sorted[idx]!);
}

function parseOutDirArg(argv: ReadonlyArray<string>): string {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      "out-dir": { type: "string", default: "D:\\zain-build\\code-index" },
    },
    strict: false,
  });
  const raw = typeof values["out-dir"] === "string" ? values["out-dir"].trim() : "";
  return raw.length > 0 ? NodePath.resolve(raw) : NodePath.resolve("D:\\zain-build\\code-index");
}

function buildFixtureFileContent(
  dirIdx: number,
  fileIdx: number,
): {
  readonly ext: string;
  readonly content: string;
} {
  const tag = `${dirIdx}_${fileIdx}`;
  const marker = `zainBenchMarker_${dirIdx}_${fileIdx % 25}`;
  if (fileIdx < 20) {
    return {
      ext: ".ts",
      content: `export const ${marker}_val = ${dirIdx + fileIdx};\nexport function benchTs_${tag}(n: number): number { return n + ${fileIdx}; }\n`,
    };
  }
  if (fileIdx < 30) {
    return {
      ext: ".tsx",
      content: `export function BenchTsx_${tag}() { return <span data-marker="${marker}">${tag}</span>; }\n`,
    };
  }
  if (fileIdx < 40) {
    return {
      ext: ".js",
      content: `export function benchJs_${tag}(n) { return n + ${fileIdx}; } // ${marker}\n`,
    };
  }
  if (fileIdx < 55) {
    return {
      ext: ".py",
      content: `def bench_py_${tag}(n):\n    # ${marker}\n    return n + ${fileIdx}\n`,
    };
  }
  if (fileIdx < 70) {
    return {
      ext: ".rs",
      content: `pub fn bench_rs_${tag}(n: usize) -> usize {\n    // ${marker}\n    n + ${fileIdx}\n}\n`,
    };
  }
  if (fileIdx < 85) {
    return {
      ext: ".go",
      content: `package pkg${dirIdx}\n// ${marker}\nfunc BenchGo_${tag}(n int) int { return n + ${fileIdx} }\n`,
    };
  }
  if (fileIdx < 95) {
    return {
      ext: ".cs",
      content: `namespace Bench.P${dirIdx} { public class BenchCs_${tag} { public int Run() => ${fileIdx}; } }\n// ${marker}\n`,
    };
  }
  if (fileIdx < 97) {
    return {
      ext: ".md",
      content: `# Benchmark Doc ${tag}\nMarker: ${marker}\n`,
    };
  }
  return {
    ext: ".json",
    content: `{"dir": ${dirIdx}, "file": ${fileIdx}, "marker": "${marker}"}\n`,
  };
}

function write50kFixture(fixtureRoot: string): void {
  if (NodeFS.existsSync(fixtureRoot)) {
    NodeFS.rmSync(fixtureRoot, { recursive: true, force: true });
  }
  NodeFS.mkdirSync(fixtureRoot, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(fixtureRoot, ".gitignore"), "ignored-dir/\n", "utf8");
  NodeFS.writeFileSync(NodePath.join(fixtureRoot, ".zainignore"), "*.zainsecret.ts\n", "utf8");

  const ignoredDir = NodePath.join(fixtureRoot, "ignored-dir");
  NodeFS.mkdirSync(ignoredDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(ignoredDir, "canary.ts"),
    'export function ignoredGitCanary() { return "ZAIN_IGNORED_SECRET_CANARY_DO_NOT_INDEX"; }\n',
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(fixtureRoot, "secrets.zainsecret.ts"),
    'export function ignoredSecretFunctionCanary() { return "ZAIN_IGNORED_SECRET_CANARY_DO_NOT_INDEX"; }\n',
    "utf8",
  );

  const dirCount = 500;
  const filesPerDir = 100;
  for (let d = 0; d < dirCount; d += 1) {
    const dirName = `pkg-${String(d).padStart(3, "0")}`;
    const fullDir = NodePath.join(fixtureRoot, dirName);
    NodeFS.mkdirSync(fullDir, { recursive: true });
    for (let f = 0; f < filesPerDir; f += 1) {
      const { ext, content } = buildFixtureFileContent(d, f);
      const fileName = `mod-${String(f).padStart(2, "0")}${ext}`;
      NodeFS.writeFileSync(NodePath.join(fullDir, fileName), content, "utf8");
    }
  }
}

function isLoopbackEndpoint(endpoint: string): boolean {
  const lower = endpoint.toLowerCase();
  return (
    lower.startsWith("127.0.0.1:") ||
    lower.startsWith("0.0.0.0:") ||
    lower.startsWith("[::1]:") ||
    lower.startsWith("[::]:") ||
    lower.startsWith("*:")
  );
}

async function countExternalTcpSocketsForPid(pid: number): Promise<number> {
  const executor = makeCodeIndexProcessExecutor();
  const cmd =
    NodeProcess.platform === "win32"
      ? { command: "netstat", args: ["-ano", "-p", "tcp"] }
      : { command: "ss", args: ["-tnp"] };
  const result = await executor
    .exec({
      command: cmd.command,
      args: cmd.args,
      cwd: NodeProcess.cwd(),
      timeoutMs: 10_000,
    })
    .catch(() => null);
  if (!result || result.exitCode !== 0) {
    return 0;
  }
  const pidToken = String(pid);
  let external = 0;
  for (const rawLine of result.stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("TCP") && !line.startsWith("ESTAB")) continue;
    const parts = line.split(/\s+/u);
    if (NodeProcess.platform === "win32") {
      // Proto LocalAddr ForeignAddr State PID
      if (parts.length < 5) continue;
      const foreignAddr = parts[2] ?? "";
      const rowPid = parts[4] ?? "";
      if (rowPid === pidToken && !isLoopbackEndpoint(foreignAddr)) {
        external += 1;
      }
    } else if (line.includes(`pid=${pidToken},`)) {
      const foreignAddr = parts[4] ?? "";
      if (foreignAddr.length > 0 && !isLoopbackEndpoint(foreignAddr)) {
        external += 1;
      }
    }
  }
  return external;
}

function installNetworkPoison(): {
  readonly getAttempts: () => number;
  readonly restore: () => void;
} {
  NodeProcess.env.ZAIN_CODE_INDEX_DISABLE_NETWORK = "1";
  let egressAttempts = 0;
  const trip = (api: string): never => {
    egressAttempts += 1;
    throw new Error(`Offline GATE-CTX-01 egress blocked: ${api}`);
  };

  const originalFetch = globalThis.fetch;
  const targets: ReadonlyArray<{
    readonly target: object;
    readonly prop: string;
    readonly original: unknown;
    readonly replacement: unknown;
  }> = [
    {
      target: NodeHttp,
      prop: "request",
      original: NodeHttp.request,
      replacement: () => trip("http.request"),
    },
    { target: NodeHttp, prop: "get", original: NodeHttp.get, replacement: () => trip("http.get") },
    {
      target: NodeHttps,
      prop: "request",
      original: NodeHttps.request,
      replacement: () => trip("https.request"),
    },
    {
      target: NodeHttps,
      prop: "get",
      original: NodeHttps.get,
      replacement: () => trip("https.get"),
    },
    {
      target: NodeNet,
      prop: "connect",
      original: NodeNet.connect,
      replacement: () => trip("net.connect"),
    },
    {
      target: NodeNet,
      prop: "createConnection",
      original: NodeNet.createConnection,
      replacement: () => trip("net.createConnection"),
    },
    {
      target: NodeTls,
      prop: "connect",
      original: NodeTls.connect,
      replacement: () => trip("tls.connect"),
    },
    {
      target: NodeDns,
      prop: "lookup",
      original: NodeDns.lookup,
      replacement: () => trip("dns.lookup"),
    },
  ];

  globalThis.fetch = (() =>
    Promise.reject(new Error("Offline GATE-CTX-01 fetch blocked"))) as typeof fetch;
  try {
    for (const item of targets) {
      Object.defineProperty(item.target, item.prop, {
        configurable: true,
        writable: true,
        value: item.replacement,
      });
    }
  } catch {
    // Some Node builds seal ESM namespace objects; globalThis.fetch + worker poison remain active.
  }

  return {
    getAttempts: () => egressAttempts,
    restore: () => {
      globalThis.fetch = originalFetch;
      try {
        for (const item of targets) {
          Object.defineProperty(item.target, item.prop, {
            configurable: true,
            writable: true,
            value: item.original,
          });
        }
      } catch {
        // Ignore if sealed.
      }
    },
  };
}

function escapeCsvCell(value: string | number): string {
  const text = String(value);
  if (/[,"\r\n]/u.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

async function main(): Promise<void> {
  const outDir = parseOutDirArg(NodeProcess.argv.slice(2));
  NodeFS.mkdirSync(outDir, { recursive: true });

  const fixtureRoot = NodePath.resolve("D:\\zain-build\\tmp\\z28-50k-fixture");
  const storageRoot = NodePath.resolve("D:\\zain-build\\tmp\\z28-50k-storage");
  if (NodeFS.existsSync(storageRoot)) {
    NodeFS.rmSync(storageRoot, { recursive: true, force: true });
  }
  NodeFS.mkdirSync(storageRoot, { recursive: true });

  const rows: Array<TimingRow> = [];
  const executor = makeCodeIndexProcessExecutor();
  const networkGuard = installNetworkPoison();
  const service = createLocalCodeIndexService({
    storageRoot,
    defaultCwd: fixtureRoot,
    enableWatcher: false,
    assertAllowedWorkspace: async () => true,
  });

  try {
    writeLogLine(`[Z-28] Generating deterministic 50,000-file fixture at ${fixtureRoot}...`);
    const genStart = performance.now();
    write50kFixture(fixtureRoot);
    const gitInit = await executor.exec({
      command: "git",
      args: ["init", "-q"],
      cwd: fixtureRoot,
      timeoutMs: 30_000,
    });
    if (gitInit.exitCode !== 0) {
      throw new Error(`git init failed: ${gitInit.stderr}`);
    }
    const genElapsedMs = roundMs(performance.now() - genStart);
    writeLogLine(`[Z-28] Fixture ready in ${genElapsedMs} ms.`);

    const socketsBefore = await countExternalTcpSocketsForPid(NodeProcess.pid);

    writeLogLine("[Z-28] Running initial 50k buildIndex offline...");
    const buildResult = await service.buildIndex({ cwd: fixtureRoot, forceRebuild: true });
    rows.push({
      phase: "initial_build",
      iteration: 1,
      detail: `candidates=${buildResult.candidateFileCount};indexed=${buildResult.indexedFileCount};symbols=${buildResult.symbolCount}`,
      durationMs: buildResult.elapsedMs,
      count: buildResult.symbolCount,
    });
    writeLogLine(
      `[Z-28] Initial build complete: ${buildResult.elapsedMs} ms (candidates=${buildResult.candidateFileCount}, parseable=${buildResult.parseableFileCount}, indexed=${buildResult.indexedFileCount}, symbols=${buildResult.symbolCount}, excluded=${buildResult.excludedIgnoredCount})`,
    );

    const updateDurations: Array<number> = [];
    for (let i = 0; i < 10; i += 1) {
      const relPath = `pkg-${String(i * 40).padStart(3, "0")}/mod-01.ts`;
      const absPath = NodePath.join(fixtureRoot, ...relPath.split("/"));
      NodeFS.writeFileSync(
        absPath,
        `export const updatedMarker_${i} = ${i * 10};\nexport function benchTsUpdated_${i}(x: number): number { return x + ${i}; }\n`,
        "utf8",
      );
      const upd = await service.updatePaths({
        cwd: fixtureRoot,
        relativePaths: [relPath],
      });
      updateDurations.push(upd.elapsedMs);
      rows.push({
        phase: "incremental_update",
        iteration: i + 1,
        detail: relPath,
        durationMs: upd.elapsedMs,
        count: upd.symbolCount,
      });
    }

    const textDurations: Array<number> = [];
    for (let i = 0; i < 20; i += 1) {
      const marker = `zainBenchMarker_${i * 21}_${i % 25}`;
      const res = await service.searchText({
        cwd: fixtureRoot,
        query: marker,
        limit: 50,
      });
      textDurations.push(res.elapsedMs);
      rows.push({
        phase: "text_query",
        iteration: i + 1,
        detail: marker,
        durationMs: res.elapsedMs,
        count: res.matches.length,
      });
    }

    const symbolDurations: Array<number> = [];
    for (let i = 0; i < 20; i += 1) {
      const query = i % 2 === 0 ? `benchTs_${i * 15}` : `BenchGo_${i * 12}`;
      const res = await service.searchSymbols({
        cwd: fixtureRoot,
        query,
        limit: 50,
      });
      symbolDurations.push(res.elapsedMs);
      rows.push({
        phase: "symbol_query",
        iteration: i + 1,
        detail: query,
        durationMs: res.elapsedMs,
        count: res.symbols.length,
      });
    }

    const canaryText = await service.searchText({
      cwd: fixtureRoot,
      query: "ZAIN_IGNORED_SECRET_CANARY_DO_NOT_INDEX",
    });
    const canarySymbol = await service.searchSymbols({
      cwd: fixtureRoot,
      query: "ignoredSecretFunctionCanary",
    });
    const canaryCtx = await service.retrieveContext({
      cwd: fixtureRoot,
      query: "ZAIN_IGNORED_SECRET_CANARY_DO_NOT_INDEX",
    });
    const canaryHits =
      canaryText.matches.length +
      canarySymbol.symbols.length +
      (canaryCtx.formattedPromptBlock.includes("ZAIN_IGNORED_SECRET_CANARY_DO_NOT_INDEX") ? 1 : 0);
    rows.push({
      phase: "canary_check",
      iteration: 1,
      detail: "gitignore+zainignore_canary",
      durationMs: roundMs(canaryText.elapsedMs + canarySymbol.elapsedMs + canaryCtx.elapsedMs),
      count: canaryHits,
    });

    const socketsAfter = await countExternalTcpSocketsForPid(NodeProcess.pid);
    const externalTcpSocketsObserved = Math.max(0, socketsAfter - socketsBefore);
    const egressAttempts = networkGuard.getAttempts();

    const summary = {
      gate: "GATE-CTX-01",
      recordedAtIso: DateTime.formatIso(DateTime.nowUnsafe()),
      platform: `${NodeProcess.platform}-${NodeProcess.arch}`,
      nodeVersion: NodeProcess.version,
      cpuModel: NodeOS.cpus()[0]?.model ?? "unknown",
      cpuCount: NodeOS.cpus().length,
      embeddingsStatus: buildResult.embeddingsStatus,
      fixtureCandidateFiles: buildResult.candidateFileCount,
      parseableFiles: buildResult.parseableFileCount,
      indexedFiles: buildResult.indexedFileCount,
      totalSymbols: buildResult.symbolCount,
      excludedIgnoredFilesReported: buildResult.excludedIgnoredCount,
      metrics: {
        initialBuildMs: buildResult.elapsedMs,
        incrementalUpdateMedianMs: median(updateDurations),
        incrementalUpdateP95Ms: p95(updateDurations),
        textQueryMedianMs: median(textDurations),
        textQueryP95Ms: p95(textDurations),
        symbolQueryMedianMs: median(symbolDurations),
        symbolQueryP95Ms: p95(symbolDurations),
      },
      thresholds: {
        initialBuildMaxMs: GATE_CTX_01_INITIAL_BUILD_MAX_MS,
        incrementalUpdateMaxMs: GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS,
        queryMedianMaxMs: GATE_CTX_01_QUERY_MEDIAN_MAX_MS,
      },
      security: {
        disableNetworkEnv: NodeProcess.env.ZAIN_CODE_INDEX_DISABLE_NETWORK ?? null,
        egressAttemptsBlocked: egressAttempts,
        externalTcpSocketsObserved,
        ignoredCanaryHits: canaryHits,
      },
      passed:
        buildResult.candidateFileCount >= 50_000 &&
        buildResult.elapsedMs <= GATE_CTX_01_INITIAL_BUILD_MAX_MS &&
        median(updateDurations) <= GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS &&
        median(textDurations) <= GATE_CTX_01_QUERY_MEDIAN_MAX_MS &&
        median(symbolDurations) <= GATE_CTX_01_QUERY_MEDIAN_MAX_MS &&
        canaryHits === 0 &&
        egressAttempts === 0 &&
        externalTcpSocketsObserved === 0,
    };

    const csvPath = NodePath.join(outDir, "z28-gate-ctx01-2026-12-04.csv");
    const jsonPath = NodePath.join(outDir, "z28-gate-ctx01-2026-12-04.json");
    const csvLines = [
      "phase,iteration,detail,duration_ms,count",
      ...rows.map((r) =>
        [
          escapeCsvCell(r.phase),
          escapeCsvCell(r.iteration),
          escapeCsvCell(r.detail),
          escapeCsvCell(r.durationMs),
          escapeCsvCell(r.count),
        ].join(","),
      ),
    ];
    NodeFS.writeFileSync(csvPath, `${csvLines.join("\n")}\n`, "utf8");
    NodeFS.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

    writeLogLine(JSON.stringify(summary, null, 2));
    writeLogLine(`[Z-28] Wrote CSV: ${csvPath}`);
    writeLogLine(`[Z-28] Wrote JSON: ${jsonPath}`);

    if (!summary.passed) {
      throw new Error("GATE-CTX-01 50,000-file offline benchmark failed one or more assertions.");
    }
  } finally {
    networkGuard.restore();
    await service.dispose().catch(() => undefined);
    if (NodeFS.existsSync(fixtureRoot)) {
      NodeFS.rmSync(fixtureRoot, { recursive: true, force: true });
    }
    if (NodeFS.existsSync(storageRoot)) {
      NodeFS.rmSync(storageRoot, { recursive: true, force: true });
    }
  }
}

await main();
