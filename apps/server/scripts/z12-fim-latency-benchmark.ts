#!/usr/bin/env node
/**
 * Z-12 / GATE-PERF-07 latency & zero-egress benchmark harness:
 * Executes 20 diverse FIM prompts x 5 runs (100 completions) via LocalEditorCompletionService
 * against a live local OpenAI-compatible runtime (default Ollama http://127.0.0.1:11434/v1).
 */
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - host-side benchmark CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

import { GATE_PERF_07_P50_THRESHOLD_MS, RECOMMENDED_LOCAL_FIM_MODEL } from "@thehalfmoon/contracts";

import { isLocalhostEndpointUrl } from "../src/modelGateway/HostedEffectiveEndpoint.ts";
import { createLocalEditorCompletionService } from "../src/modelGateway/LocalEditorCompletionService.ts";
import { ModelRouteBudgetTracker } from "../src/modelGateway/ModelRouteBudget.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  unprobedResult,
} from "../src/modelGateway/ModelRouteRegistry.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

interface BenchmarkPrompt {
  readonly id: string;
  readonly relativePath: string;
  readonly languageId: string;
  readonly prefix: string;
  readonly suffix: string;
}

const BENCHMARK_PROMPTS: ReadonlyArray<BenchmarkPrompt> = [
  {
    id: "ts-add",
    relativePath: "src/math.ts",
    languageId: "typescript",
    prefix: "export function add(a: number, b: number): number {\n  return ",
    suffix: ";\n}\n",
  },
  {
    id: "ts-clamp",
    relativePath: "src/clamp.ts",
    languageId: "typescript",
    prefix:
      "export function clamp(val: number, min: number, max: number): number {\n  return Math.min(max, ",
    suffix: ");\n}\n",
  },
  {
    id: "ts-is-empty",
    relativePath: "src/str.ts",
    languageId: "typescript",
    prefix: "export function isBlank(s: string): boolean {\n  return s.trim().length ",
    suffix: ";\n}\n",
  },
  {
    id: "ts-sum",
    relativePath: "src/sum.ts",
    languageId: "typescript",
    prefix: "export function sum(xs: number[]): number {\n  return xs.reduce((acc, n) => ",
    suffix: ", 0);\n}\n",
  },
  {
    id: "ts-first",
    relativePath: "src/arr.ts",
    languageId: "typescript",
    prefix:
      "export function firstOrNull<T>(items: readonly T[]): T | null {\n  return items.length > 0 ? ",
    suffix: " : null;\n}\n",
  },
  {
    id: "ts-iface",
    relativePath: "src/user.ts",
    languageId: "typescript",
    prefix: "export interface User {\n  readonly id: string;\n  readonly ",
    suffix: ": string;\n}\n",
  },
  {
    id: "ts-map",
    relativePath: "src/map.ts",
    languageId: "typescript",
    prefix:
      "export function pluckIds(rows: Array<{ id: string }>): string[] {\n  return rows.map((r) => ",
    suffix: ");\n}\n",
  },
  {
    id: "ts-guard",
    relativePath: "src/guard.ts",
    languageId: "typescript",
    prefix:
      "export function nonEmpty(value: string | null): value is string {\n  return typeof value === 'string' && ",
    suffix: ";\n}\n",
  },
  {
    id: "py-add",
    relativePath: "app/math.py",
    languageId: "python",
    prefix: "def multiply(a: int, b: int) -> int:\n    return ",
    suffix: "\n",
  },
  {
    id: "py-even",
    relativePath: "app/num.py",
    languageId: "python",
    prefix: "def is_even(n: int) -> bool:\n    return n % 2 ",
    suffix: "\n",
  },
  {
    id: "py-join",
    relativePath: "app/fmt.py",
    languageId: "python",
    prefix: "def csv_line(cols: list[str]) -> str:\n    return ",
    suffix: ".join(cols)\n",
  },
  {
    id: "py-dict",
    relativePath: "app/cfg.py",
    languageId: "python",
    prefix: "def get_port(cfg: dict[str, int]) -> int:\n    return cfg.get(",
    suffix: ", 8080)\n",
  },
  {
    id: "rs-add",
    relativePath: "src/lib.rs",
    languageId: "rust",
    prefix: "pub fn square(x: i64) -> i64 {\n    ",
    suffix: "\n}\n",
  },
  {
    id: "rs-opt",
    relativePath: "src/opt.rs",
    languageId: "rust",
    prefix: "pub fn unwrap_or_zero(v: Option<i32>) -> i32 {\n    v.unwrap_or(",
    suffix: ")\n}\n",
  },
  {
    id: "rs-ok",
    relativePath: "src/res.rs",
    languageId: "rust",
    prefix:
      "pub fn parse_flag(flag: bool) -> Result<(), &'static str> {\n    if flag { Ok(()) } else { ",
    suffix: " }\n}\n",
  },
  {
    id: "go-max",
    relativePath: "pkg/math.go",
    languageId: "go",
    prefix: "func maxInt(a, b int) int {\n\tif a > b {\n\t\treturn ",
    suffix: "\n\t}\n\treturn b\n}\n",
  },
  {
    id: "go-len",
    relativePath: "pkg/str.go",
    languageId: "go",
    prefix: "func isEmpty(s string) bool {\n\treturn len(",
    suffix: ") == 0\n}\n",
  },
  {
    id: "js-json",
    relativePath: "src/json.js",
    languageId: "javascript",
    prefix: "export function safeJson(obj) {\n  return JSON.",
    suffix: "(obj);\n}\n",
  },
  {
    id: "ts-err",
    relativePath: "src/err.ts",
    languageId: "typescript",
    prefix:
      "export function errorMessage(e: unknown): string {\n  return e instanceof Error ? e.message : ",
    suffix: ";\n}\n",
  },
  {
    id: "ts-bool",
    relativePath: "src/bool.ts",
    languageId: "typescript",
    prefix: "export function negate(flag: boolean): boolean {\n  return ",
    suffix: ";\n}\n",
  },
];

