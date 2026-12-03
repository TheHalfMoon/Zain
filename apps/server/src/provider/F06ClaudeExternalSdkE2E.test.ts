// @effect-diagnostics nodeBuiltinImport:off - Tests external SDK dynamic loading, loopback HTTP endpoint, and FS credential isolation.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@thehalfmoon/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@thehalfmoon/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ClaudeAgentSdkNotConfiguredError,
  ClaudeAgentSdkVersionMismatchError,
  loadClaudeAgentSdk,
  PINNED_CLAUDE_AGENT_SDK_VERSION,
  ZAIN_ALLOW_UNPINNED_CLAUDE_SDK_ENV,
  ZAIN_CLAUDE_SDK_PATH_ENV,
} from "./claudeSdkLoader.ts";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

function findCause(cause: unknown, predicate: (value: unknown) => boolean): boolean {
  const seen = new Set<unknown>();
  const stack: Array<unknown> = [cause];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current == null || seen.has(current)) continue;
    seen.add(current);
    if (predicate(current)) return true;
    if (typeof current === "object") {
      const nextCause = Reflect.get(current, "cause");
      if (nextCause !== undefined) stack.push(nextCause);
      const nextError = Reflect.get(current, "error");
      if (nextError !== undefined) stack.push(nextError);
    }
  }
  return false;
}

function createAuditedFileSystem(
  inner: FileSystem.FileSystem,
  accessedPaths: Array<string>,
): FileSystem.FileSystem {
  const record = (target: string): void => {
    accessedPaths.push(target);
  };
  return {
    ...inner,
    access: (target, options) => {
      record(target);
      return inner.access(target, options);
    },
    exists: (target) => {
      record(target);
      return inner.exists(target);
    },
    open: (target, options) => {
      record(target);
      return inner.open(target, options);
    },
    readFile: (target) => {
      record(target);
      return inner.readFile(target);
    },
    readFileString: (target, encoding) => {
      record(target);
      return inner.readFileString(target, encoding);
    },
    stat: (target) => {
      record(target);
      return inner.stat(target);
    },
  };
}

