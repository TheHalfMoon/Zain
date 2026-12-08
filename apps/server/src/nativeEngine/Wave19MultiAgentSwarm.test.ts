// @effect-diagnostics nodeBuiltinImport:off - End-to-end Wave 19A parallel worktree multi-agent swarm tests.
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
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import {
  authorizeBeforeNetworkWithRegistry,
  layerFromRegistry,
  provisionalLocalOpenAiCompatibleRoute,
  type LocalOpenAiCompatibleRoute,
} from "../modelGateway/ModelRouteGate.ts";
import { ModelRouteRegistry } from "../modelGateway/ModelRouteRegistry.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProcessRunner from "../processRunner.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { DiskSpaceProbe } from "../security/DestructiveOperationGuards.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as GitVcsDriverModule from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { getNativeEngineStatusSnapshot } from "./NativeEngineInspector.ts";
import { NativeEngineRuntimeManager } from "./NativeEngineRuntimeManager.ts";
import { NativeEngineService } from "./NativeEngineService.ts";
import { selectAuthorizedFailoverRoute, spawnSwarmWorker } from "./NativeEngineSwarmCoordinator.ts";
import {
  findDisallowedGitIndexEntries,
  isPathWithinFileScope,
  normalizeScopePattern,
  parseGitStatusPorcelainZ,
  runMultiAgentSwarm,
  verifyWorktreeChangedFilesScope,
} from "./NativeEngineSwarmOrchestrator.ts";
import { computeSwarmConcurrencyLimit } from "./SwarmResourceGovernor.ts";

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
    throw new Error("Compiled release zain-core.exe is required for Wave 19A tests.");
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
    throw new Error("Compiled release zain-engine.exe is required for Wave 19A tests.");
  }
  return found;
}

interface SwarmLlmAction {
  readonly filePath?: string;
  readonly content?: string;
  readonly finalText: string;
  readonly onAfterToolOutput?: (() => Promise<void>) | undefined;
}

function extractTaskIdFromMessages(
  messages: ReadonlyArray<Record<string, unknown>>,
): string | null {
  for (const msg of messages) {
    const content = typeof msg.content === "string" ? msg.content : "";
    const match = /^Task ID:\s*([a-zA-Z0-9_-]+)/m.exec(content);
    if (match?.[1]) return match[1];
  }
  return null;
}

