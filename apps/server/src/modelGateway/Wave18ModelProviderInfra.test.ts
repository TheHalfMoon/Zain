// @effect-diagnostics nodeBuiltinImport:off - Wave 18A local model discovery, route selection, schema dialect, and failover qualification tests.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";
import { describe, expect, it } from "@effect/vitest";
import { type DeskGateCaller } from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import { detectLocalRuntimeMetadata, probeAndRecordLocalRoute } from "./CapabilityProbeRunner.ts";
import {
  CAPABILITY_FIXTURES_20,
  CAPABILITY_REPORT_SCALE,
  PATH_TO_20,
  SCALED_CAPABILITY_FIXTURES,
} from "./CapabilityReportFixtures.ts";
import { capabilityReportExitCode, runCapabilityReport } from "./CapabilityReportHarness.ts";
import {
  authorizeLocalEndpointBinding,
  DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES,
} from "./LocalEndpointBinding.ts";
import {
  defaultBudgetFields,
  ModelRouteBudgetTracker,
  sessionBudgetKey,
} from "./ModelRouteBudget.ts";
import {
  layerFromRegistry,
  provisionalLocalOpenAiCompatibleRoute,
  selectAuthorizedRouteWithBudget,
} from "./ModelRouteGate.ts";
import {
  ModelRouteRegistry,
  type HostedAgentRoute,
  type LocalOpenAiCompatibleRoute,
} from "./ModelRouteRegistry.ts";
import { runNativeEngineAgentLoop } from "../nativeEngine/NativeEngineAgentLoop.ts";
import { NativeEngineRuntimeManager } from "../nativeEngine/NativeEngineRuntimeManager.ts";
import { NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonUnknown = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.ZAIN_CORE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 18A integration tests.");
  }
  return found;
}

function resolveReleaseEngineBinary(): string {
  const candidates = [
    process.env.ZAIN_ENGINE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-engine.exe",
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-engine.exe is required for Wave 18A integration tests.");
  }
  return found;
}