function parseCliArgs() {
  const { values } = NodeUtil.parseArgs({
    options: {
      "base-url": { type: "string", default: "http://127.0.0.1:11434/v1" },
      model: { type: "string", default: RECOMMENDED_LOCAL_FIM_MODEL },
      "out-dir": { type: "string", default: "D:\\zain-build\\model-gateway" },
      runs: { type: "string", default: "5" },
      "max-tokens": { type: "string", default: "16" },
    },
  });
  return {
    baseUrl: values["base-url"] ?? "http://127.0.0.1:11434/v1",
    model: values.model ?? RECOMMENDED_LOCAL_FIM_MODEL,
    outDir: values["out-dir"] ?? "D:\\zain-build\\model-gateway",
    runsPerPrompt: Math.max(1, Number.parseInt(values.runs ?? "5", 10)),
    maxTokens: Math.max(8, Number.parseInt(values["max-tokens"] ?? "16", 10)),
  };
}

function percentile(sorted: ReadonlyArray<number>, q: number): number {
  const rank = Math.max(1, Math.min(sorted.length, Math.ceil(q * sorted.length)));
  return Math.round(sorted[rank - 1]! * 10) / 10;
}

async function sampleNonLoopbackSockets(): Promise<number> {
  if (NodePath.sep !== "\\") return 0;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-NetTCPConnection -State Established,SynSent -ErrorAction SilentlyContinue | Where-Object { $_.RemoteAddress -notin @('127.0.0.1','::1','0.0.0.0','::') } | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if (($p -and ($p.ProcessName -match '^(ollama|llama-server)$')) -or ($_.OwningProcess -eq ${NodeProcess.pid})) { "$($p.ProcessName):$($_.RemoteAddress):$($_.RemotePort)" } }`,
      ],
      { timeout: 4_000, windowsHide: true },
    );
    const lines = stdout
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return lines.length;
  } catch {
    return 0;
  }
}

async function main() {
  const cfg = parseCliArgs();
  if (!isLocalhostEndpointUrl(cfg.baseUrl)) {
    console.error(`Refusing non-localhost baseUrl for Z-12 benchmark: ${cfg.baseUrl}`);
    NodeProcess.exit(1);
  }

  let loopbackRequests = 0;
  let nonLoopbackRequests = 0;
  const inspectedFetch: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (isLocalhostEndpointUrl(urlStr)) {
      loopbackRequests += 1;
    } else {
      nonLoopbackRequests += 1;
      throw new Error(`Z-12 egress violation: blocked request to non-loopback URL ${urlStr}`);
    }
    return await globalThis.fetch(input, init);
  };

  const registry = new ModelRouteRegistry([
    {
      id: "local:openai-compatible:default",
      kind: "local_openai_compatible",
      label: "Local Ollama",
      baseUrl: cfg.baseUrl,
      processImage: null,
      allowedProcessImageNames: ["ollama.exe", "llama-server.exe"],
      sessionToken: null,
      data_classes_allowed: ["public", "private-plan", "private-code"],
      probe: unprobedResult("local"),
      ...defaultBudgetFields(),
      maxTokensPerSession: 5_000_000,
    },
  ]);

  const service = createLocalEditorCompletionService({
    registry,
    budgetTracker: new ModelRouteBudgetTracker(),
    fetch: inspectedFetch,
    fimTimeoutMs: 25_000,
    defaultModel: cfg.model,
  });

  // 1 warm-up completion (excluded from the 20x5 stats, recorded as warmupMs).
  const warmup = await service.completeFim({
    relativePath: BENCHMARK_PROMPTS[0]!.relativePath,
    languageId: BENCHMARK_PROMPTS[0]!.languageId,
    prefix: BENCHMARK_PROMPTS[0]!.prefix,
    suffix: BENCHMARK_PROMPTS[0]!.suffix,
    model: cfg.model,
    maxTokens: cfg.maxTokens,
    allowAboveThreshold: true,
  });

  const rows: Array<{
    readonly promptId: string;
    readonly run: number;
    readonly latencyMs: number;
    readonly suggestionLength: number;
    readonly suggestionPreview: string;
  }> = [];

  let peakExternalSockets = await sampleNonLoopbackSockets();

  for (let run = 1; run <= cfg.runsPerPrompt; run += 1) {
    for (let idx = 0; idx < BENCHMARK_PROMPTS.length; idx += 1) {
      const prompt = BENCHMARK_PROMPTS[idx]!;
      const res = await service.completeFim({
        relativePath: prompt.relativePath,
        languageId: prompt.languageId,
        prefix: prompt.prefix,
        suffix: prompt.suffix,
        model: cfg.model,
        maxTokens: cfg.maxTokens,
        allowAboveThreshold: true,
      });
      rows.push({
        promptId: prompt.id,
        run,
        latencyMs: res.latencyMs,
        suggestionLength: res.suggestion.length,
        suggestionPreview: res.suggestion.replaceAll(/[\r\n]+/gu, "\\n").slice(0, 48),
      });
      if (idx === 0) {
        const s = await sampleNonLoopbackSockets();
        if (s > peakExternalSockets) peakExternalSockets = s;
      }
    }
  }

  const endExternalSockets = await sampleNonLoopbackSockets();
  if (endExternalSockets > peakExternalSockets) peakExternalSockets = endExternalSockets;

  const sorted = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const p50Ms = percentile(sorted, 0.5);
  const p95Ms = percentile(sorted, 0.95);
  const minMs = sorted[0] ?? 0;
  const maxMs = sorted[sorted.length - 1] ?? 0;
  const meanMs =
    Math.round((sorted.reduce((acc, x) => acc + x, 0) / Math.max(1, sorted.length)) * 10) / 10;
  const nonEmptyCount = rows.filter((r) => r.suggestionLength > 0).length;
  const statusAfter = service.getStatus();

  NodeFS.mkdirSync(cfg.outDir, { recursive: true });
  const csvPath = NodePath.join(cfg.outDir, "z12-fim-benchmark-2026-12-04.csv");
  const jsonPath = NodePath.join(cfg.outDir, "z12-fim-benchmark-2026-12-04.json");

  const csvLines = [
    "prompt_id,run,latency_ms,suggestion_length,suggestion_preview",
    ...rows.map(
      (r) =>
        `${r.promptId},${r.run},${r.latencyMs},${r.suggestionLength},"${r.suggestionPreview.replaceAll('"', '""')}"`,
    ),
  ];
  NodeFS.writeFileSync(csvPath, `${csvLines.join("\n")}\n`, "utf8");

  const summary = {
    date: "2026-12-04",
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    promptCount: BENCHMARK_PROMPTS.length,
    runsPerPrompt: cfg.runsPerPrompt,
    totalMeasured: rows.length,
    nonEmptyCount,
    warmupMs: warmup.latencyMs,
    minMs,
    meanMs,
    p50Ms,
    p95Ms,
    maxMs,
    thresholdP50Ms: GATE_PERF_07_P50_THRESHOLD_MS,
    gatePerf07Met: p50Ms <= GATE_PERF_07_P50_THRESHOLD_MS,
    serviceAutoDisabledState: statusAfter.autoDisabled,
    serviceAutoDisabledReason: statusAfter.autoDisabledReason,
    loopbackRequests,
    nonLoopbackRequests,
    peakExternalOllamaNodeSockets: peakExternalSockets,
    csvPath,
    jsonPath,
  };
  NodeFS.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(summary, null, 2));

  if (nonLoopbackRequests > 0) {
    NodeProcess.exit(2);
  }
}

await main();