function startTaskRoutedSseServer(actionsByTaskId: Readonly<Record<string, SwarmLlmAction>>) {
  return Effect.acquireRelease(
    Effect.tryPromise(async () => {
      const requestCountsByTask = new Map<string, number>();
      const toolNamesByTask = new Map<string, ReadonlyArray<string>>();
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
        const body = decodeJsonUnknown(bodyText) as {
          readonly messages?: ReadonlyArray<Record<string, unknown>>;
          readonly tools?: ReadonlyArray<{ readonly function?: { readonly name?: string } }>;
        };
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const taskId = extractTaskIdFromMessages(messages);
        if (!taskId || !(taskId in actionsByTaskId)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(encodeJsonUnknown({ error: `unknown taskId '${String(taskId)}'` }));
          return;
        }
        requestCountsByTask.set(taskId, (requestCountsByTask.get(taskId) ?? 0) + 1);
        const toolNames = Array.isArray(body.tools)
          ? body.tools
              .map((t) => t.function?.name)
              .filter((name): name is string => typeof name === "string")
          : [];
        toolNamesByTask.set(taskId, toolNames);

        const action = actionsByTaskId[taskId]!;
        const hasToolOutput = messages.some((m) => m.role === "tool");
        if (hasToolOutput && action.onAfterToolOutput) {
          await action.onAfterToolOutput();
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });

        if (!hasToolOutput && action.filePath && action.content !== undefined) {
          const payload = {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call-${taskId}-write`,
                      type: "function",
                      function: {
                        name: "fs_write",
                        arguments: encodeJsonUnknown({
                          path: action.filePath,
                          content: action.content,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 180, completion_tokens: 45 },
          };
          res.write(`data: ${encodeJsonUnknown(payload)}\n\n`);
        } else {
          const payload = {
            choices: [
              {
                delta: { content: action.finalText },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 210, completion_tokens: 28 },
          };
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
        requestCountsByTask,
        toolNamesByTask,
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

function withTempSwarmSandbox() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w19-"));
      const repoRoot = NodePath.join(tmpRoot, "repo");
      const worktreesRoot = NodePath.join(tmpRoot, "worktrees");
      const homeDir = NodePath.join(tmpRoot, "home");
      const dataRoot = NodePath.join(tmpRoot, "core-data");
      const logsDir = NodePath.join(tmpRoot, "term-logs");
      NodeFS.mkdirSync(repoRoot, { recursive: true });
      NodeFS.mkdirSync(worktreesRoot, { recursive: true });
      NodeFS.mkdirSync(homeDir, { recursive: true });
      NodeFS.mkdirSync(dataRoot, { recursive: true });
      NodeFS.mkdirSync(logsDir, { recursive: true });
      return { tmpRoot, repoRoot, worktreesRoot, homeDir, dataRoot, logsDir };
    }),
    ({ tmpRoot }) =>
      Effect.sync(() => {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }),
  );
}

function buildWave19Layer(options: {
  readonly repoRoot: string;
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
    Layer.succeed(HostProcess.WorkingDirectory, options.repoRoot),
    Layer.succeed(HostProcess.HomeDirectory, options.homeDir),
    Layer.succeed(HostProcess.Environment, envMap),
  );

  const serverConfigLayer = ServerConfig.layerTest(options.dataRoot, { prefix: "zain-w19-" }).pipe(
    Layer.provide(basePlatformLayer),
  );
  const diskQuotaLayer = DiskSpaceProbe.layerFixedQuota({
    availableBytes: 50_000_000_000,
    totalBytes: 200_000_000_000,
  });

  const processRunnerLayer = ProcessRunner.layer.pipe(Layer.provide(basePlatformLayer));
  const processHostLayer = ProcessHost.layer.pipe(Layer.provideMerge(basePlatformLayer));
  const coreBridgeLayer = CoreBridgeService.layer.pipe(
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const vcsProcessLayer = VcsProcess.layer.pipe(
    Layer.provideMerge(processRunnerLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const gitVcsLayer = GitVcsDriverModule.layer.pipe(
    Layer.provideMerge(vcsProcessLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(diskQuotaLayer),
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

  const builderRoute: LocalOpenAiCompatibleRoute = {
    ...provisionalLocalOpenAiCompatibleRoute(),
    id: "local:swarm-builder",
    baseUrl: options.localBaseUrl,
    sessionToken: options.sessionToken,
    allowedProcessImageNames: ["node.exe", "node"],
    probe: {
      ...provisionalLocalOpenAiCompatibleRoute().probe,
      tool_calls: "pass",
      json_schema: "pass",
    },
  };
  const reviewerRoute: LocalOpenAiCompatibleRoute = {
    ...provisionalLocalOpenAiCompatibleRoute(),
    id: "local:swarm-reviewer",
    baseUrl: options.localBaseUrl,
    sessionToken: options.sessionToken,
    allowedProcessImageNames: ["node.exe", "node"],
  };
  const registry = new ModelRouteRegistry([builderRoute, reviewerRoute]);
  const routeGateLayer = layerFromRegistry(registry);

  const hostResourcesLayer = Layer.succeed(HostResources, {
    read: Effect.succeed({
      sampledAt: 1_700_000_000_000,
      cpuUtilization: 0.25,
      cpuCount: 8,
      availableMemoryBytes: 16 * 1024 * 1024 * 1024,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
    }),
  });

  return {
    registry,
    layer: Layer.mergeAll(
      basePlatformLayer,
      gitVcsLayer,
      runtimeManagerLayer,
      deskGateLiveLayer,
      coreBridgeLayer,
      routeGateLayer,
      hostResourcesLayer,
      FetchHttpClient.layer,
    ),
  };
}

describe("Wave 19A Multi-Agent Worktree Swarm Execution", () => {
  it("computes hardware-bounded concurrency and enforces worktree file-scope checks fail-closed", () => {
    const ample = computeSwarmConcurrencyLimit({
      sampledAt: 1,
      cpuCount: 8,
      cpuUtilization: 0.25,
      availableMemoryBytes: 16 * 1024 * 1024 * 1024,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
    });
    expect(ample.maxConcurrentWorkers).toBe(4);
    expect(ample.throttledBy).toBe("none");

    const lowMem = computeSwarmConcurrencyLimit({
      sampledAt: 2,
      cpuCount: 8,
      cpuUtilization: 0.2,
      availableMemoryBytes: 1_600 * 1024 * 1024,
      totalMemoryBytes: 8 * 1024 * 1024 * 1024,
    });
    expect(lowMem.maxConcurrentWorkers).toBe(1);
    expect(lowMem.throttledBy).toBe("memory_budget");

    const highCpu = computeSwarmConcurrencyLimit({
      sampledAt: 3,
      cpuCount: 8,
      cpuUtilization: 0.92,
      availableMemoryBytes: 16 * 1024 * 1024 * 1024,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
    });
    expect(highCpu.maxConcurrentWorkers).toBe(1);
    expect(highCpu.throttledBy).toBe("cpu_pressure");

    const fallback = computeSwarmConcurrencyLimit({
      sampledAt: 4,
      cpuCount: Number.NaN,
      cpuUtilization: null,
      availableMemoryBytes: 1024,
      totalMemoryBytes: 2048,
    });
    expect(fallback.maxConcurrentWorkers).toBe(1);
    expect(fallback.throttledBy).toBe("fallback");

    const zeroMem = computeSwarmConcurrencyLimit({
      sampledAt: 5,
      cpuCount: 8,
      cpuUtilization: 0.2,
      availableMemoryBytes: 0,
      totalMemoryBytes: 0,
    });
    expect(zeroMem.maxConcurrentWorkers).toBe(1);
    expect(zeroMem.throttledBy).toBe("fallback");

    // Porcelain -z parser including renames and symlink/gitlink index entry detector
    const parsed = parseGitStatusPorcelainZ(
      " M src/api/a.ts\0?? src/ui/b.ts\0R  src/new.ts\0src/old.ts\0",
    );
    expect(parsed).toEqual(["src/api/a.ts", "src/ui/b.ts", "src/new.ts", "src/old.ts"]);
    expect(
      findDisallowedGitIndexEntries(
        [
          "100644 deadbeef 0\tsrc/ok.ts",
          "120000 cafe1234 0\tsrc/api/evil-link",
          "160000 feed5678 0\tvendor/sub",
          "",
        ].join("\0"),
      ),
    ).toEqual(["src/api/evil-link (git mode 120000)", "vendor/sub (git mode 160000)"]);

    // Segment-aware glob & traversal scope enforcement (never degrades *.ts or ../ to '.')
    expect(normalizeScopePattern("src/api/../../")).toBeNull();
    expect(isPathWithinFileScope(".github/workflows/ci.yml", ["*.ts"])).toBe(false);
    expect(isPathWithinFileScope("src/index.ts", ["*.ts"])).toBe(false);
    expect(isPathWithinFileScope("index.ts", ["*.ts"])).toBe(true);
    expect(isPathWithinFileScope("src/api/users.ts", ["src/api/*.ts"])).toBe(true);
    expect(isPathWithinFileScope("src/api/sub/users.ts", ["src/api/*.ts"])).toBe(false);
    expect(isPathWithinFileScope("src/api/README.md", ["src/api/*.ts"])).toBe(false);
    expect(isPathWithinFileScope("src/api/sub/users.ts", ["src/**/*.ts"])).toBe(true);
    expect(isPathWithinFileScope("docs/guide.md", ["src/**/*.ts"])).toBe(false);
    expect(isPathWithinFileScope("package.json", ["src/api/../../"])).toBe(false);

    // Scope enforcement
    expect(
      verifyWorktreeChangedFilesScope(["src/api/users.ts"], ["src/api/*"], { readOnlyRole: false })
        .ok,
    ).toBe(true);
    const outOfScope = verifyWorktreeChangedFilesScope(
      ["src/api/users.ts", "../escape.ts"],
      ["src/api/*"],
      { readOnlyRole: false },
    );
    expect(outOfScope.ok).toBe(false);
    expect(outOfScope.outOfScopePaths).toEqual(["../escape.ts"]);

    const readOnlyViolation = verifyWorktreeChangedFilesScope(["src/api/users.ts"], ["src/api/*"], {
      readOnlyRole: true,
    });
    expect(readOnlyViolation.ok).toBe(false);
  });

  it.effect(
    "executes parallel worktree DAG across Architecture, Implementer, Tester, and Security roles with zero file collisions and clean teardown",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* withTempSwarmSandbox();
          const corePath = resolveReleaseCoreBinary();
          const enginePath = resolveReleaseEngineBinary();
          const sessionToken = "wave19-swarm-token";

          const actionsByTaskId: Record<string, SwarmLlmAction> = {
            "arch-spec": {
              finalText: "Architecture approved: split API, UI, routes, and tests cleanly.",
            },
            "impl-api": {
              filePath: "src/api/users.ts",
              content: "export const listUsers = (): string[] => ['alice', 'bob'];\n",
              finalText: "Implemented src/api/users.ts",
            },
            "impl-ui": {
              filePath: "src/ui/UserCard.ts",
              content: "export const renderUserCard = (name: string): string => `user:${name}`;\n",
              finalText: "Implemented src/ui/UserCard.ts",
            },
            "impl-api-routes": {
              filePath: "src/api/routes.ts",
              content: "export const USER_ROUTE = '/api/users';\n",
              finalText: "Implemented src/api/routes.ts",
            },
            "test-suite": {
              filePath: "tests/users.test.ts",
              content: "export const TEST_CASES = ['listUsers', 'renderUserCard', 'USER_ROUTE'];\n",
              finalText: "Added tests/users.test.ts",
            },
            "sec-review": {
              finalText: "Security review PASS: read-only audit clean across all integrated files.",
            },
          };

          const server = yield* startTaskRoutedSseServer(actionsByTaskId);
          const { registry, layer } = buildWave19Layer({
            repoRoot: sandbox.repoRoot,
            homeDir: sandbox.homeDir,
            dataRoot: sandbox.dataRoot,
            logsDir: sandbox.logsDir,
            corePath,
            enginePath,
            localBaseUrl: server.baseUrl,
            sessionToken,
          });

          yield* Effect.gen(function* () {
            const git = yield* GitVcsDriverModule.GitVcsDriver;
            for (const args of [
              ["init", "-b", "main"],
              ["config", "user.name", "Zain Test"],
              ["config", "user.email", "test@zain.local"],
              ["config", "commit.gpgsign", "false"],
            ]) {
              yield* git.execute({ operation: "test.init", cwd: sandbox.repoRoot, args });
            }
            NodeFS.writeFileSync(
              NodePath.join(sandbox.repoRoot, "README.md"),
              "# Wave 19 Test Repo\n",
              "utf8",
            );
            yield* git.execute({
              operation: "test.add",
              cwd: sandbox.repoRoot,
              args: ["add", "-A"],
            });
            yield* git.execute({
              operation: "test.commit",
              cwd: sandbox.repoRoot,
              args: ["commit", "-m", "initial commit"],
            });

            const manager = yield* NativeEngineRuntimeManager;
            const started = yield* manager.syncEnabled(true);
            expect(started.running).toBe(true);
            const engine = Option.getOrThrow(yield* manager.getActiveService);

            const coordinator = yield* engine.createSession({ workingDir: sandbox.repoRoot });
            const caller: DeskGateCaller = {
              clientKind: "agent-thread",
              principalId: "wave19-coordinator",
              missionId: "mission-wave19",
              projectId: "proj-wave19",
              workspaceRoot: sandbox.repoRoot,
              runtimeMode: "auto-accept-edits",
            };

            const builderRouteAuth = {
              driverKind: "opencode",
              providerInstanceId: "local:swarm-builder",
              callerDataClass: "private-code",
              providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
              localSessionToken: sessionToken,
              routeIdOverride: "local:swarm-builder",
            };
            const reviewerRouteAuth = {
              driverKind: "opencode",
              providerInstanceId: "local:swarm-reviewer",
              callerDataClass: "private-code",
              providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
              localSessionToken: sessionToken,
              routeIdOverride: "local:swarm-reviewer",
            };
            const builderCandidate = {
              routeId: "local:swarm-builder",
              providerFamily: "opencode",
              modelId: "qwen2.5-coder:7b",
              endpointUrl: server.baseUrl,
            };

            const swarmResult = yield* runMultiAgentSwarm({
              coordinatorSessionId: coordinator.session_id,
              repoRoot: sandbox.repoRoot,
              baseBranch: "main",
              worktreesRoot: sandbox.worktreesRoot,
              caller,
              registry,
              tasks: [
                {
                  id: "arch-spec",
                  role: "architecture",
                  content: "Produce implementation architecture plan",
                  prompt: "Review layout and emit architecture summary without editing files.",
                  priority: "high",
                  fileScope: [],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: builderRouteAuth,
                  requiredCapabilities: ["tool_calls"],
                },
                {
                  id: "impl-api",
                  role: "implementer",
                  content: "Implement users API module",
                  prompt: "Write src/api/users.ts using fs_write.",
                  priority: "high",
                  fileScope: ["src/api/*"],
                  blockedBy: ["arch-spec"],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: builderRouteAuth,
                  requiredCapabilities: ["tool_calls"],
                },
                {
                  id: "impl-ui",
                  role: "implementer",
                  content: "Implement UserCard UI module",
                  prompt: "Write src/ui/UserCard.ts using fs_write.",
                  priority: "normal",
                  fileScope: ["src/ui/*"],
                  blockedBy: ["arch-spec"],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: builderRouteAuth,
                  requiredCapabilities: ["tool_calls"],
                },
                {
                  // Overlaps src/api/* -> deferred to next wave until impl-api completes!
                  id: "impl-api-routes",
                  role: "implementer",
                  content: "Add API route constants",
                  prompt: "Write src/api/routes.ts using fs_write.",
                  priority: "normal",
                  fileScope: ["src/api/routes.ts"],
                  blockedBy: ["arch-spec"],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: builderRouteAuth,
                  requiredCapabilities: ["tool_calls"],
                },
                {
                  id: "test-suite",
                  role: "tester",
                  content: "Write integration tests",
                  prompt: "Write tests/users.test.ts using fs_write.",
                  priority: "normal",
                  fileScope: ["tests/*"],
                  blockedBy: ["impl-api", "impl-ui", "impl-api-routes"],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: builderRouteAuth,
                  requiredCapabilities: ["tool_calls"],
                },
                {
                  id: "sec-review",
                  role: "security",
                  content: "Audit integrated swarm changes",
                  prompt: "Perform read-only security review.",
                  priority: "high",
                  fileScope: [],
                  blockedBy: ["test-suite"],
                  driverKind: "opencode",
                  model: "deepseek-r1:14b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: reviewerRouteAuth,
                  routeIdOverride: "local:swarm-reviewer",
                  builderCandidate,
                },
              ],
            }).pipe(Effect.provideService(NativeEngineService, engine));

            expect(swarmResult.fileCollisions).toBe(0);
            expect(swarmResult.blockedByFailureTaskIds).toHaveLength(0);
            expect(swarmResult.peakParallelWorkers).toBeGreaterThanOrEqual(2);
            // 5 waves expected: [arch-spec] -> [impl-api, impl-ui] (impl-api-routes deferred!) -> [impl-api-routes] -> [test-suite] -> [sec-review]
            expect(swarmResult.wavesExecuted).toBe(5);
            expect(swarmResult.taskOutcomes).toHaveLength(6);
            for (const outcome of swarmResult.taskOutcomes) {
              expect(outcome.status).toBe("completed");
            }
            expect(swarmResult.integratedFiles.sort()).toEqual([
              "src/api/routes.ts",
              "src/api/users.ts",
              "src/ui/UserCard.ts",
              "tests/users.test.ts",
            ]);

            expect(
              NodeFS.readFileSync(NodePath.join(sandbox.repoRoot, "src/api/users.ts"), "utf8"),
            ).toContain("listUsers");
            expect(
              NodeFS.readFileSync(NodePath.join(sandbox.repoRoot, "src/ui/UserCard.ts"), "utf8"),
            ).toContain("renderUserCard");
            expect(
              NodeFS.readFileSync(NodePath.join(sandbox.repoRoot, "src/api/routes.ts"), "utf8"),
            ).toContain("USER_ROUTE");
            expect(
              NodeFS.readFileSync(NodePath.join(sandbox.repoRoot, "tests/users.test.ts"), "utf8"),
            ).toContain("TEST_CASES");

            // Confirm all temporary worker worktrees were removed cleanly.
            const worktreesOut = yield* git.execute({
              operation: "test.worktree-list",
              cwd: sandbox.repoRoot,
              args: ["worktree", "list", "--porcelain"],
            });
            const remainingWorktrees = worktreesOut.stdout
              .split(/\r?\n/u)
              .filter((line) => line.startsWith("worktree "));
            expect(remainingWorktrees).toHaveLength(1);

            const inspector = getNativeEngineStatusSnapshot();
            expect(inspector.swarmNodes).toHaveLength(6);
            expect(inspector.swarmNodes.every((n) => n.status === "completed")).toBe(true);

            const mb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 10) / 10;
            process.stdout.write(
              `WAVE19_SWARM_BENCHMARK ${encodeJsonUnknown({
                wavesExecuted: swarmResult.wavesExecuted,
                tasksCompleted: swarmResult.taskOutcomes.filter((o) => o.status === "completed")
                  .length,
                peakParallelWorkers: swarmResult.peakParallelWorkers,
                maxAllowedConcurrency: swarmResult.concurrencyDecision.maxConcurrentWorkers,
                fileCollisions: swarmResult.fileCollisions,
                integratedFilesCount: swarmResult.integratedFiles.length,
                beforeRssMb: mb(swarmResult.resources.before.processRssBytes),
                peakRssMb: mb(swarmResult.resources.peak.processRssBytes),
                afterRssMb: mb(swarmResult.resources.after.processRssBytes),
              })}\n`,
            );
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "rejects out-of-scope worker mutations and blocks POL-03 self-review without leaking changes",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* withTempSwarmSandbox();
          const corePath = resolveReleaseCoreBinary();
          const enginePath = resolveReleaseEngineBinary();
          const sessionToken = "wave19-neg-token";

          const server = yield* startTaskRoutedSseServer({
            "rogue-impl": {
              filePath: "src/forbidden/leak.ts",
              content: "export const LEAK = true;\n",
              finalText: "Attempted out-of-scope write",
            },
            "downstream-task": {
              finalText: "Should never execute",
            },
            "bad-reviewer": {
              finalText: "Should be blocked by POL-03 before LLM call",
            },
          });

          const { registry, layer } = buildWave19Layer({
            repoRoot: sandbox.repoRoot,
            homeDir: sandbox.homeDir,
            dataRoot: sandbox.dataRoot,
            logsDir: sandbox.logsDir,
            corePath,
            enginePath,
            localBaseUrl: server.baseUrl,
            sessionToken,
          });

          yield* Effect.gen(function* () {
            const git = yield* GitVcsDriverModule.GitVcsDriver;
            for (const args of [
              ["init", "-b", "main"],
              ["config", "user.name", "Zain Test"],
              ["config", "user.email", "test@zain.local"],
              ["config", "commit.gpgsign", "false"],
            ]) {
              yield* git.execute({ operation: "test.init", cwd: sandbox.repoRoot, args });
            }
            NodeFS.writeFileSync(
              NodePath.join(sandbox.repoRoot, "README.md"),
              "# Neg Test\n",
              "utf8",
            );
            yield* git.execute({
              operation: "test.add",
              cwd: sandbox.repoRoot,
              args: ["add", "-A"],
            });
            yield* git.execute({
              operation: "test.commit",
              cwd: sandbox.repoRoot,
              args: ["commit", "-m", "initial commit"],
            });

            const manager = yield* NativeEngineRuntimeManager;
            expect((yield* manager.syncEnabled(true)).running).toBe(true);
            const engine = Option.getOrThrow(yield* manager.getActiveService);

            const coordinator = yield* engine.createSession({ workingDir: sandbox.repoRoot });
            const caller: DeskGateCaller = {
              clientKind: "agent-thread",
              principalId: "wave19-neg-coordinator",
              missionId: "mission-wave19-neg",
              projectId: "proj-wave19-neg",
              workspaceRoot: sandbox.repoRoot,
              runtimeMode: "auto-accept-edits",
            };
            const sharedRouteAuth = {
              driverKind: "opencode",
              providerInstanceId: "local:swarm-builder",
              callerDataClass: "private-code",
              providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
              localSessionToken: sessionToken,
              routeIdOverride: "local:swarm-builder",
            };

            const negResult = yield* runMultiAgentSwarm({
              coordinatorSessionId: coordinator.session_id,
              repoRoot: sandbox.repoRoot,
              baseBranch: "main",
              worktreesRoot: sandbox.worktreesRoot,
              caller,
              registry,
              tasks: [
                {
                  id: "rogue-impl",
                  role: "implementer",
                  content: "Attempt write outside src/allowed/*",
                  prompt: "Write outside scope.",
                  fileScope: ["src/allowed/*"],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: sharedRouteAuth,
                },
                {
                  id: "downstream-task",
                  role: "tester",
                  content: "Blocked by rogue-impl failure",
                  prompt: "Run tests.",
                  fileScope: ["tests/*"],
                  blockedBy: ["rogue-impl"],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: sharedRouteAuth,
                },
                {
                  id: "bad-reviewer",
                  role: "reviewer",
                  content: "Illegal self-review reusing builder route & model",
                  prompt: "Review self.",
                  fileScope: [],
                  driverKind: "opencode",
                  model: "qwen2.5-coder:7b",
                  endpointUrl: server.completionsUrl,
                  routeAuth: sharedRouteAuth,
                  routeIdOverride: "local:swarm-builder",
                  builderCandidate: {
                    routeId: "local:swarm-builder",
                    providerFamily: "opencode",
                    modelId: "qwen2.5-coder:7b",
                    endpointUrl: server.baseUrl,
                  },
                },
              ],
            }).pipe(Effect.provideService(NativeEngineService, engine));

            expect(negResult.integratedFiles).toHaveLength(0);
            expect(
              NodeFS.existsSync(NodePath.join(sandbox.repoRoot, "src/forbidden/leak.ts")),
            ).toBe(false);

            const byId = new Map(negResult.taskOutcomes.map((o) => [o.taskId, o]));
            const rogue = byId.get("rogue-impl");
            expect(rogue?.status).toBe("failed");
            expect(rogue?.integrated).toBe(false);
            expect(rogue?.outOfScopePaths).toContain("src/forbidden/leak.ts");

            const badReviewer = byId.get("bad-reviewer");
            expect(badReviewer?.status).toBe("failed");
            expect(badReviewer?.error).toContain("POL03");
            expect(server.requestCountsByTask.get("bad-reviewer")).toBeUndefined();

            expect(negResult.blockedByFailureTaskIds).toContain("downstream-task");
            expect(server.requestCountsByTask.get("downstream-task")).toBeUndefined();
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "aborts git cherry-pick conflicts cleanly, blocks downstream DAG tasks, blocks workspace escape, restricts read-only tools, and enforces failover locality",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* withTempSwarmSandbox();
          const corePath = resolveReleaseCoreBinary();
          const enginePath = resolveReleaseEngineBinary();
          const sessionToken = "wave19-conflict-token";

          let onConflictToolArrived: (() => Promise<void>) | null = null;
          const actionsByTaskId: Record<string, SwarmLlmAction> = {
            "conflict-writer": {
              filePath: "src/shared.txt",
              content: "worker-line-version\n",
              finalText: "Wrote src/shared.txt",
              onAfterToolOutput: async () => {
                if (onConflictToolArrived) {
                  await onConflictToolArrived();
                }
              },
            },
            "after-conflict": {
              filePath: "tests/after.test.ts",
              content: "export const ok = true;\n",
              finalText: "Should remain blocked",
            },
            "escape-impl": {
              filePath: "../outside.txt",
              content: "escaped\n",
              finalText: "Escape attempt finished",
            },
            "mutating-reviewer": {
              finalText: "Review finished read-only",
            },
          };

          const server = yield* startTaskRoutedSseServer(actionsByTaskId);
          const { layer, registry } = buildWave19Layer({
            repoRoot: sandbox.repoRoot,
            homeDir: sandbox.homeDir,
            dataRoot: sandbox.dataRoot,
            logsDir: sandbox.logsDir,
            corePath,
            enginePath,
            localBaseUrl: server.baseUrl,
            sessionToken,
          });

          yield* Effect.gen(function* () {
            const git = yield* GitVcsDriverModule.GitVcsDriver;
            for (const args of [
              ["init", "-b", "main"],
              ["config", "user.name", "Zain Test"],
              ["config", "user.email", "test@zain.local"],
              ["config", "commit.gpgsign", "false"],
            ]) {
              yield* git.execute({ operation: "test.init", cwd: sandbox.repoRoot, args });
            }

            NodeFS.mkdirSync(NodePath.join(sandbox.repoRoot, "src"), { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(sandbox.repoRoot, "src/shared.txt"),
              "initial-shared-line\n",
              "utf8",
            );
            yield* git.execute({
              operation: "seed-add",
              cwd: sandbox.repoRoot,
              args: ["add", "-A"],
            });
            yield* git.execute({
              operation: "seed-commit",
              cwd: sandbox.repoRoot,
              args: ["commit", "-m", "seed shared.txt"],
            });

            const manager = yield* NativeEngineRuntimeManager;
            expect((yield* manager.syncEnabled(true)).running).toBe(true);
            const engine = Option.getOrThrow(yield* manager.getActiveService);

            let resolveToolArrived: (() => void) | null = null;
            let resolveConflictDone: (() => void) | null = null;
            const toolArrived = new Promise<void>((resolve) => {
              resolveToolArrived = resolve;
            });
            const conflictDone = new Promise<void>((resolve) => {
              resolveConflictDone = resolve;
            });
            onConflictToolArrived = async () => {
              resolveToolArrived?.();
              await conflictDone;
            };

            const caller: DeskGateCaller = {
              clientKind: "agent-thread",
              principalId: "founder-conflict",
              missionId: "wave19-conflict-mission",
              projectId: "proj-wave19-conflict",
              workspaceRoot: sandbox.repoRoot,
              runtimeMode: "auto-accept-edits",
            };
            const builderAuth = {
              driverKind: "opencode",
              providerInstanceId: "local:swarm-builder",
              callerDataClass: "private-code",
              providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
              localSessionToken: sessionToken,
              routeIdOverride: "local:swarm-builder",
            };
            const reviewerAuth = {
              driverKind: "opencode",
              providerInstanceId: "local:swarm-reviewer",
              callerDataClass: "private-code",
              providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
              localSessionToken: sessionToken,
              routeIdOverride: "local:swarm-reviewer",
            };

            const coordinator = yield* engine.createSession({
              title: "wave19-conflict-coord",
              workingDir: sandbox.repoRoot,
            });

            const emptyRegistryUnknownRoute = yield* Effect.result(
              spawnSwarmWorker({
                coordinatorSessionId: coordinator.session_id,
                label: "unknown-route",
                role: "builder",
                driverKind: "opencode",
                routeIdOverride: "custom:unknown-rogue",
                registry: new ModelRouteRegistry([]),
              }).pipe(Effect.provideService(NativeEngineService, engine)),
            );
            expect(emptyRegistryUnknownRoute._tag).toBe("Failure");

            // Registered local route restrictions (data_classes_allowed + unprobed capability) must be enforced over provisionalHostedRoute defaults.
            const publicOnlyLocalRoute: LocalOpenAiCompatibleRoute = {
              ...provisionalLocalOpenAiCompatibleRoute(),
              id: "local:public-only",
              baseUrl: server.baseUrl,
              sessionToken,
              allowedProcessImageNames: ["node.exe", "node"],
              data_classes_allowed: ["public"],
            };
            const restrictedRegistry = new ModelRouteRegistry([publicOnlyLocalRoute]);
            const publicOnlyDenied = yield* Effect.result(
              authorizeBeforeNetworkWithRegistry(restrictedRegistry, {
                driverKind: "opencode",
                providerInstanceId: "local:public-only",
                callerDataClass: "private-code",
                providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
                localSessionToken: sessionToken,
                routeIdOverride: "local:public-only",
              }),
            );
            expect(publicOnlyDenied._tag).toBe("Failure");
            if (publicOnlyDenied._tag === "Failure") {
              expect(publicOnlyDenied.failure.reason).toContain("private-code");
            }

            const unprobedFimDenied = yield* Effect.result(
              authorizeBeforeNetworkWithRegistry(registry, {
                driverKind: "opencode",
                providerInstanceId: "local:swarm-builder",
                callerDataClass: "private-code",
                requiredCapabilities: ["fim"],
                providerConfig: { providerId: "ollama", openaiCompatibleBaseUrl: server.baseUrl },
                localSessionToken: sessionToken,
                routeIdOverride: "local:swarm-builder",
              }),
            );
            expect(unprobedFimDenied._tag).toBe("Failure");
            if (unprobedFimDenied._tag === "Failure") {
              expect(unprobedFimDenied.failure.reason).toContain("fim");
            }

            const blockedRemoteFailover = yield* Effect.result(
              selectAuthorizedFailoverRoute({
                sessionId: coordinator.session_id,
                errorMessage: "HTTP 429 rate limited",
                currentModel: "qwen2.5-coder:7b",
                currentProvider: "ollama",
                currentApiMethod: "openai",
                currentLocality: "local",
                currentEndpointUrl: server.baseUrl,
                allowRemoteFallback: false,
                candidates: [
                  {
                    routeId: "hosted:openai-oauth",
                    driverKind: "openai-oauth",
                    model: "openai/gpt-5.4",
                    provider: "openai",
                    apiMethod: "responses",
                    available: true,
                    locality: "remote",
                  },
                ],
                registry,
              }).pipe(Effect.provideService(NativeEngineService, engine)),
            );
            expect(blockedRemoteFailover._tag).toBe("Failure");
            if (blockedRemoteFailover._tag === "Failure") {
              expect(blockedRemoteFailover.failure.reason).toContain(
                "LOCAL_FIRST_NO_REMOTE_FALLBACK",
              );
            }

            const wrongBranchExit = yield* Effect.result(
              runMultiAgentSwarm({
                coordinatorSessionId: coordinator.session_id,
                repoRoot: sandbox.repoRoot,
                baseBranch: "nonexistent-branch",
                worktreesRoot: sandbox.worktreesRoot,
                caller,
                registry,
                tasks: [
                  {
                    id: "noop-check",
                    role: "architecture",
                    content: "Noop",
                    prompt: "Inspect.",
                    fileScope: [],
                    driverKind: "opencode",
                    model: "qwen2.5-coder:7b",
                    endpointUrl: server.completionsUrl,
                    routeAuth: builderAuth,
                  },
                ],
              }).pipe(Effect.provideService(NativeEngineService, engine)),
            );
            expect(wrongBranchExit._tag).toBe("Failure");

            const swarmFiber = yield* Effect.forkChild(
              runMultiAgentSwarm({
                coordinatorSessionId: coordinator.session_id,
                repoRoot: sandbox.repoRoot,
                baseBranch: "main",
                worktreesRoot: sandbox.worktreesRoot,
                caller,
                registry,
                tasks: [
                  {
                    id: "conflict-writer",
                    role: "implementer",
                    content: "Edit src/shared.txt triggering cherry-pick conflict",
                    prompt: "Update src/shared.txt",
                    fileScope: ["src/shared.txt"],
                    driverKind: "opencode",
                    model: "qwen2.5-coder:7b",
                    endpointUrl: server.completionsUrl,
                    routeAuth: builderAuth,
                  },
                  {
                    id: "after-conflict",
                    role: "tester",
                    content: "Should remain blocked when conflict-writer fails integration",
                    prompt: "Write after test",
                    fileScope: ["tests/*"],
                    blockedBy: ["conflict-writer"],
                    driverKind: "opencode",
                    model: "qwen2.5-coder:7b",
                    endpointUrl: server.completionsUrl,
                    routeAuth: builderAuth,
                  },
                  {
                    id: "escape-impl",
                    role: "implementer",
                    content: "Attempt fs_write outside worktree root",
                    prompt: "Attempt write outside worktree",
                    fileScope: ["src/ok/*"],
                    driverKind: "opencode",
                    model: "qwen2.5-coder:7b",
                    endpointUrl: server.completionsUrl,
                    routeAuth: builderAuth,
                  },
                  {
                    id: "mutating-reviewer",
                    role: "reviewer",
                    content: "Reviewer must not receive fs_write or exec tools",
                    prompt: "Review workspace read-only",
                    fileScope: [],
                    driverKind: "opencode",
                    model: "deepseek-r1:14b",
                    endpointUrl: server.completionsUrl,
                    routeAuth: reviewerAuth,
                    routeIdOverride: "local:swarm-reviewer",
                    builderCandidate: {
                      routeId: "local:swarm-builder",
                      providerFamily: "opencode",
                      modelId: "qwen2.5-coder:7b",
                      endpointUrl: server.baseUrl,
                    },
                  },
                ],
              }).pipe(Effect.provideService(NativeEngineService, engine)),
            );

            yield* Effect.promise(() => toolArrived);
            NodeFS.writeFileSync(
              NodePath.join(sandbox.repoRoot, "src/shared.txt"),
              "concurrent-main-line-conflict\n",
              "utf8",
            );
            yield* git.execute({
              operation: "conflict-add",
              cwd: sandbox.repoRoot,
              args: ["add", "src/shared.txt"],
            });
            yield* git.execute({
              operation: "conflict-commit",
              cwd: sandbox.repoRoot,
              args: [
                "-c",
                "user.name=MainDev",
                "-c",
                "user.email=main@zain.local",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "concurrent main edit to shared.txt",
              ],
            });
            resolveConflictDone?.();

            const res = yield* Fiber.join(swarmFiber);

            const byId = new Map(res.taskOutcomes.map((o) => [o.taskId, o]));

            const conflictOutcome = byId.get("conflict-writer");
            expect(conflictOutcome?.status).toBe("failed");
            expect(conflictOutcome?.integrated).toBe(false);
            expect(conflictOutcome?.error).toContain("cherry_pick_conflict");
            expect(res.fileCollisions).toBeGreaterThanOrEqual(1);
            expect(res.blockedByFailureTaskIds).toContain("after-conflict");
            expect(server.requestCountsByTask.get("after-conflict")).toBeUndefined();

            const cherryPickHeadCheck = yield* git.execute({
              operation: "check-no-cherry-pick-head",
              cwd: sandbox.repoRoot,
              args: ["rev-parse", "--verify", "-q", "CHERRY_PICK_HEAD"],
              allowNonZeroExit: true,
            });
            expect(cherryPickHeadCheck.exitCode).not.toBe(0);
            expect(
              NodeFS.readFileSync(NodePath.join(sandbox.repoRoot, "src/shared.txt"), "utf8"),
            ).toBe("concurrent-main-line-conflict\n");

            expect(NodeFS.existsSync(NodePath.join(sandbox.tmpRoot, "outside.txt"))).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(sandbox.repoRoot, "outside.txt"))).toBe(false);
            const escapeOutcome = byId.get("escape-impl");
            expect(escapeOutcome?.agentResult?.toolExecutions[0]?.error).toBeDefined();

            const reviewerTools = server.toolNamesByTask.get("mutating-reviewer") ?? [];
            expect(reviewerTools).not.toContain("fs_write");
            expect(reviewerTools).not.toContain("exec");
            expect(reviewerTools).toContain("fs_read");
            const reviewerOutcome = byId.get("mutating-reviewer");
            expect(reviewerOutcome?.status).toBe("completed");
            expect(reviewerOutcome?.changedFiles).toHaveLength(0);

            expect(NodeFS.readdirSync(sandbox.worktreesRoot)).toHaveLength(0);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