async function startLoopbackMessagesServer(
  expectedApiKey: string,
  assistantReply: string,
): Promise<{
  readonly baseUrl: string;
  readonly observedHeaders: ReadonlyArray<string | undefined>;
  readonly close: () => Promise<void>;
}> {
  const observedHeaders: Array<string | undefined> = [];
  const server = NodeHttp.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/messages") {
      const apiKey = Array.isArray(req.headers["x-api-key"])
        ? req.headers["x-api-key"][0]
        : req.headers["x-api-key"];
      observedHeaders.push(apiKey);
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        if (apiKey !== expectedApiKey) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: { type: "authentication_error", message: "invalid api key" },
            }),
          );
          return;
        }
        const parsed = JSON.parse(body || "{}") as { readonly model?: string };
        const model = parsed.model ?? "claude-sonnet-4-6";
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "close",
        });
        const events = [
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: "msg_f06_e2e_1",
                type: "message",
                role: "assistant",
                model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 12, output_tokens: 1 },
              },
            },
          },
          {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: assistantReply },
            },
          },
          {
            event: "content_block_stop",
            data: { type: "content_block_stop", index: 0 },
          },
          {
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 8 },
            },
          },
          {
            event: "message_stop",
            data: { type: "message_stop" },
          },
        ];
        for (const item of events) {
          res.write(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
        }
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Expected TCP address on loopback /v1/messages server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    observedHeaders,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

it.layer(NodeServices.layer)(
  "F-06 / 18 §4: unbundled external Claude SDK version pin, fail-closed unconfigured refusal, and loopback API-key turn",
  (it) => {
    it.effect(
      "enforces pinned SDK version 0.3.284 on ZAIN_CLAUDE_SDK_PATH with mutation control",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-f06-pin-" });
          const badPkgDir = path.join(tmpRoot, "node_modules", "@anthropic-ai", "claude-agent-sdk");
          yield* fs.makeDirectory(badPkgDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(badPkgDir, "package.json"),
            JSON.stringify({
              name: "@anthropic-ai/claude-agent-sdk",
              version: "9.9.9",
              type: "module",
              main: "./index.mjs",
              exports: "./index.mjs",
            }),
          );
          yield* fs.writeFileString(
            path.join(badPkgDir, "index.mjs"),
            "export function query() { return { unpinned: true }; }\n",
          );

          const rejected = yield* Effect.tryPromise(() =>
            loadClaudeAgentSdk({ [ZAIN_CLAUDE_SDK_PATH_ENV]: tmpRoot }),
          ).pipe(Effect.flip);
          assert.isTrue(
            findCause(rejected, (v) => v instanceof ClaudeAgentSdkVersionMismatchError),
            `Expected ClaudeAgentSdkVersionMismatchError, got: ${String(rejected)}`,
          );

          // Mutation control: disabling version check via explicit override allows mismatched 9.9.9.
          const overridden = yield* Effect.promise(() =>
            loadClaudeAgentSdk({
              [ZAIN_CLAUDE_SDK_PATH_ENV]: tmpRoot,
              [ZAIN_ALLOW_UNPINNED_CLAUDE_SDK_ENV]: "1",
            }),
          );
          assert.isTrue(Reflect.get(overridden.query({ prompt: "x", options: {} }), "unpinned"));

          // Verify real repo-installed @anthropic-ai/claude-agent-sdk@0.3.284 loads when staged externally.
          const repoRoot = path.resolve(
            NodeURL.fileURLToPath(new URL("../../../..", import.meta.url)),
          );
          const installedSdkDir = path.join(
            repoRoot,
            "apps/server/node_modules/@anthropic-ai/claude-agent-sdk",
          );
          if (NodeFS.existsSync(installedSdkDir)) {
            const externalCopyParent = path.join(tmpRoot, "external-real");
            yield* fs.makeDirectory(externalCopyParent, { recursive: true });
            const stagedRealDir = path.join(externalCopyParent, "claude-agent-sdk");
            NodeFS.symlinkSync(installedSdkDir, stagedRealDir, "junction");
            const loadedReal = yield* Effect.promise(() =>
              loadClaudeAgentSdk({ [ZAIN_CLAUDE_SDK_PATH_ENV]: stagedRealDir }),
            );
            assert.isFunction(loadedReal.query);
            assert.isFunction(loadedReal.forkSession);
          }
        }),
    );

    it.effect(
      "fails closed when ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK=1 and executes a real ClaudeAdapterV2 turn with external SDK + loopback API key + T7 no credentials read",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hostPlatform = yield* HostProcess.Platform;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-f06-e2e-" });
          const fakeHome = path.join(tmpRoot, "fake-home");
          const fakeClaudeDir = path.join(fakeHome, ".claude");
          const workspace = path.join(tmpRoot, "workspace");
          const attachmentsDir = path.join(tmpRoot, "attachments");
          const isolatedConfigDir = path.join(tmpRoot, "isolated-claude-config");
          const extSdkPkgDir = path.join(
            tmpRoot,
            "external-sdk",
            "node_modules",
            "@anthropic-ai",
            "claude-agent-sdk",
          );
          yield* fs.makeDirectory(fakeClaudeDir, { recursive: true });
          yield* fs.makeDirectory(workspace, { recursive: true });
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.makeDirectory(isolatedConfigDir, { recursive: true });
          yield* fs.makeDirectory(extSdkPkgDir, { recursive: true });

          const oauthSentinel = "sk-ant-oauth-f06-canary-never-read";
          const credentialsFile = path.join(fakeClaudeDir, ".credentials.json");
          yield* fs.writeFileString(
            credentialsFile,
            JSON.stringify({ claudeAiOauth: { accessToken: oauthSentinel } }),
          );

          yield* fs.writeFileString(
            path.join(extSdkPkgDir, "package.json"),
            JSON.stringify({
              name: "@anthropic-ai/claude-agent-sdk",
              version: PINNED_CLAUDE_AGENT_SDK_VERSION,
              type: "module",
              main: "./index.mjs",
              exports: "./index.mjs",
            }),
          );
          yield* fs.writeFileString(
            path.join(extSdkPkgDir, "index.mjs"),
            [
              "export function query({ prompt, options }) {",
              "  const queue = [];",
              "  let resolveNext = null;",
              "  let closed = false;",
              "  const push = (item) => {",
              "    if (resolveNext) { const r = resolveNext; resolveNext = null; r({ value: item, done: false }); }",
              "    else queue.push(item);",
              "  };",
              "  const finish = () => {",
              "    closed = true;",
              "    if (resolveNext) { const r = resolveNext; resolveNext = null; r({ value: undefined, done: true }); }",
              "  };",
              "  (async () => {",
              "    try {",
              "      for await (const userMsg of prompt) {",
              "        const apiKey = options?.env?.ANTHROPIC_API_KEY;",
              "        const baseUrl = options?.env?.ANTHROPIC_BASE_URL;",
              "        const content = userMsg?.message?.content;",
              "        const text = Array.isArray(content) ? content.map((b) => b.text ?? '').join('') : String(content ?? '');",
              "        push({",
              "          type: 'system',",
              "          subtype: 'init',",
              "          uuid: userMsg.uuid,",
              "          session_id: options.sessionId ?? options.resume ?? 'ext-sess',",
              "          apiKeySource: 'ANTHROPIC_API_KEY',",
              "          cwd: options.cwd ?? '.',",
              "          tools: ['Read'],",
              "          mcp_servers: [],",
              "          model: options.model,",
              "          permissionMode: options.permissionMode ?? 'default',",
              "          slash_commands: [],",
              "          output_style: 'default',",
              "        });",
              "        const res = await fetch(`${baseUrl}/v1/messages`, {",
              "          method: 'POST',",
              "          headers: { 'content-type': 'application/json', 'x-api-key': apiKey ?? '' },",
              "          body: JSON.stringify({ model: options.model, max_tokens: 64, stream: true, messages: [{ role: 'user', content: text }] }),",
              "        });",
              "        if (!res.ok) throw new Error(`HTTP ${res.status}`);",
              "        const sse = await res.text();",
              "        let assembled = '';",
              "        for (const line of sse.split(/\\r?\\n/)) {",
              "          if (!line.startsWith('data: ')) continue;",
              "          const ev = JSON.parse(line.slice(6));",
              "          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') assembled += ev.delta.text;",
              "        }",
              "        push({",
              "          type: 'assistant',",
              "          uuid: 'asst-f06-1',",
              "          session_id: options.sessionId ?? 'ext-sess',",
              "          parent_tool_use_id: null,",
              "          message: {",
              "            id: 'msg_f06_e2e_1',",
              "            type: 'message',",
              "            role: 'assistant',",
              "            model: options.model,",
              "            content: [{ type: 'text', text: assembled }],",
              "            stop_reason: 'end_turn',",
              "            usage: { input_tokens: 12, output_tokens: 8 },",
              "          },",
              "        });",
              "        push({",
              "          type: 'result',",
              "          subtype: 'success',",
              "          is_error: false,",
              "          duration_ms: 10,",
              "          duration_api_ms: 8,",
              "          num_turns: 1,",
              "          result: assembled,",
              "          session_id: options.sessionId ?? 'ext-sess',",
              "          total_cost_usd: 0,",
              "          usage: { input_tokens: 12, output_tokens: 8 },",
              "          modelUsage: {},",
              "          uuid: userMsg.uuid,",
              "        });",
              "      }",
              "    } finally {",
              "      finish();",
              "    }",
              "  })();",
              "  const iterator = {",
              "    next() {",
              "      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });",
              "      if (closed) return Promise.resolve({ value: undefined, done: true });",
              "      return new Promise((r) => { resolveNext = r; });",
              "    },",
              "    initializationResult: async () => ({ commands: [], models: [] }),",
              "    setMcpServers: async () => ({ added: [], removed: [], errors: {} }),",
              "    setModel: async () => {},",
              "    applyFlagSettings: async () => {},",
              "    setPermissionMode: async () => {},",
              "    stopTask: async () => {},",
              "    interrupt: async () => {},",
              "    close: async () => { finish(); },",
              "    [Symbol.asyncDispose]: async () => { finish(); },",
              "    [Symbol.asyncIterator]() { return this; },",
              "  };",
              "  return iterator;",
              "}",
              "export async function resolveSettings() { return { effective: {} }; }",
              "export async function forkSession(sessionId) { return { sessionId: `fork:${sessionId}` }; }",
              "export async function getSessionMessages() { return []; }",
              "export async function getSubagentMessages() { return []; }",
              "",
            ].join("\n"),
          );

          const apiKey = "sk-ant-api03-f06-loopback-fixture";
          const expectedReply = "Hello from external F-06 SDK over loopback API key";

          // Part 1: Unconfigured SDK fails closed via real ClaudeAdapterV2.layerQueryRunner.
          const unconfiguredEnv: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK: "1",
          };
          delete unconfiguredEnv[ZAIN_CLAUDE_SDK_PATH_ENV];
          delete unconfiguredEnv.ZAIN_CORE_PATH;

          const makeRunnerLayer = (
            hostEnv: NodeJS.ProcessEnv,
            fsService: FileSystem.FileSystem,
          ) => {
            const hostLayer = Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, hostEnv),
              Layer.succeed(HostProcess.HomeDirectory, fakeHome),
              Layer.succeed(HostProcess.Platform, hostPlatform),
              Layer.succeed(FileSystem.FileSystem, fsService),
              Layer.succeed(Path.Path, path),
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
              IdAllocator.layer,
              McpProviderSessions.layer,
              PortScanner.layerTest,
              NodeCrypto.layer,
            );
            const configLayer = ServerConfig.layerTest(tmpRoot, {
              prefix: "zain-f06-e2e-",
            }).pipe(Layer.provide(hostLayer));
            const settingsLayer = ServerSettings.layerTest().pipe(
              Layer.provide(Layer.mergeAll(hostLayer, configLayer)),
            );
            const runnerLayer = ClaudeAdapterV2.layerQueryRunner.pipe(
              Layer.provide(
                Layer.mergeAll(hostLayer, configLayer, settingsLayer, NodeServices.layer),
              ),
            );
            return Layer.mergeAll(
              hostLayer,
              configLayer,
              settingsLayer,
              runnerLayer,
              NodeServices.layer,
            );
          };

          const unconfiguredErr = yield* Effect.scoped(
            Effect.gen(function* () {
              const runner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner;
              return yield* runner.open({
                threadId: ThreadId.make("thread-f06-unconfigured"),
                providerSessionId: ProviderSessionId.make("ps-unconf"),
                options: {
                  model: "claude-sonnet-4-6",
                  env: unconfiguredEnv,
                  cwd: workspace,
                } as unknown as ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
              });
            }).pipe(Effect.provide(makeRunnerLayer(unconfiguredEnv, fs)), Effect.flip),
          );
          assert.isTrue(
            findCause(unconfiguredErr, (v) => v instanceof ClaudeAgentSdkNotConfiguredError),
            `Expected ClaudeAgentSdkNotConfiguredError on unconfigured load, got ${String(unconfiguredErr)}`,
          );

          // Part 2: External SDK + loopback /v1/messages + real ClaudeAdapterV2 turn + T7 no credentials access.
          const accessedPaths: Array<string> = [];
          const auditedFs = createAuditedFileSystem(fs, accessedPaths);

          yield* Effect.acquireUseRelease(
            Effect.promise(() => startLoopbackMessagesServer(apiKey, expectedReply)),
            ({ baseUrl, observedHeaders }) => {
              const configuredEnv: NodeJS.ProcessEnv = {
                ...process.env,
                HOME: fakeHome,
                USERPROFILE: fakeHome,
                CLAUDE_CONFIG_DIR: isolatedConfigDir,
                [ZAIN_CLAUDE_SDK_PATH_ENV]: path.join(tmpRoot, "external-sdk"),
                ANTHROPIC_BASE_URL: baseUrl,
                ANTHROPIC_API_KEY: apiKey,
              };
              delete configuredEnv.ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK;
              delete configuredEnv.ZAIN_CORE_PATH;

              return Effect.scoped(
                Effect.gen(function* () {
                  const now = yield* DateTime.now;
                  const terminalDone = yield* Deferred.make<void>();
                  const observedTexts: Array<string> = [];
                  const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
                    instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                    settings: decodeClaudeSettings({ homePath: isolatedConfigDir }),
                    environment: configuredEnv,
                    attachmentsDir,
                    fileSystem: auditedFs,
                    path,
                    random: yield* SecureRandom.SecureRandom,
                    idAllocator: yield* IdAllocator.IdAllocatorV2,
                    queryRunner: yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
                  });

                  const threadId = ThreadId.make("thread-f06-e2e");
                  const modelSelection = {
                    instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                    model: "claude-sonnet-4-6",
                  };
                  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    cwd: workspace,
                  });

                  const runtime = yield* adapter.openSession({
                    threadId,
                    providerSessionId: ProviderSessionId.make("f06-e2e-session"),
                    modelSelection,
                    runtimePolicy,
                  });
                  yield* runtime.events.pipe(
                    Stream.runForEach((event) =>
                      Effect.sync(() => {
                        if (
                          event.type === "message.updated" &&
                          event.message.role === "assistant"
                        ) {
                          observedTexts.push(event.message.text);
                        }
                        if (event.type === "turn.terminal") {
                          Deferred.doneUnsafe(terminalDone, Exit.succeed(undefined));
                        }
                      }),
                    ),
                    Effect.forkScoped,
                  );

                  const providerThread = yield* runtime.ensureThread({
                    threadId,
                    modelSelection,
                    runtimePolicy,
                  });
                  const appThread: OrchestrationV2AppThread = {
                    createdBy: "user",
                    creationSource: "web",
                    id: threadId,
                    projectId: ProjectId.make("proj-f06-e2e"),
                    title: "F06 E2E",
                    providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                    modelSelection,
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: workspace,
                    activeProviderThreadId: providerThread.id,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: threadId,
                    },
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  };

                  yield* runtime.startTurn({
                    threadId,
                    appThread,
                    providerThread,
                    runId: RunId.make("run-f06-e2e"),
                    attemptId: RunAttemptId.make("attempt-f06-e2e"),
                    rootNodeId: NodeId.make("node-f06-e2e"),
                    runOrdinal: 1,
                    providerTurnOrdinal: 1,
                    message: {
                      createdBy: "user",
                      creationSource: "web",
                      messageId: MessageId.make("msg-f06-e2e"),
                      text: "Ping external SDK",
                      attachments: [],
                    },
                    modelSelection,
                    runtimePolicy,
                  });

                  yield* Deferred.await(terminalDone);
                  assert.deepEqual(observedHeaders, [apiKey]);
                  assert.isTrue(
                    observedTexts.some((t) => t.includes(expectedReply)),
                    `Expected loopback reply '${expectedReply}' in observed assistant texts: ${JSON.stringify(observedTexts)}`,
                  );
                }),
              ).pipe(Effect.provide(makeRunnerLayer(configuredEnv, auditedFs)));
            },
            (srv) => Effect.promise(() => srv.close()),
          );

          assert.isFalse(
            accessedPaths.some((entry) => entry.toLowerCase().endsWith(".credentials.json")),
            `T7 violation: runtime accessed .credentials.json: ${JSON.stringify(accessedPaths)}`,
          );
        }),
    );
  },
);
