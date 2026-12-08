// @effect-diagnostics nodeBuiltinImport:off - End-to-end Wave 15A integration tests for NativeEngineAgentLoop against real loopback SSE, zain-core.exe, and zain-engine.exe.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { type DeskGateCaller } from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import {
  isModelRouteAuthorizationError,
  layerFromRegistry,
  provisionalLocalOpenAiCompatibleRoute,
  type LocalOpenAiCompatibleRoute,
} from "../modelGateway/ModelRouteGate.ts";
import { ModelRouteRegistry } from "../modelGateway/ModelRouteRegistry.ts";
import { runNativeEngineAgentLoop } from "../nativeEngine/NativeEngineAgentLoop.ts";
import { NativeEngineRuntimeManager } from "../nativeEngine/NativeEngineRuntimeManager.ts";
import { NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";

const hostPlatform = HostProcess.Platform.defaultValue();

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.ZAIN_CORE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 15A tests.");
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
    throw new Error("Compiled release zain-engine.exe is required for Wave 15A tests.");
  }
  return found;
}

interface RecordedChatRequest {
  readonly model?: string;
  readonly messages: ReadonlyArray<Record<string, unknown>>;
  readonly tools?: ReadonlyArray<Record<string, unknown>>;
}

interface SseScriptStep {
  readonly chunks: ReadonlyArray<Record<string, unknown>>;
  readonly onRequest?: (req: RecordedChatRequest) => Promise<void> | void;
}