async function startCustomHttpServer(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse, bodyText: string) => void,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = NodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      handler(req, res, Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

interface RecordedChatRequest {
  readonly model?: string;
  readonly tools?: ReadonlyArray<{
    readonly type?: string;
    readonly function?: {
      readonly name: string;
      readonly parameters?: Record<string, unknown>;
    };
  }>;
}

interface ScriptedHttpStep {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly jsonError?: unknown;
  readonly chunks?: ReadonlyArray<Record<string, unknown>>;
}

function startScriptedLlmServer(stepsQueue: ScriptedHttpStep[]) {
  return Effect.acquireRelease(
    Effect.tryPromise(async () => {
      const recordedRequests: RecordedChatRequest[] = [];
      const server = NodeHttp.createServer(async (req, res) => {
        if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
          res.writeHead(404);
          res.end();
          return;
        }
        let bodyText = "";
        for await (const chunk of req) {
          bodyText += String(chunk);
        }
        recordedRequests.push(decodeJsonUnknown(bodyText) as RecordedChatRequest);

        const nextStep = stepsQueue.shift();
        if (!nextStep) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(encodeJsonUnknown({ error: "unexpected extra LLM request" }));
          return;
        }
        if (nextStep.status < 200 || nextStep.status >= 300) {
          res.writeHead(nextStep.status, {
            "content-type": "application/json",
            ...nextStep.headers,
          });
          res.end(
            typeof nextStep.jsonError === "string"
              ? nextStep.jsonError
              : encodeJsonUnknown(nextStep.jsonError ?? { error: `HTTP ${nextStep.status}` }),
          );
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const payload of nextStep.chunks ?? []) {
          res.write(`data: ${encodeJsonUnknown(payload)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address() as NodeNet.AddressInfo;
      return {
        completionsUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        recordedRequests,
        server,
      };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  );
}

function withTempSandbox() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w18-"));
      const workspaceDir = NodePath.join(tmpRoot, "workspace");
      const homeDir = NodePath.join(tmpRoot, "home");
      const dataRoot = NodePath.join(tmpRoot, "core-data");
      const logsDir = NodePath.join(tmpRoot, "term-logs");
      NodeFS.mkdirSync(workspaceDir, { recursive: true });
      NodeFS.mkdirSync(homeDir, { recursive: true });
      NodeFS.mkdirSync(dataRoot, { recursive: true });
      NodeFS.mkdirSync(logsDir, { recursive: true });
      return { tmpRoot, workspaceDir, homeDir, dataRoot, logsDir };
    }),
    ({ tmpRoot }) =>
      Effect.sync(() => {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }),
  );
}

function buildWave18Layer(options: {
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly dataRoot: string;
  readonly logsDir: string;
  readonly corePath: string;
  readonly enginePath: string;
  readonly localBaseUrl: string;
  readonly sessionToken: string;
}) {
  const envMap: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    USERPROFILE: options.homeDir,
    ZAIN_CORE_PATH: options.corePath,
    ZAIN_CORE_DATA_ROOT: options.dataRoot,
    ZAIN_ENGINE_PATH: options.enginePath,
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
    ZAIN_CORE_ENFORCE: "0",
  };

  const basePlatformLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeServicesCrypto.layer,
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.Architecture, HostProcess.Architecture.defaultValue()),
    Layer.succeed(HostProcess.WorkingDirectory, options.workspaceDir),
    Layer.succeed(HostProcess.HomeDirectory, options.homeDir),
    Layer.succeed(HostProcess.Environment, envMap),
  );

  const processRunnerLayer = ProcessRunner.layer.pipe(Layer.provide(basePlatformLayer));
  const processHostLayer = ProcessHost.layer.pipe(Layer.provideMerge(basePlatformLayer));
  const coreBridgeLayer = CoreBridgeService.layer.pipe(
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const fsGateLayer = Layer.mergeAll(
    FsGate.layer.pipe(Layer.provideMerge(processHostLayer), Layer.provideMerge(basePlatformLayer)),
    Layer.succeed(FsGateTestQuotaService, {
      availableBytes: 50_000_000_000,
      totalBytes: 200_000_000_000,
    }),
  );
  const ptyAdapterLayer = NodePtyAdapter.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const terminalManagerLayer = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.gen(function* () {
      const ptyAdapter = yield* PtyAdapter.PtyAdapter;
      return yield* TerminalManager.makeWithOptions({
        logsDir: options.logsDir,
        ptyAdapter,
        processKillGraceMs: 50,
        registerTerminalProcesses: () => Effect.void,
        unregisterTerminal: () => Effect.void,
      });
    }),
  ).pipe(
    Layer.provideMerge(ptyAdapterLayer),
    Layer.provideMerge(processRunnerLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
    nativeEngineEnabled: true,
  });

  const deskGateLiveLayer = DeskGateHostLive.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(terminalManagerLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  const runtimeManagerLayer = NativeEngineRuntimeManager.layer.pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(deskGateLiveLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  const localRoute: LocalOpenAiCompatibleRoute = {
    ...provisionalLocalOpenAiCompatibleRoute(),
    id: "local:wave18-sse",
    baseUrl: options.localBaseUrl,
    sessionToken: options.sessionToken,
    allowedProcessImageNames: ["node.exe", "node"],
  };
  const routeGateLayer = layerFromRegistry(new ModelRouteRegistry([localRoute]));

  return Layer.mergeAll(
    runtimeManagerLayer,
    deskGateLiveLayer,
    coreBridgeLayer,
    routeGateLayer,
    FetchHttpClient.layer,
  );
}

describe("Wave 18A Model & Provider Infrastructure", () => {
  it("completes 20/20 Z-11 capability fixtures cleanly with simulated_mock labeling", async () => {
    expect(CAPABILITY_REPORT_SCALE.note).toBe("COMPLETE");
    expect(SCALED_CAPABILITY_FIXTURES).toHaveLength(20);
    expect(CAPABILITY_FIXTURES_20).toBe(SCALED_CAPABILITY_FIXTURES);
    expect(PATH_TO_20).toHaveLength(0);

    const outDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w18-cap20-"));
    try {
      const summary = await runCapabilityReport({
        outDir,
        timeoutMs: 1_000,
        runId: "wave18-20of20",
      });
      expect(summary.qualificationSource).toBe("simulated_mock");
      expect(summary.fixtureCount).toBe(20);
      expect(summary.matched).toBe(20);
      expect(summary.mismatched).toBe(0);
      expect(summary.errorCount).toBe(0);
      expect(capabilityReportExitCode(summary)).toBe(0);

      const byId = new Map(summary.results.map((row) => [row.id, row]));
      expect(byId.get("chat_multiturn_context")?.outcome).toBe("pass");
      expect(byId.get("chat_cancel_stream")?.outcome).toBe("fail");
      expect(byId.get("chat_cancel_stream")?.detail).toBe("stream_cancelled_cleanly");
      expect(byId.get("tool_calls_parallel_two")?.outcome).toBe("pass");
      expect(byId.get("tool_calls_json_args_schema")?.outcome).toBe("pass");
      expect(byId.get("json_schema_array_items")?.outcome).toBe("pass");
      expect(byId.get("json_schema_refuse_extra_keys")?.outcome).toBe("fail");
      expect(byId.get("json_schema_refuse_extra_keys")?.detail).toBe("extra_keys_rejected");
      expect(byId.get("fim_multiline_block")?.outcome).toBe("pass");
      expect(byId.get("latency_cold_vs_warm")?.detail).toMatch(/^cold_ms=\d+;warm_p50_ms=\d+$/);

      // Dead/500 endpoint on chat_cancel_stream must record outcome="error" and fail exit code.
      const err500Server = await startCustomHttpServer((_req, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(encodeJsonUnknown({ error: "dead endpoint" }));
      });
      try {
        const cancelFixture = SCALED_CAPABILITY_FIXTURES.find((f) => f.id === "chat_cancel_stream");
        expect(cancelFixture).toBeDefined();
        const errSummary = await runCapabilityReport({
          outDir,
          baseUrl: err500Server.baseUrl,
          timeoutMs: 300,
          runId: "wave18-cancel-500",
          fixtures: cancelFixture ? [cancelFixture] : [],
        });
        expect(errSummary.errorCount).toBe(1);
        expect(errSummary.mismatched).toBe(1);
        expect(capabilityReportExitCode(errSummary)).toBe(1);
      } finally {
        await err500Server.close();
      }
    } finally {
      NodeFS.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("auto-detects local runtime num_ctx across Ollama, llama.cpp, and MLX/OpenAI and fails closed on invalid values", async () => {
    // 1. Ollama /api/show + full probeAndRecordLocalRoute persistence
    const ollamaServer = await startCustomHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          encodeJsonUnknown({
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "c1",
                      type: "function",
                      function: { name: "probe_ping", arguments: '{"message":"ok"}' },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/api/show") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          encodeJsonUnknown({
            parameters: "temperature 0.2\nnum_ctx 65536\nstop <|eot_id|>",
            model_info: { "qwen2.context_length": 131072 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const route: LocalOpenAiCompatibleRoute = {
        ...provisionalLocalOpenAiCompatibleRoute(),
        id: "local:ollama-qwen",
        baseUrl: ollamaServer.baseUrl,
      };
      const registry = new ModelRouteRegistry([route]);
      const recorded = await probeAndRecordLocalRoute(registry, route.id, {
        model: "qwen2.5-coder:14b",
        timeoutMs: 1_000,
      });
      expect(recorded?.tool_calls).toBe("pass");
      expect(recorded?.context_tokens).toBe(65_536);
      expect(registry.get(route.id)?.probe.context_tokens).toBe(65_536);
    } finally {
      await ollamaServer.close();
    }

    // 2. llama.cpp /props
    const llamaServer = await startCustomHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/props") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(encodeJsonUnknown({ default_generation_settings: { n_ctx: 32768 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const meta = await detectLocalRuntimeMetadata(llamaServer.baseUrl, { timeoutMs: 1_000 });
      expect(meta.runtimeKind).toBe("llama_cpp");
      expect(meta.contextTokens).toBe(32_768);
    } finally {
      await llamaServer.close();
    }

    // 3. MLX /v1/models and out-of-range context guard
    const mlxServer = await startCustomHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          encodeJsonUnknown({
            data: [
              { id: "mlx-community/Qwen2.5-Coder-7B-4bit", owned_by: "mlx", max_model_len: 16384 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const meta = await detectLocalRuntimeMetadata(mlxServer.baseUrl, { timeoutMs: 1_000 });
      expect(meta.runtimeKind).toBe("mlx");
      expect(meta.contextTokens).toBe(16_384);
      expect(meta.discoveredModel).toBe("mlx-community/Qwen2.5-Coder-7B-4bit");
    } finally {
      await mlxServer.close();
    }
  });

  it("enforces local-first route selection, budget filtering, and no silent paid remote fallback", () => {
    const localFast: LocalOpenAiCompatibleRoute = {
      ...provisionalLocalOpenAiCompatibleRoute(),
      id: "local:fast",
      probe: {
        tool_calls: "pass",
        json_schema: "pass",
        context_tokens: 32_768,
        fim: "pass",
        latency_p50_ms: 45,
        locality: "local",
      },
    };
    const lanBackup: LocalOpenAiCompatibleRoute = {
      ...provisionalLocalOpenAiCompatibleRoute(),
      id: "lan:workstation",
      baseUrl: "http://127.0.0.1:8080/v1",
      probe: {
        tool_calls: "pass",
        json_schema: "pass",
        context_tokens: 65_536,
        fim: "pass",
        latency_p50_ms: 90,
        locality: "lan",
      },
    };
    const remotePaid: HostedAgentRoute = {
      id: "hosted:paid-remote",
      kind: "hosted_agent",
      label: "Paid Remote",
      driverKind: "codex",
      effectiveBaseUrl: "https://api.openai.com/v1",
      data_classes_allowed: ["public", "private-plan", "private-code"],
      probe: {
        tool_calls: "pass",
        json_schema: "pass",
        context_tokens: 200_000,
        fim: "fail",
        latency_p50_ms: 300,
        locality: "remote",
      },
      ...defaultBudgetFields(),
    };

    const registry = new ModelRouteRegistry([remotePaid, lanBackup, localFast]);

    // Prefers local -> lan over remote even though remote has larger context.
    const localFirst = registry.selectBestRoute({
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
    });
    expect(localFirst.ok).toBe(true);
    if (localFirst.ok) {
      expect(localFirst.route.id).toBe("local:fast");
      expect(localFirst.rankedRouteIds).toEqual(["local:fast", "lan:workstation"]);
      expect(localFirst.fallbackUsed).toBe(false);
    }

    // Refuses silent remote fallback when only remote satisfies minContextTokens or locals are excluded.
    const refusedRemote = registry.selectBestRoute({
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
      minContextTokens: 128_000,
    });
    expect(refusedRemote.ok).toBe(false);
    if (!refusedRemote.ok) {
      expect(refusedRemote.reason).toContain("LOCAL_FIRST_NO_REMOTE_FALLBACK");
      expect(refusedRemote.blockedRemoteRouteIds).toEqual(["hosted:paid-remote"]);
    }

    // Explicit opt-in allowRemoteFallback: true permits remote route.
    const optedInRemote = registry.selectBestRoute({
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
      minContextTokens: 128_000,
      allowRemoteFallback: true,
    });
    expect(optedInRemote.ok).toBe(true);
    if (optedInRemote.ok) {
      expect(optedInRemote.route.id).toBe("hosted:paid-remote");
      expect(optedInRemote.fallbackUsed).toBe(true);
    }

    // Budget exhaustion skips exhausted local route and falls back to LAN without touching remote.
    const budgetTracker = new ModelRouteBudgetTracker();
    budgetTracker.recordTokens(
      sessionBudgetKey(localFast.id, "inst-1"),
      localFast.maxTokensPerSession,
    );
    const budgetRes = selectAuthorizedRouteWithBudget(
      registry,
      {
        dataClass: "private-code",
        requiredCapabilities: ["tool_calls"],
      },
      { providerInstanceId: "inst-1", budgetTracker },
    );
    expect(budgetRes.ok).toBe(true);
    if (budgetRes.ok) {
      expect(budgetRes.route.id).toBe("lan:workstation");
    }

    // Secrets class always refused fail-closed, even when callerDataClass claims "public", and without mutating tracker.
    const secretsRes = registry.selectBestRoute({
      dataClass: "secrets",
      requiredCapabilities: [],
      allowRemoteFallback: true,
    });
    expect(secretsRes.ok).toBe(false);

    const freshTracker = new ModelRouteBudgetTracker();
    const shadowedSecretsRes = selectAuthorizedRouteWithBudget(
      registry,
      {
        dataClass: "secrets",
        callerDataClass: "public",
        requiredCapabilities: [],
      },
      { providerInstanceId: "inst-never-touched", budgetTracker: freshTracker },
    );
    expect(shadowedSecretsRes.ok).toBe(false);
    expect(
      freshTracker.getUsage(sessionBudgetKey(localFast.id, "inst-never-touched")),
    ).toBeUndefined();

    // Non-finite minContextTokens (NaN) fails closed; NaN latency does not corrupt ranking.
    const nanMinCtx = registry.selectBestRoute({
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
      minContextTokens: Number.NaN,
    });
    expect(nanMinCtx.ok).toBe(false);
    if (!nanMinCtx.ok) {
      expect(nanMinCtx.reason).toContain("INVALID_MIN_CONTEXT_TOKENS");
    }
    const nanLatencyLocal: LocalOpenAiCompatibleRoute = {
      ...localFast,
      id: "local:nan-latency",
      probe: { ...localFast.probe, latency_p50_ms: Number.NaN },
    };
    const nanRankRes = new ModelRouteRegistry([nanLatencyLocal, localFast]).selectBestRoute({
      dataClass: "private-code",
      requiredCapabilities: ["tool_calls"],
    });
    expect(nanRankRes.ok).toBe(true);
    if (nanRankRes.ok) {
      expect(nanRankRes.route.id).toBe("local:fast");
    }

    // Cross-OS allowlist permits ollama / llama-server / mlx_lm.server while refusing bare python3 without sessionToken.
    expect(DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES).toContain("mlx_lm.server");
    const mlxAllowed = authorizeLocalEndpointBinding({
      baseUrl: "http://127.0.0.1:11434/v1",
      policy: {
        allowedProcessImageNames: [...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES],
        sessionToken: null,
      },
      listeningProcess: { pid: 101, imagePath: "/usr/local/bin/mlx_lm.server" },
    });
    expect(mlxAllowed.ok).toBe(true);
    const pythonDenied = authorizeLocalEndpointBinding({
      baseUrl: "http://127.0.0.1:11434/v1",
      policy: {
        allowedProcessImageNames: [...DEFAULT_ALLOWED_PROCESS_IMAGE_NAMES],
        sessionToken: null,
      },
      listeningProcess: { pid: 102, imagePath: "/usr/bin/python3" },
    });
    expect(pythonDenied.ok).toBe(false);
  });

  it.effect(
    "normalizes tool schemas proactively, self-heals learnable 400 rejections, and runs advisory failover without silent remote fallback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* withTempSandbox();
          const corePath = resolveReleaseCoreBinary();
          const enginePath = resolveReleaseEngineBinary();
          const sessionToken = "wave18-local-token";

          const scriptedSteps: ScriptedHttpStep[] = [
            // Turn 1 Step 1: reject `minItems` with HTTP 400 to trigger self-healing learning & retry.
            {
              status: 400,
              jsonError: {
                error: {
                  message:
                    "Invalid schema for function 'custom_tagger': 'minItems' is not permitted.",
                },
              },
            },
            // Turn 1 Retry after schema_recover: succeeds.
            {
              status: 200,
              chunks: [
                {
                  choices: [
                    {
                      delta: { content: "Recovered after schema normalization" },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 120, completion_tokens: 18 },
                },
              ],
            },
            // Turn 2: `minItems` already stripped proactively by DaemonSchemaQuirkStore (0 retries!).
            {
              status: 200,
              chunks: [
                {
                  choices: [
                    { delta: { content: "Fast path with learned quirk" }, finish_reason: "stop" },
                  ],
                  usage: { prompt_tokens: 90, completion_tokens: 12 },
                },
              ],
            },
            // Turn 3: rate limit 429 with Retry-After -> advisory failover strips remote paid candidate.
            {
              status: 429,
              headers: { "retry-after": "30" },
              jsonError: { error: { message: "rate limit exceeded" } },
            },
          ];

          const server = yield* startScriptedLlmServer(scriptedSteps);
          const layer = buildWave18Layer({
            workspaceDir: sandbox.workspaceDir,
            homeDir: sandbox.homeDir,
            dataRoot: sandbox.dataRoot,
            logsDir: sandbox.logsDir,
            corePath,
            enginePath,
            localBaseUrl: server.baseUrl,
            sessionToken,
          });

          yield* Effect.gen(function* () {
            const manager = yield* NativeEngineRuntimeManager;
            const started = yield* manager.syncEnabled(true);
            expect(started.running).toBe(true);
            const engine = Option.getOrThrow(yield* manager.getActiveService);

            const created = yield* engine.createSession({ workingDir: sandbox.workspaceDir });
            const sessionId = created.session_id;

            // Configure custom tool with OpenAI-incompatible top-level oneOf, uri format, AND learnable `minItems`.
            yield* engine.configureTools(sessionId, {
              custom: [
                {
                  name: "custom_tagger",
                  description: "Tag project files cleanly",
                  parameters: {
                    oneOf: [
                      {
                        type: "object",
                        properties: {
                          endpoint: { type: "string", format: "uri" },
                          tags: { type: "array", items: { type: "string" }, minItems: 1 },
                        },
                        required: ["endpoint"],
                      },
                      {
                        type: "object",
                        properties: {
                          note: { type: "string" },
                        },
                      },
                    ],
                  },
                },
              ],
            });

            const caller: DeskGateCaller = {
              clientKind: "zain-desktop",
              sessionId,
              missionId: "mission-wave18",
              projectId: "proj-wave18",
            };
            const routeAuth = {
              driverKind: "opencode",
              providerInstanceId: "inst-wave18",
              callerDataClass: "private-code",
              providerConfig: {
                providerId: "ollama",
                openaiCompatibleBaseUrl: server.baseUrl,
              },
              localSessionToken: sessionToken,
              routeIdOverride: "local:wave18-sse",
            };

            // Turn 1: Proactive normalization removes `oneOf` + `format: "uri"`; 400 learns `minItems` & retries cleanly.
            const res1 = yield* runNativeEngineAgentLoop({
              sessionId,
              userMessage: "Run turn 1",
              caller,
              routeAuth,
              schemaDialect: "openai",
              endpointUrl: server.completionsUrl,
              model: "qwen2.5-coder:7b",
            }).pipe(Effect.provideService(NativeEngineService, engine));
            expect(res1.schemaDialect).toBe("openai");
            expect(res1.schemaRecoveries).toBe(1);
            expect(res1.finalText).toBe("Recovered after schema normalization");

            const firstReqTool = server.recordedRequests[0]?.tools?.find(
              (t) => t.function?.name === "custom_tagger",
            );
            expect(firstReqTool?.function?.parameters?.oneOf).toBeUndefined();
            const firstProps = firstReqTool?.function?.parameters?.properties as Record<
              string,
              Record<string, unknown>
            >;
            expect(firstProps.endpoint?.format).toBeUndefined();
            expect(firstProps.tags?.minItems).toBe(1);

            const retryReqTool = server.recordedRequests[1]?.tools?.find(
              (t) => t.function?.name === "custom_tagger",
            );
            const retryProps = retryReqTool?.function?.parameters?.properties as Record<
              string,
              Record<string, unknown>
            >;
            expect(retryProps.tags?.minItems).toBeUndefined();

            // Turn 2: Learned quirk already stripped on initial request (0 schemaRecoveries).
            const res2 = yield* runNativeEngineAgentLoop({
              sessionId,
              userMessage: "Run turn 2",
              caller,
              routeAuth,
              schemaDialect: "openai",
              endpointUrl: server.completionsUrl,
              model: "qwen2.5-coder:7b",
            }).pipe(Effect.provideService(NativeEngineService, engine));
            expect(res2.schemaRecoveries).toBe(0);
            expect(res2.finalText).toBe("Fast path with learned quirk");
            const turn2Tool = server.recordedRequests[2]?.tools?.find(
              (t) => t.function?.name === "custom_tagger",
            );
            const turn2Props = turn2Tool?.function?.parameters?.properties as Record<
              string,
              Record<string, unknown>
            >;
            expect(turn2Props.tags?.minItems).toBeUndefined();

            // Turn 3: 429 triggers advisory failover; paid remote route is withheld unless allowRemoteFallback=true.
            const failExit = yield* Effect.exit(
              runNativeEngineAgentLoop({
                sessionId,
                userMessage: "Run turn 3 rate limited",
                caller,
                routeAuth,
                schemaDialect: "openai",
                endpointUrl: server.completionsUrl,
                model: "qwen2.5-coder:7b",
                failoverCandidates: [
                  {
                    routeId: "hosted:paid-remote-fallback",
                    model: "gpt-5.4",
                    provider: "OpenAI",
                    apiMethod: "openai-oauth",
                    locality: "remote",
                    available: true,
                  },
                  {
                    routeId: "lan:ollama-backup",
                    model: "qwen2.5-coder:32b",
                    provider: "ollama",
                    apiMethod: "local-openai",
                    locality: "lan",
                    available: true,
                  },
                ],
              }).pipe(Effect.provideService(NativeEngineService, engine)),
            );
            expect(failExit._tag).toBe("Failure");
            if (failExit._tag === "Failure") {
              const causeString = String(failExit.cause);
              expect(causeString).toContain("HTTP 429");
              expect(causeString).toContain("recommended=lan:ollama-backup");
              expect(causeString).toContain("retryAfterSecs=30");
              expect(causeString).toContain("blockedSilentRemoteFallback=true");
              expect(causeString).not.toContain("recommended=hosted:paid-remote-fallback");
            }
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