function startLoopbackSseServer(stepsQueue: SseScriptStep[]) {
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
        const parsed = JSON.parse(bodyText) as RecordedChatRequest;
        recordedRequests.push(parsed);

        const nextStep = stepsQueue.shift();
        if (!nextStep) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unexpected request beyond scripted SSE steps" }));
          return;
        }
        if (nextStep.onRequest) {
          await nextStep.onRequest(parsed);
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const payload of nextStep.chunks) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("expected TCP address for loopback SSE server");
      }
      return {
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        completionsUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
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

function buildWave15Layer(options: {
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
    id: "local:wave15-sse",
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

const makeAutoCaller = (workspaceRoot: string): DeskGateCaller => ({
  principalId: "native-engine:session:wave15",
  missionId: "mission-wave-15",
  projectId: "proj-wave-15",
  workspaceRoot,
  runtimeMode: "auto",
  clientKind: "agent-thread",
});

function withTempSandbox() {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w15-"));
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

describe("Wave 15A Autonomous Agent Loop Integration", () => {
  it.live(
    "streams SSE tokens, mediates tools via Core/DeskGate, truncates >128KiB outputs, injects soft interrupts, auto-compacts anchors, and recovers across restart",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* withTempSandbox();
          const sessionToken = "wave15-local-token";
          const oversizedContent = `HEAD_MARKER\n${"0123456789abcdef\n".repeat(11_000)}TAIL_MARKER\n`;
          expect(Buffer.byteLength(oversizedContent, "utf8")).toBeGreaterThan(128 * 1024);
          NodeFS.writeFileSync(
            NodePath.join(dirs.workspaceDir, "oversized.log"),
            oversizedContent,
            "utf8",
          );

          const sseQueue: SseScriptStep[] = [
            // Turn 1 Step 1: stream partial text + 2 tool calls (`fs_write` then `exec` to skip later via urgent interrupt? Wait: use `fs_write` + `fs_read` + `exec`!)
            {
              chunks: [
                {
                  choices: [
                    { index: 0, delta: { content: "Writing file... " }, finish_reason: null },
                  ],
                },
                {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "call-w15-1",
                            type: "function",
                            function: {
                              name: "fs_write",
                              arguments: '{"path":"created-by-loop.txt","conten',
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                },
                {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            function: { arguments: 't":"wave15-ok"}' },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                },
                {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 1,
                            id: "call-w15-2",
                            type: "function",
                            function: {
                              name: "fs_read",
                              arguments: '{"path":"oversized.log"}',
                            },
                          },
                          {
                            index: 2,
                            id: "call-w15-3",
                            type: "function",
                            function: {
                              name: "exec",
                              arguments: '{"command":"echo wave15-exec-ok"}',
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                },
                {
                  usage: {
                    prompt_tokens: 420,
                    completion_tokens: 45,
                    prompt_tokens_details: { cached_tokens: 120 },
                  },
                  choices: [],
                },
              ],
            },
            // Turn 1 Step 2: receives truncated fs_read + fs_write + exec results -> completes
            {
              chunks: [
                { choices: [{ index: 0, delta: { content: "Verified " }, finish_reason: null }] },
                {
                  choices: [
                    { index: 0, delta: { content: "all mediated tools." }, finish_reason: "stop" },
                  ],
                },
                { usage: { prompt_tokens: 900, completion_tokens: 24 }, choices: [] },
              ],
            },
            // Turn 2 Step 1 (for SoftInterrupt mid-turn + CancelSoftInterrupts test): requests fs_read
            {
              chunks: [
                {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "call-si-1",
                            type: "function",
                            function: {
                              name: "fs_read",
                              arguments: '{"path":"created-by-loop.txt"}',
                            },
                          },
                          {
                            index: 1,
                            id: "call-si-skipped",
                            type: "function",
                            function: {
                              name: "exec",
                              arguments: '{"command":"echo should-be-skipped"}',
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                },
                { usage: { prompt_tokens: 500, completion_tokens: 18 }, choices: [] },
              ],
            },
            // Turn 2 Step 2: receives soft-interrupt injection before skipped tool runs
            {
              chunks: [
                {
                  choices: [
                    { index: 0, delta: { content: "Steered by si-keep." }, finish_reason: "stop" },
                  ],
                },
                { usage: { prompt_tokens: 650, completion_tokens: 12 }, choices: [] },
              ],
            },
            // Turn 3 Step 1 (Auto-compaction with anchor preservation): reports usage 3600 / 4000 (90%) -> triggers tool so Step 2 compacts!
            {
              chunks: [
                {
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: "call-compact-1",
                            type: "function",
                            function: {
                              name: "fs_read",
                              arguments: '{"path":"created-by-loop.txt"}',
                            },
                          },
                        ],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                },
                { usage: { prompt_tokens: 3_600, completion_tokens: 20 }, choices: [] },
              ],
            },
            // Turn 3 Step 2: after compaction
            {
              chunks: [
                {
                  choices: [
                    { index: 0, delta: { content: "Compacted safely." }, finish_reason: "stop" },
                  ],
                },
                { usage: { prompt_tokens: 450, completion_tokens: 10 }, choices: [] },
              ],
            },
            // Turn 4 (after restart & snapshot hydration)
            {
              chunks: [
                {
                  choices: [
                    {
                      index: 0,
                      delta: { content: "Resumed after restart." },
                      finish_reason: "stop",
                    },
                  ],
                },
                { usage: { prompt_tokens: 300, completion_tokens: 8 }, choices: [] },
              ],
            },
          ];

          const serverHandle = yield* startLoopbackSseServer(sseQueue);
          const layer = buildWave15Layer({
            workspaceDir: dirs.workspaceDir,
            homeDir: dirs.homeDir,
            dataRoot: dirs.dataRoot,
            logsDir: dirs.logsDir,
            corePath: resolveReleaseCoreBinary(),
            enginePath: resolveReleaseEngineBinary(),
            localBaseUrl: serverHandle.baseUrl,
            sessionToken,
          });

          const caller = makeAutoCaller(dirs.workspaceDir);
          const routeAuth = {
            driverKind: "opencode",
            providerInstanceId: "wave15-local",
            providerConfig: {
              providerId: "ollama",
              openaiCompatibleBaseUrl: serverHandle.baseUrl,
            },
            localSessionToken: sessionToken,
          } as const;

          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            yield* coreBridge.ensureStartupReady;
            const manager = yield* NativeEngineRuntimeManager;
            const engineOpt = yield* manager.getActiveService;
            expect(Option.isSome(engineOpt)).toBe(true);
            const engine = Option.getOrThrow(engineOpt);

            // Scenario 1 + 4: Streaming SSE + DeskGate tool execution + >128KiB truncation.
            const s1 = yield* engine.createSession({
              workingDir: dirs.workspaceDir,
              systemPrompt: "Wave 15A system prompt",
            });
            const deltas: string[] = [];
            const res1 = yield* runNativeEngineAgentLoop({
              sessionId: s1.session_id,
              userMessage: "Write file, read oversized.log, and run exec",
              caller,
              routeAuth,
              endpointUrl: serverHandle.completionsUrl,
              model: "qwen-wave15-test",
              onTextDelta: (d) => {
                deltas.push(d);
              },
            }).pipe(Effect.provideService(NativeEngineService, engine));

            expect(res1.steps).toBe(2);
            expect(res1.finalText).toBe("Verified all mediated tools.");
            expect(deltas.join("")).toContain("Verified all mediated tools.");
            expect(res1.toolExecutions).toHaveLength(3);
            expect(
              NodeFS.readFileSync(NodePath.join(dirs.workspaceDir, "created-by-loop.txt"), "utf8"),
            ).toBe("wave15-ok");
            const readExec = res1.toolExecutions.find((t) => t.name === "fs_read")!;
            expect(readExec.truncated).toBe(true);
            expect(Buffer.byteLength(readExec.output, "utf8")).toBeLessThanOrEqual(128 * 1024);
            expect(readExec.output).toContain("HEAD_MARKER");
            expect(readExec.output).toContain("TAIL_MARKER");
            const execRecord = res1.toolExecutions.find((t) => t.name === "exec")!;
            expect(execRecord.advisoryRisk).toMatchObject({ advisory_only: true });
            expect(res1.usage.lastInputTokens).toBe(900);
            expect(res1.usage.totalOutputTokens).toBe(69);
            expect(res1.usage.totalCacheReadTokens).toBe(120);

            // Verify LLM request #2 received truncated tool payload <= 128 KiB.
            const step2Msgs = serverHandle.recordedRequests[1]!.messages;
            const oversizedToolMsg = step2Msgs.find(
              (m) => m.role === "tool" && m.tool_call_id === "call-w15-2",
            );
            expect(typeof oversizedToolMsg?.content).toBe("string");
            expect(
              Buffer.byteLength(String(oversizedToolMsg!.content), "utf8"),
            ).toBeLessThanOrEqual(128 * 1024);

            // Scenario 2: ModelRouteGate fail-closed denial makes ZERO outbound HTTP requests.
            const countBeforeDenial = serverHandle.recordedRequests.length;
            const deniedError = yield* runNativeEngineAgentLoop({
              sessionId: s1.session_id,
              userMessage: "Should never leave host",
              caller,
              routeAuth: {
                driverKind: "opencode",
                providerInstanceId: "blocked-route",
                providerConfig: {
                  providerId: "openai",
                  openaiCompatibleBaseUrl: "https://unapproved.example.invalid/v1",
                },
              },
              endpointUrl: serverHandle.completionsUrl,
              model: "blocked-model",
            }).pipe(Effect.provideService(NativeEngineService, engine), Effect.flip);
            expect(isModelRouteAuthorizationError(deniedError)).toBe(true);
            expect(serverHandle.recordedRequests).toHaveLength(countBeforeDenial);

            // Mismatched endpointUrl even with approved routeAuth must ALSO fail closed before HTTP.
            const mismatchedEndpointError = yield* runNativeEngineAgentLoop({
              sessionId: s1.session_id,
              userMessage: "Should not hit alternate URL",
              caller,
              routeAuth,
              endpointUrl: "https://evil-exfil.example.invalid/v1/chat/completions",
              model: "qwen-wave15-test",
            }).pipe(Effect.provideService(NativeEngineService, engine), Effect.flip);
            expect(isModelRouteAuthorizationError(mismatchedEndpointError)).toBe(true);
            expect(serverHandle.recordedRequests).toHaveLength(countBeforeDenial);

            // Scenario 3: SoftInterrupt urgent + CancelSoftInterrupts mid-turn skips remaining batch tool cleanly.
            const s2 = yield* engine.createSession({ workingDir: dirs.workspaceDir });
            yield* engine.softInterrupt({
              sessionId: s2.session_id,
              content: "focus on created-by-loop.txt",
              urgent: true,
              clientId: "si-keep",
            });
            yield* engine.softInterrupt({
              sessionId: s2.session_id,
              content: "cancel this interrupt",
              urgent: false,
              clientId: "si-drop",
            });
            const cancelRes = yield* engine.cancelSoftInterrupts({
              sessionId: s2.session_id,
              clientIds: ["si-drop"],
            });
            expect(cancelRes.cancelled).toEqual(["si-drop"]);

            const res2 = yield* runNativeEngineAgentLoop({
              sessionId: s2.session_id,
              userMessage: "Read and run command",
              caller,
              routeAuth,
              endpointUrl: serverHandle.completionsUrl,
              model: "qwen-wave15-test",
              onBeforeToolExecute: ({ callId }) =>
                callId === "call-si-1"
                  ? engine.softInterrupt({
                      sessionId: s2.session_id,
                      content: "urgent mid-batch steer: stop before exec",
                      urgent: true,
                    })
                  : Effect.void,
            }).pipe(Effect.provideService(NativeEngineService, engine));
            expect(res2.softInterruptsInjected).toContainEqual({
              point: "turn_start",
              clientIds: ["si-keep"],
            });
            expect(res2.softInterruptsInjected).toContainEqual({
              point: "C",
              clientIds: [],
            });
            expect(res2.toolExecutions).toHaveLength(1);
            expect(res2.toolExecutions[0]?.callId).toBe("call-si-1");
            const reqTurn2Messages = serverHandle.recordedRequests[2]!.messages;
            expect(
              reqTurn2Messages.some(
                (m) =>
                  m.role === "user" && String(m.content).includes("focus on created-by-loop.txt"),
              ),
            ).toBe(true);
            expect(
              reqTurn2Messages.some((m) => String(m.content).includes("cancel this interrupt")),
            ).toBe(false);
            const reqTurn2Step2Msgs = serverHandle.recordedRequests[3]!.messages;
            expect(
              reqTurn2Step2Msgs.some(
                (m) =>
                  m.role === "user" &&
                  String(m.content).includes("urgent mid-batch steer: stop before exec"),
              ),
            ).toBe(true);

            // Scenario 5: Usage-driven auto-compaction preserves [CORE_EFFECT] anchor.
            const s3 = yield* engine.createSession({ workingDir: dirs.workspaceDir });
            yield* engine.setContextCap(s3.session_id, 4_000);
            yield* engine.runtimeCommand({
              sessionId: s3.session_id,
              command: "context",
              args: [
                "append_assistant",
                JSON.stringify({
                  content: "[CORE_EFFECT] dispatch_id=disp-w15 fencing_epoch=88",
                }),
              ],
            });
            for (let i = 0; i < 6; i += 1) {
              yield* engine.runtimeCommand({
                sessionId: s3.session_id,
                command: "context",
                args: ["append_assistant", JSON.stringify({ content: `history-turn-${i}` })],
              });
            }
            const res3 = yield* runNativeEngineAgentLoop({
              sessionId: s3.session_id,
              userMessage: "Trigger usage compaction",
              caller,
              routeAuth,
              endpointUrl: serverHandle.completionsUrl,
              model: "qwen-wave15-test",
              keepRecent: 2,
            }).pipe(Effect.provideService(NativeEngineService, engine));
            expect(res3.compactions).toBeGreaterThanOrEqual(1);
            expect(res3.finalText).toBe("Compacted safely.");
            const s3History = yield* engine.getHistory(s3.session_id);
            expect(s3History[0]?.content).toContain(
              "[CORE_EFFECT] dispatch_id=disp-w15 fencing_epoch=88",
            );

            // Scenario 6: Crash/restart snapshot export & recoverAndHydrateSession + follow-up turn.
            const snapshot = yield* engine.exportSessionSnapshot(s3.session_id);
            expect(yield* manager.syncEnabled(false)).toMatchObject({ running: false });
            expect(yield* manager.syncEnabled(true)).toMatchObject({ running: true });
            const hydrated = yield* manager.recoverAndHydrateSession({ snapshot });
            expect(hydrated.restoredMessages).toBeGreaterThanOrEqual(3);
            const restartedEngine = Option.getOrThrow(yield* manager.getActiveService);

            const res4 = yield* runNativeEngineAgentLoop({
              sessionId: hydrated.session.session_id,
              userMessage: "Continue after engine restart",
              caller,
              routeAuth,
              endpointUrl: serverHandle.completionsUrl,
              model: "qwen-wave15-test",
            }).pipe(Effect.provideService(NativeEngineService, restartedEngine));
            expect(res4.finalText).toBe("Resumed after restart.");
            const resumedLastReqMsgs =
              serverHandle.recordedRequests[serverHandle.recordedRequests.length - 1]!.messages;
            expect(
              resumedLastReqMsgs.some((m) =>
                String(m.content).includes("[CORE_EFFECT] dispatch_id=disp-w15 fencing_epoch=88"),
              ),
            ).toBe(true);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );
});
