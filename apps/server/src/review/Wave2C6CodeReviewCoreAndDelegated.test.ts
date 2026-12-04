// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CodeReviewDisposeResult,
  CodeReviewGetResult,
  CodeReviewListResult,
  CodeReviewStartResult,
  CommandId,
  EventId,
  IsoDateTime,
  ProjectId,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestStack,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import { z } from "zod";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ModelRouteGate from "../modelGateway/ModelRouteGate.ts";
import {
  ModelRouteRegistry,
  ALLOWABLE_DATA_CLASSES,
  defaultBudgetFields,
  unprobedResult,
} from "../modelGateway/ModelRouteRegistry.ts";
import { loadClaudeAgentSdk } from "../provider/claudeSdkLoader.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as CodeReviewStore from "../persistence/CodeReviewStore.ts";
import * as PullRequestReviewGuides from "../persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodeReviewBypassService, type CodeReviewBypassFlags } from "./CodeReviewBypassService.ts";
import * as CodeReviewHttp from "./CodeReviewHttp.ts";
import * as CodeReviewService from "./CodeReviewService.ts";
import * as DelegatedReviewer from "./DelegatedReviewer.ts";
import * as LoopbackReviewProxy from "./LoopbackReviewProxy.ts";
import * as ReviewReadBroker from "./ReviewReadBroker.ts";
import * as ReviewSnapshotBuilder from "./ReviewSnapshotBuilder.ts";
import { buildFindingAnchor, relocateFindingAnchor } from "./engine/anchor.ts";
import type { CodeReviewSarifLog } from "./engine/sarif.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const DEV_TOKEN = "wave2c6-review-dev-token-secret-long";

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeStartResult = Schema.decodeUnknownSync(Schema.fromJsonString(CodeReviewStartResult));
const decodeGetResult = Schema.decodeUnknownSync(Schema.fromJsonString(CodeReviewGetResult));
const decodeListResult = Schema.decodeUnknownSync(Schema.fromJsonString(CodeReviewListResult));
const decodeDisposeResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(CodeReviewDisposeResult),
);
const decodeIsoDateTime = Schema.decodeEffect(IsoDateTime);
const decodeSarifLog = (raw: string): CodeReviewSarifLog => JSON.parse(raw) as CodeReviewSarifLog;
const decodeHttpError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.String,
        message: Schema.String,
        proposalId: Schema.optionalKey(Schema.String),
        logicalOperationId: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
);

function resolveReleaseCoreBinary(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    ...(fromEnv ? [NodePath.join(fromEnv, "release", "zain-core.exe")] : []),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ];
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-6 tests.");
  }
  return found;
}

function makeCoreHostEnv(
  releaseCore: string,
  dataRoot: string,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string | undefined> {
  const absolutePathEntries = (process.env.PATH ?? process.env.Path ?? "")
    .split(NodePath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && NodePath.isAbsolute(entry));
  return {
    ...process.env,
    ...extra,
    PATH: absolutePathEntries.join(NodePath.delimiter),
    Path: absolutePathEntries.join(NodePath.delimiter),
    ZAIN_CORE_PATH: releaseCore,
    ZAIN_CORE_DATA_ROOT: dataRoot,
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
  };
}

const runGit = Effect.fn("Wave2C6Test.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make("git", [...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* new DelegatedReviewer.DelegatedReviewerError({
          code: "GIT_CMD_FAILED",
          detail: `git ${args.join(" ")} failed (${exitCode}): ${stderr}`,
        });
      }
      return stdout.trim();
    }),
  );
});

function postJsonViaNodeHttp(
  urlStr: string,
  bodyObj: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = JSON.stringify(bodyObj);
    const req = NodeHttp.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload, "utf8")),
          ...headers,
        },
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function startFakeLlmServer(): Promise<{
  readonly origin: string;
  readonly received: Array<{
    readonly authHeader: string | undefined;
    readonly xApiKeyHeader: string | undefined;
    readonly body: string;
  }>;
  readonly close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const received: Array<{
      readonly authHeader: string | undefined;
      readonly xApiKeyHeader: string | undefined;
      readonly body: string;
    }> = [];
    const server = NodeHttp.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      });
      req.on("end", () => {
        received.push({
          authHeader:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          xApiKeyHeader:
            typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "msg_fake", ok: true }));
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("Fake LLM server failed to bind"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        received,
        close: () =>
          new Promise<void>((done) => {
            if (!server.listening) {
              done();
              return;
            }
            server.close(() => done());
          }),
      });
    });
  });
}

function runWithReviewTestEnvironment<A, E extends { readonly message: string }>(
  input: {
    readonly tmpRoot: string;
    readonly dataRoot: string;
    readonly fakeHomeDir: string;
    readonly hostEnvExtra?: Readonly<Record<string, string>>;
    readonly authorizedLocalRouteOrigin?: string | undefined;
    readonly executorHandler: (
      execInput: DelegatedReviewer.DelegatedReviewerExecutorInput & {
        readonly broker: ReviewReadBroker.ReviewReadBroker["Service"];
        readonly proxy: LoopbackReviewProxy.LoopbackReviewProxy["Service"];
      },
    ) => Effect.Effect<
      void,
      DelegatedReviewer.DelegatedReviewerError | ReviewReadBroker.ReviewBrokerAccessError
    >;
    readonly bypassFlags?: CodeReviewBypassFlags;
  },
  body: (env: {
    readonly bridge: CoreBridgeService["Service"];
    readonly servicesCtx: Context.Context<
      | CodeReviewService.CodeReviewService
      | LoopbackReviewProxy.LoopbackReviewProxy
      | CodeReviewStore.CodeReviewStore
      | ReviewReadBroker.ReviewReadBroker
      | ReviewSnapshotBuilder.ReviewSnapshotBuilder
      | ModelRouteGate.ModelRouteGate
      | SqlClient.SqlClient
    >;
    readonly toWebHandler: () => {
      readonly handler: (
        request: Request,
        context?: Context.Context<SecureRandom.SecureRandom | ServerSecretStore.ServerSecretStore>,
      ) => Promise<Response>;
      readonly dispose: () => Promise<void>;
    };
  }) => Effect.Effect<
    A,
    E,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | SecureRandom.SecureRandom
    | Scope.Scope
  >,
) {
  const releaseCore = resolveReleaseCoreBinary();
  const hostLayer = Layer.mergeAll(
    Layer.succeed(
      HostProcess.Environment,
      makeCoreHostEnv(releaseCore, input.dataRoot, input.hostEnvExtra),
    ),
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.HomeDirectory, input.fakeHomeDir),
  );
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        mode: "web",
        devUrl: new URL("http://127.0.0.1:5173"),
        devAuthToken: Redacted.make(DEV_TOKEN),
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(input.tmpRoot, { prefix: "zain-w2c6-cfg-" })));

  const layerSqlite = SqlitePersistence.layerMemory;
  const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer))),
    Layer.provide(NodeServices.layer),
  );
  const layerBypass = CodeReviewBypassService.layerTest(input.bypassFlags ?? {});

  return Effect.scoped(
    Effect.gen(function* () {
      const bridge = yield* CoreBridgeService;
      yield* bridge.ensureStartupReady;
      const sqlClient = yield* SqlClient.SqlClient;
      const layerSharedSql = Layer.succeed(SqlClient.SqlClient, sqlClient);

      const layerAuthScoped = EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(layerSharedSql),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
        Layer.provide(layerConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
      );

      const layerRouteGate =
        input.authorizedLocalRouteOrigin !== undefined
          ? ModelRouteGate.layerFromRegistry(
              new ModelRouteRegistry([
                {
                  id: "local:ollama-qwen",
                  kind: "local_openai_compatible",
                  label: "Test Fake Local Ollama",
                  baseUrl: input.authorizedLocalRouteOrigin,
                  processImage: null,
                  allowedProcessImageNames: [
                    hostPlatform === "win32" ? "node.exe" : "node",
                    "ollama.exe",
                  ],
                  sessionToken: null,
                  data_classes_allowed: [...ALLOWABLE_DATA_CLASSES],
                  probe: unprobedResult("local"),
                  ...defaultBudgetFields(),
                },
              ]),
            )
          : ModelRouteGate.layer;

      const sharedCoreAndSql = Layer.mergeAll(
        Layer.succeed(CoreBridgeService, bridge),
        layerSharedSql,
        layerGit,
        layerConfig,
        hostLayer,
        layerBypass,
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const sharedDeps = Layer.mergeAll(
        ReviewReadBroker.layer,
        ReviewSnapshotBuilder.layer,
        LoopbackReviewProxy.layer,
        layerRouteGate,
      ).pipe(Layer.provideMerge(CodeReviewStore.layer), Layer.provideMerge(sharedCoreAndSql));

      const layerExecutor = Layer.effect(
        DelegatedReviewer.DelegatedReviewerExecutor,
        Effect.gen(function* () {
          const broker = yield* ReviewReadBroker.ReviewReadBroker;
          const proxy = yield* LoopbackReviewProxy.LoopbackReviewProxy;
          return {
            executeSession: (execInput) =>
              input.executorHandler({ ...execInput, broker, proxy }).pipe(
                Effect.mapError((cause) =>
                  cause._tag === "DelegatedReviewerError"
                    ? cause
                    : new DelegatedReviewer.DelegatedReviewerError({
                        code: cause.code,
                        detail: cause.message,
                        cause,
                      }),
                ),
              ),
          };
        }),
      );

      const layerCodeReview = CodeReviewService.layer.pipe(
        Layer.provide(DelegatedReviewer.layer.pipe(Layer.provide(layerExecutor))),
        Layer.provideMerge(sharedDeps),
      );

      const servicesCtx = yield* Layer.build(Layer.mergeAll(sharedDeps, layerCodeReview));

      const layerHttp = CodeReviewHttp.layer.pipe(
        Layer.provideMerge(Layer.succeedContext(servicesCtx)),
        Layer.provideMerge(layerAuthScoped),
        Layer.provide(layerConfig),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
      );

      const toWebHandler = () => HttpRouter.toWebHandler(layerHttp, { disableLogger: true });

      return yield* body({ bridge, servicesCtx, toWebHandler });
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(layerCore, layerSqlite).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
      ),
    ),
  );
}

describe("Wave 2C-6: K-04 + K-08 Code Review Core, Delegated Sandbox & Security Qualification", () => {
  it.live(
    "K-04 + K-08 core lifecycle: ZCR-T04, ZCR-T14, ZCR-T25, ZCR-T22, ZCR-T16, ZCR-T12, ZCR-T17, ZCR-T30, ZCR-T24, 19§2 & mutants",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c6-main-"));
        const repoDir = NodePath.join(tmpRoot, "repo");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const fakeHome = NodePath.join(tmpRoot, "fake-home");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(fakeHome, { recursive: true });

        const fakeLlm = yield* Effect.promise(() => startFakeLlmServer());

        try {
          // Initialize real git repository with base commit + head commit and rule configs.
          yield* runGit(repoDir, ["init", "--quiet", "--initial-branch=main"]);
          yield* runGit(repoDir, ["config", "user.email", "zcr-test@example.com"]);
          yield* runGit(repoDir, ["config", "user.name", "ZCR Test"]);

          NodeFS.mkdirSync(NodePath.join(repoDir, "src"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, "security"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, "ops"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, "ui"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, "ignored"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, ".zainide/review"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, ".continue/rules"), { recursive: true });

          const baseAppLines = Array.from(
            { length: 16 },
            (_, i) => `export const base${i + 1} = ${i + 1};`,
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src/app.ts"),
            baseAppLines.join("\n") + "\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "security/auth.ts"),
            "export const checkAuth = () => true;\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "ops/deploy.ts"),
            "export const deployFlag = false;\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "ui/view.ts"),
            "export const label = 'ok';\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "ignored/skip.ts"),
            "export const ignored = true;\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, ".zainide/review/rule.json"),
            JSON.stringify({
              rules: [
                { path: "src/**", title: "Source Logic", rule: "Check invariants" },
                { path: "ops/**", title: "Operations", rule: "Check timeouts" },
                { path: "ui/**", title: "UI Layer", rule: "Check a11y" },
              ],
              exclude: ["ignored/**"],
            }),
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, ".continue/rules/security.md"),
            "---\nname: Security Rule\nglobs: security/**/*.ts\n---\nVerify auth checks.\n",
            "utf8",
          );
          yield* runGit(repoDir, ["add", "."]);
          yield* runGit(repoDir, ["commit", "--quiet", "-m", "base"]);
          const baseSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]);

          // Head commit updates files across all 4 rule groups + 1 ignored file.
          const headAppLines = [
            ...Array.from({ length: 7 }, (_, i) => `export const app${i + 1} = ${i + 1};`),
            "const unsafeInput = evalTarget();",
            "const dangerSink = runTarget(unsafeInput);",
            "return dangerSink;",
            ...Array.from({ length: 6 }, (_, i) => `export const tail${i + 1} = ${i + 1};`),
          ];
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src/app.ts"),
            headAppLines.join("\n") + "\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "security/auth.ts"),
            "export const checkAuth = (token: string) => token.length > 0;\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "ops/deploy.ts"),
            "export const deployFlag = true;\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "ui/view.ts"),
            "export const label = 'updated';\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "ignored/skip.ts"),
            "export const ignored = false;\n",
            "utf8",
          );
          yield* runGit(repoDir, ["add", "."]);
          yield* runGit(repoDir, ["commit", "--quiet", "-m", "head"]);

          let mode: "complete" | "partial" | "fail" | "repeat" = "complete";
          let lastLaunch: DelegatedReviewer.LockedDownReviewerLaunch | null = null;
          let listenerCountInsideSession = -1;
          let validFindingId = "";
          let agentDismissedFindingId = "";

          yield* runWithReviewTestEnvironment(
            {
              tmpRoot,
              dataRoot,
              fakeHomeDir: fakeHome,
              authorizedLocalRouteOrigin: fakeLlm.origin,
              executorHandler: (execInput) =>
                Effect.gen(function* () {
                  lastLaunch = execInput.launch;
                  const { broker, proxy } = execInput;
                  listenerCountInsideSession = yield* proxy.activeListenerCount;

                  // Assert ZCR-T30 locked-down Claude SDK options.
                  expect(execInput.launch.sdkOptions.tools).toEqual([]);
                  expect(execInput.launch.sdkOptions.settingSources).toEqual([]);
                  expect(execInput.launch.sdkOptions.strictMcpConfig).toBe(true);
                  for (const bannedTool of [
                    "Read",
                    "Grep",
                    "Glob",
                    "Bash",
                    "Edit",
                    "Write",
                    "MultiEdit",
                    "WebFetch",
                    "WebSearch",
                    "Task",
                    "NotebookEdit",
                  ]) {
                    expect(execInput.launch.sdkOptions.disallowedTools).toContain(bannedTool);
                  }

                  // Invoke canUseTool for Bash & Edit against real Core floor:reviewer_readonly (ZCR-T17/T30).
                  yield* Effect.scoped(
                    Effect.gen(function* () {
                      const toolSignal = yield* Effect.abortSignal;
                      const bashPerm = yield* Effect.promise(() =>
                        execInput.launch.sdkOptions.canUseTool(
                          "Bash",
                          { command: "whoami" },
                          {
                            signal: toolSignal,
                            toolUseID: "tu-bash-1",
                            requestId: "req-bash-1",
                          },
                        ),
                      );
                      expect(bashPerm?.behavior).toBe("deny");

                      const editPerm = yield* Effect.promise(() =>
                        execInput.launch.sdkOptions.canUseTool(
                          "Edit",
                          { file_path: "src/app.ts" },
                          {
                            signal: toolSignal,
                            toolUseID: "tu-edit-1",
                            requestId: "req-edit-1",
                          },
                        ),
                      );
                      expect(editPerm?.behavior).toBe("deny");

                      const brokerPerm = yield* Effect.promise(() =>
                        execInput.launch.sdkOptions.canUseTool(
                          "mcp__zain_review__read_file",
                          { path: "src/app.ts" },
                          {
                            signal: toolSignal,
                            toolUseID: "tu-broker-1",
                            requestId: "req-broker-1",
                          },
                        ),
                      );
                      expect(brokerPerm?.behavior).toBe("allow");
                    }),
                  );

                  if (mode === "fail") {
                    return yield* new DelegatedReviewer.DelegatedReviewerError({
                      code: "SIMULATED_EXECUTOR_FAILURE",
                      detail: "Simulated delegated reviewer crash for ZCR-T22",
                    });
                  }

                  // Forward a sample request through LoopbackReviewProxy to prove traffic traverses proxy.
                  const proxyResp = yield* Effect.promise(() =>
                    postJsonViaNodeHttp(`${execInput.launch.proxyBaseUrl}/v1/messages`, {
                      summary: "review-ping",
                    }),
                  );
                  expect(proxyResp.status).toBe(200);

                  // ZCR-T14: reject path traversal, unmanifested file, reversed line range, out-of-range lines.
                  if (mode === "complete") {
                    const traversalRes = yield* broker.reportFinding(execInput.launch.runToken, {
                      path: "../outside.ts",
                      startLine: 1,
                      endLine: 1,
                      category: "security",
                      severity: "high",
                      content: "Traversal check",
                    });
                    expect(traversalRes.accepted).toBe(false);
                    if (!traversalRes.accepted)
                      expect(traversalRes.warning.code).toBe("INVALID_PATH");

                    const excludedRes = yield* broker.reportFinding(execInput.launch.runToken, {
                      path: "ignored/skip.ts",
                      startLine: 1,
                      endLine: 1,
                      category: "bug",
                      severity: "low",
                      content: "Excluded path check",
                    });
                    expect(excludedRes.accepted).toBe(false);
                    if (!excludedRes.accepted) {
                      expect(excludedRes.warning.code).toBe("UNMANIFESTED_PATH");
                    }

                    const reversedRes = yield* broker.reportFinding(execInput.launch.runToken, {
                      path: "src/app.ts",
                      startLine: 10,
                      endLine: 8,
                      category: "bug",
                      severity: "medium",
                      content: "Reversed range check",
                    });
                    expect(reversedRes.accepted).toBe(false);
                    if (!reversedRes.accepted) {
                      expect(reversedRes.warning.code).toBe("LINE_RANGE_OUT_OF_BOUNDS");
                    }

                    const oobRes = yield* broker.reportFinding(execInput.launch.runToken, {
                      path: "src/app.ts",
                      startLine: 99,
                      endLine: 100,
                      category: "bug",
                      severity: "medium",
                      content: "Out of bounds line check",
                    });
                    expect(oobRes.accepted).toBe(false);
                    if (!oobRes.accepted) {
                      expect(oobRes.warning.code).toBe("LINE_RANGE_OUT_OF_BOUNDS");
                    }
                  }

                  // Valid finding report.
                  const validRes = yield* broker.reportFinding(execInput.launch.runToken, {
                    path: "src/app.ts",
                    startLine: 8,
                    endLine: 10,
                    category: "security",
                    severity: "high",
                    content: "Avoid dynamic evalTarget invocation on untrusted input.",
                  });
                  expect(validRes.accepted).toBe(true);
                  if (validRes.accepted) {
                    validFindingId = validRes.finding.findingId;
                  }

                  // ZCR-T12: agent proposes dismissal on a second finding -> must clamp to PROPOSED_DISMISSED.
                  if (mode === "complete") {
                    const secRes = yield* broker.reportFinding(execInput.launch.runToken, {
                      path: "security/auth.ts",
                      startLine: 1,
                      endLine: 1,
                      category: "bug",
                      severity: "low",
                      content: "Consider minimum length check.",
                    });
                    expect(secRes.accepted).toBe(true);
                    if (secRes.accepted) {
                      agentDismissedFindingId = secRes.finding.findingId;
                      const propDisp = yield* broker.proposeDisposition(
                        execInput.launch.runToken,
                        agentDismissedFindingId,
                        {
                          state: "DISMISSED",
                          reason: "false_positive",
                          note: "Agent thinks auth length check is sufficient",
                        },
                      );
                      expect(propDisp.finding.state).toBe("PROPOSED_DISMISSED");
                      expect(propDisp.disposition.state).toBe("PROPOSED_DISMISSED");
                    }
                  }

                  // Coverage marking (all groups in complete/repeat; 3 of 4 in partial).
                  const groups = execInput.manifest.groups;
                  expect(groups.length).toBe(4);
                  const limit = mode === "partial" ? groups.length - 1 : groups.length;
                  for (let i = 0; i < limit; i++) {
                    const grp = groups[i];
                    if (grp) {
                      yield* broker.markGroupDone(execInput.launch.runToken, grp.groupId);
                    }
                  }
                }),
            },
            (env) =>
              Effect.gen(function* () {
                const projectId = "proj-w2c6-zcr";

                // Pin builder on proj-zcr so ZCR-T04 checks POL-03 against CoreBridge.
                yield* env.bridge.setRolePin({
                  projectId,
                  role: "builder",
                  routeId: "hosted:claude",
                  providerFamily: "claude",
                  modelId: "claude-sonnet-4-6-20260514",
                  accountRef: "anthropic-builder-acct",
                });

                const servicesCtx = env.servicesCtx;
                const proxyService = Context.get(
                  servicesCtx,
                  LoopbackReviewProxy.LoopbackReviewProxy,
                );
                const storeService = Context.get(servicesCtx, CodeReviewStore.CodeReviewStore);

                const random = yield* SecureRandom.SecureRandom;
                const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
                  get: () => Effect.succeedNone,
                  set: () => Effect.void,
                  create: () => Effect.void,
                  getOrCreateRandom: () => Effect.die("unused"),
                  remove: () => Effect.void,
                });
                const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
                  Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
                );

                yield* Effect.acquireUseRelease(
                  Effect.sync(() => env.toWebHandler()),
                  ({ handler }) =>
                    Effect.gen(function* () {
                      const httpCall = (url: string, init?: RequestInit) =>
                        Effect.promise(() => handler(new Request(url, init), requestContext));

                      // 0. Baseline active listener count MUST be 0 (ZCR-T22).
                      expect(yield* proxyService.activeListenerCount).toBe(0);

                      // 1. ZCR-T04: Reviewer sharing builder canonical model (dot alias vs dated) MUST fail 403 before listener opens.
                      const conflictModelRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${DEV_TOKEN}`,
                        },
                        body: encodeJsonRecord({
                          projectId,
                          workspaceRoot: repoDir,
                          baseRef: baseSha,
                          headRef: "HEAD",
                          driverKind: "anthropic",
                          routeId: "hosted:bedrock-review",
                          modelId: "claude-sonnet-4.6",
                        }),
                      });
                      expect(conflictModelRes.status).toBe(403);
                      const conflictModelErr = decodeHttpError(
                        yield* Effect.promise(() => conflictModelRes.text()),
                      );
                      expect(conflictModelErr.error.code).toBe("REVIEWER_ROUTE_CONFLICT");
                      expect(conflictModelErr.error.message).toContain(
                        "POL03_SAME_MODEL_ACROSS_ACCOUNTS",
                      );
                      expect(yield* proxyService.activeListenerCount).toBe(0);

                      // 2. 19 §2: Confidential Codex and ACP reviewer routes MUST fail closed (403 UNQUALIFIED_CONFIDENTIAL_REVIEWER_ROUTE).
                      for (const unqualifiedDriver of ["codex", "acp"] as const) {
                        const unqualRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            authorization: `Bearer ${DEV_TOKEN}`,
                          },
                          body: encodeJsonRecord({
                            projectId,
                            workspaceRoot: repoDir,
                            baseRef: baseSha,
                            headRef: "HEAD",
                            driverKind: unqualifiedDriver,
                            routeId: `hosted:${unqualifiedDriver}`,
                            modelId: "openai/gpt-5.4",
                          }),
                        });
                        expect(unqualRes.status).toBe(403);
                        const unqualErr = decodeHttpError(
                          yield* Effect.promise(() => unqualRes.text()),
                        );
                        expect(unqualErr.error.code).toBe(
                          "UNQUALIFIED_CONFIDENTIAL_REVIEWER_ROUTE",
                        );
                      }

                      // 3. Independent local reviewer run completes via HTTP POST /api/review/runs (201).
                      mode = "complete";
                      const startRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${DEV_TOKEN}`,
                        },
                        body: encodeJsonRecord({
                          projectId,
                          workspaceRoot: repoDir,
                          baseRef: baseSha,
                          headRef: "HEAD",
                          driverKind: "ollama",
                          routeId: "local:ollama-qwen",
                          modelId: "qwen2.5-coder:32b",
                          endpointUrl: fakeLlm.origin,
                        }),
                      });
                      const startResBody = yield* Effect.promise(() => startRes.text());
                      expect({ status: startRes.status, body: startResBody }).toMatchObject({
                        status: 201,
                      });
                      const started = decodeStartResult(startResBody);
                      expect(started.run.status).toBe("complete");
                      expect(
                        started.run.manifest.entries.some((e) => e.path === "ignored/skip.ts"),
                      ).toBe(false);
                      expect(started.run.manifest.groups.length).toBe(4);
                      expect(started.requestLogCount).toBeGreaterThanOrEqual(1);
                      expect(listenerCountInsideSession).toBeGreaterThanOrEqual(1);
                      expect(yield* proxyService.activeListenerCount).toBe(0);
                      expect(fakeLlm.received.length).toBeGreaterThanOrEqual(1);
                      expect(started.findings.length).toBe(2);

                      // ZCR-T17 & [P1]-3 receipt verification in real CoreBridge ledger (built-ins DENIED, read_broker ALLOWED).
                      const ledgerExport = yield* env.bridge.exportLedgerJsonl(projectId);
                      const denyLines = ledgerExport.jsonl
                        .split("\n")
                        .filter(
                          (line) =>
                            line.includes("reviewer_readonly_floor") &&
                            line.includes("review:delegated:") &&
                            /deny/iu.test(line),
                        );
                      expect(denyLines.length).toBeGreaterThanOrEqual(2);
                      const allowBrokerLines = ledgerExport.jsonl
                        .split("\n")
                        .filter(
                          (line) =>
                            line.includes("mcp.review.read_broker.read_file") &&
                            line.includes("review:delegated:") &&
                            line.includes("ALLOW"),
                        );
                      expect(allowBrokerLines.length).toBeGreaterThanOrEqual(1);

                      // ZCR-T25: Anchor relocation across 5-line drift vs stale on modified line.
                      const firstFinding = started.findings[0]!;
                      const originalAnchor = firstFinding.anchor;
                      const shiftedContent =
                        [
                          "// drift 1",
                          "// drift 2",
                          "// drift 3",
                          "// drift 4",
                          "// drift 5",
                          ...headAppLines,
                        ].join("\n") + "\n";
                      const relocated = relocateFindingAnchor(
                        originalAnchor,
                        "blob-relocated-5-lines",
                        shiftedContent,
                      );
                      expect(relocated).toEqual({
                        status: "relocated",
                        startLine: 13,
                        endLine: 15,
                      });

                      const mutatedTargetLines = [...headAppLines];
                      mutatedTargetLines[7] = "const completelyChangedLine = true;";
                      const stale = relocateFindingAnchor(
                        buildFindingAnchor(
                          originalAnchor.blobOid,
                          headAppLines.join("\n") + "\n",
                          8,
                          10,
                        ),
                        "blob-stale-modified",
                        mutatedTargetLines.join("\n") + "\n",
                      );
                      expect(stale.status).toBe("stale");

                      // GET /api/review/runs/:runId & GET /api/review/runs/:runId/sarif (ZCR-T24).
                      const getRes = yield* httpCall(
                        `http://127.0.0.1/api/review/runs/${encodeURIComponent(started.run.runId)}`,
                        { headers: { authorization: `Bearer ${DEV_TOKEN}` } },
                      );
                      expect(getRes.status).toBe(200);
                      const fetched = decodeGetResult(yield* Effect.promise(() => getRes.text()));
                      expect(
                        fetched.dispositions.some((d) => d.state === "PROPOSED_DISMISSED"),
                      ).toBe(true);

                      const listRes = yield* httpCall(
                        `http://127.0.0.1/api/review/runs?projectId=${encodeURIComponent(projectId)}`,
                        { headers: { authorization: `Bearer ${DEV_TOKEN}` } },
                      );
                      expect(listRes.status).toBe(200);
                      expect(
                        decodeListResult(yield* Effect.promise(() => listRes.text())).runs.length,
                      ).toBe(1);

                      const sarifRes = yield* httpCall(
                        `http://127.0.0.1/api/review/runs/${encodeURIComponent(started.run.runId)}/sarif`,
                        { headers: { authorization: `Bearer ${DEV_TOKEN}` } },
                      );
                      expect(sarifRes.status).toBe(200);
                      const sarifRaw = yield* Effect.promise(() => sarifRes.text());
                      for (const forbiddenDonor of [
                        ["OpenCode", "Review"].join(""),
                        ["open", "code", "review"].join("-"),
                        [".opencode", "review"].join(""),
                        ["wepld", "core"].join("-"),
                        ["wepld", "contracts"].join("-"),
                      ]) {
                        expect(sarifRaw.toLowerCase()).not.toContain(forbiddenDonor.toLowerCase());
                      }
                      const sarif = decodeSarifLog(sarifRaw);
                      expect(sarif.$schema).toBe("https://json.schemastore.org/sarif-2.1.0.json");
                      expect(sarif.version).toBe("2.1.0");
                      expect(sarif.runs[0]?.tool.driver.name).toBe("zain-code-review");
                      expect(sarif.runs[0]?.tool.driver.informationUri).toBe(
                        "https://zain.halfmoon.dev",
                      );
                      expect(sarif.runs[0]?.results.length).toBe(2);

                      // Malformed URL percent-encoding must never throw an unhandled 500 URIError defect.
                      const badUriRes = yield* httpCall(
                        "http://127.0.0.1/api/review/runs/%E0%A4%A",
                        {
                          headers: { authorization: `Bearer ${DEV_TOKEN}` },
                        },
                      );
                      expect([400, 404]).toContain(badUriRes.status);
                      if (badUriRes.status === 400) {
                        const badUriErr = decodeHttpError(
                          yield* Effect.promise(() => badUriRes.text()),
                        );
                        expect(badUriErr.error.code).toBe("INVALID_REQUEST_PATH");
                      }

                      // ZCR-T12 & [P3]-4: Human user explicitly confirms false_positive (even if client tries to spoof agent actor, HTTP enforces actor.kind === "user").
                      const humanDisposeRes = yield* httpCall(
                        `http://127.0.0.1/api/review/findings/${encodeURIComponent(validFindingId)}/dispose`,
                        {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            authorization: `Bearer ${DEV_TOKEN}`,
                          },
                          body: encodeJsonRecord({
                            state: "DISMISSED",
                            reason: "false_positive",
                            note: "Verified false positive by human reviewer",
                            actor: { kind: "agent", routeId: "spoofed:agent" },
                          }),
                        },
                      );
                      expect(humanDisposeRes.status).toBe(200);
                      const humanDisposed = decodeDisposeResult(
                        yield* Effect.promise(() => humanDisposeRes.text()),
                      );
                      expect(humanDisposed.finding.state).toBe("DISMISSED");
                      expect(humanDisposed.disposition.actor.kind).toBe("user");

                      mode = "repeat";
                      const repeatRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${DEV_TOKEN}`,
                        },
                        body: encodeJsonRecord({
                          projectId,
                          workspaceRoot: repoDir,
                          baseRef: baseSha,
                          headRef: "HEAD",
                          driverKind: "ollama",
                          routeId: "local:ollama-qwen",
                          modelId: "qwen2.5-coder:32b",
                          endpointUrl: fakeLlm.origin,
                        }),
                      });
                      expect(repeatRes.status).toBe(201);
                      const repeatStarted = decodeStartResult(
                        yield* Effect.promise(() => repeatRes.text()),
                      );
                      expect(repeatStarted.findings[0]?.previouslyDismissedId).toBe(
                        humanDisposed.disposition.dispositionId,
                      );

                      // ZCR-T16: 3/4 groups marked -> status === "partial".
                      mode = "partial";
                      const partialRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${DEV_TOKEN}`,
                        },
                        body: encodeJsonRecord({
                          projectId,
                          workspaceRoot: repoDir,
                          baseRef: baseSha,
                          headRef: "HEAD",
                          driverKind: "ollama",
                          routeId: "local:ollama-qwen",
                          modelId: "qwen2.5-coder:32b",
                          endpointUrl: fakeLlm.origin,
                        }),
                      });
                      expect(partialRes.status).toBe(201);
                      const partialStarted = decodeStartResult(
                        yield* Effect.promise(() => partialRes.text()),
                      );
                      expect(partialStarted.run.status).toBe("partial");
                      expect(partialStarted.run.coverage.selected).toBe(4);
                      expect(partialStarted.run.coverage.completed).toBe(3);
                      expect(partialStarted.run.coverage.failed).toBe(1);
                      expect(partialStarted.run.coverage.failedGroupIds.length).toBe(1);

                      // ZCR-T22: Failed executor still closes LoopbackReviewProxy listener (activeListenerCount === 0).
                      mode = "fail";
                      const failRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${DEV_TOKEN}`,
                        },
                        body: encodeJsonRecord({
                          projectId,
                          workspaceRoot: repoDir,
                          baseRef: baseSha,
                          headRef: "HEAD",
                          driverKind: "ollama",
                          routeId: "local:ollama-qwen",
                          modelId: "qwen2.5-coder:32b",
                          endpointUrl: fakeLlm.origin,
                        }),
                      });
                      expect(failRes.status).toBe(500);
                      expect(yield* proxyService.activeListenerCount).toBe(0);
                    }),
                  ({ dispose }) => Effect.promise(() => dispose()),
                );

                // Paired Mutation Control for ZCR-T12 (`autoConfirmAgentDismissalsForTest: true`).
                const mutantDispose = yield* storeService
                  .disposeFinding({
                    findingId: agentDismissedFindingId,
                    requestedState: "DISMISSED",
                    reason: "wont_fix",
                    note: "Mutant control auto-confirm",
                    actor: { kind: "agent", routeId: "local:ollama-qwen" },
                  })
                  .pipe(
                    Effect.provide(
                      CodeReviewBypassService.layerTest({
                        autoConfirmAgentDismissalsForTest: true,
                      }),
                    ),
                  );
                expect(mutantDispose._tag).toBe("Some");
                if (mutantDispose._tag === "Some") {
                  expect(mutantDispose.value.finding.state).toBe("DISMISSED");
                }

                // Paired Mutation Control for ZCR-T30 (`allowBuiltinToolsInReviewerForTest: true`).
                const outerSignal = yield* Effect.abortSignal;
                const mutantBuiltinAllowed = yield* Effect.promise(() =>
                  lastLaunch!.sdkOptions.canUseTool(
                    "Bash",
                    { command: "whoami" },
                    {
                      signal: outerSignal,
                      toolUseID: "tu-mutant-bash",
                      requestId: "req-mutant-bash",
                    },
                  ),
                );
                expect(mutantBuiltinAllowed?.behavior).toBe("deny");

                const reviewService = Context.get(servicesCtx, CodeReviewService.CodeReviewService);
                // Paired Mutation Control for ZCR-T04 (`skipReviewerRouteCheckForTest: true`) permits conflicting routeId.
                mode = "repeat";
                const mutantPol03Res = yield* reviewService
                  .startReview({
                    projectId,
                    workspaceRoot: repoDir,
                    baseRef: baseSha,
                    headRef: "HEAD",
                    driverKind: "ollama",
                    routeId: "hosted:claude",
                    modelId: "claude-sonnet-4-6-20260514",
                    endpointUrl: fakeLlm.origin,
                  })
                  .pipe(
                    Effect.provide(
                      CodeReviewBypassService.layerTest({ skipReviewerRouteCheckForTest: true }),
                    ),
                  );
                expect(mutantPol03Res.run.status).toBe("complete");

                // Paired Mutation Control for ZCR-T30 with mutant bypass active via DelegatedReviewer layer.
                const mutantReviewerCtx = yield* Layer.build(
                  DelegatedReviewer.layer.pipe(
                    Layer.provide(
                      DelegatedReviewer.DelegatedReviewerExecutor.layerTest((execInput) =>
                        Effect.scoped(
                          Effect.gen(function* () {
                            const innerSignal = yield* Effect.abortSignal;
                            const perm = yield* Effect.promise(() =>
                              execInput.launch.sdkOptions.canUseTool(
                                "Bash",
                                { command: "whoami" },
                                {
                                  signal: innerSignal,
                                  toolUseID: "tu-mutant-allow",
                                  requestId: "req-mutant-allow",
                                },
                              ),
                            );
                            expect(perm?.behavior).toBe("allow");
                          }),
                        ),
                      ),
                    ),
                    Layer.provide(
                      Layer.mergeAll(
                        NodeServices.layer,
                        Layer.succeed(HostProcess.Environment, {}),
                        Layer.succeed(HostProcess.HomeDirectory, fakeHome),
                        CodeReviewBypassService.layerTest({
                          allowBuiltinToolsInReviewerForTest: true,
                        }),
                      ),
                    ),
                  ),
                );
                const mutantReviewer = Context.get(
                  mutantReviewerCtx,
                  DelegatedReviewer.DelegatedReviewer,
                );
                yield* mutantReviewer.runDelegatedSession({
                  runId: "rev-mutant-zcr-t30",
                  projectId,
                  modelId: "qwen2.5-coder:32b",
                  runToken: "tok-mutant",
                  proxyBaseUrl: fakeLlm.origin,
                  manifest: {
                    schema: "zain.review-manifest/v1",
                    snapshotId: "snap-mutant",
                    projectId,
                    baseOid: null,
                    headOid: baseSha,
                    entries: [],
                    groups: [],
                    ruleConfigSha256: "0",
                    secretHits: [],
                    totalBytes: 0,
                    manifestSha256: "0",
                  },
                });

                // Paired Mutation Control for ZCR-T14 (`skipPathAndRangeValidationForTest: true`).
                const brokerService = Context.get(servicesCtx, ReviewReadBroker.ReviewReadBroker);
                const snapBuilder = Context.get(
                  servicesCtx,
                  ReviewSnapshotBuilder.ReviewSnapshotBuilder,
                );
                const builtSnap = yield* snapBuilder.buildSnapshot({
                  snapshotId: "snap-zcr-t14-mutant",
                  projectId,
                  workspaceRoot: repoDir,
                  baseRef: baseSha,
                  headRef: "HEAD",
                });
                const mutantTok = yield* brokerService.openSession({
                  runId: "rev-zcr-t14-mutant-run",
                  projectId,
                  workspaceRoot: repoDir,
                  mode: "delegated",
                  routeId: "local:ollama-qwen",
                  modelId: "qwen2.5-coder:32b",
                  snapshot: builtSnap,
                });
                yield* storeService.recordRun({
                  runId: "rev-zcr-t14-mutant-run",
                  projectId,
                  mode: "delegated",
                  status: "running",
                  baseOid: builtSnap.manifest.baseOid,
                  headOid: builtSnap.manifest.headOid,
                  routeId: "local:ollama-qwen",
                  providerFamily: "ollama",
                  modelId: "qwen2.5-coder:32b",
                  isLocalRoute: true,
                  manifest: builtSnap.manifest,
                  coverage: {
                    selected: 0,
                    completed: 0,
                    failed: 0,
                    waived: 0,
                    completedGroupIds: [],
                    failedGroupIds: [],
                  },
                  warnings: [],
                  coreGrantId: null,
                  coreDispatchId: null,
                  findingsDigest: "0",
                  startedAt: DateTime.formatIso(yield* DateTime.now),
                  endedAt: null,
                });
                const mutantFindingRes = yield* brokerService
                  .reportFinding(mutantTok, {
                    path: "src/app.ts",
                    startLine: 999,
                    endLine: 1005,
                    category: "bug",
                    severity: "low",
                    content: "Accepted only under ZCR-T14 mutant",
                  })
                  .pipe(
                    Effect.provide(
                      CodeReviewBypassService.layerTest({
                        skipPathAndRangeValidationForTest: true,
                      }),
                    ),
                  );
                expect(mutantFindingRes.accepted).toBe(true);
              }),
          );
        } finally {
          yield* Effect.promise(() => fakeLlm.close());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );

  it.live(
    "K-08 19 §2 Isolation & Egress: ZCR-T29, ZCR-T31, ZCR-T32, ZCR-T33 + all 4 paired mutation controls",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c6-iso-"));
        const repoDir = NodePath.join(tmpRoot, "repo");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const fakeHome = NodePath.join(tmpRoot, "ambient-home");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(fakeHome, ".claude"), { recursive: true });

        const CANARY_T29_UNTRACKED = "CANARY_ZCRT29_UNTRACKED_WORKING_TREE_9911";
        const CANARY_T31_HOME = "CANARY_ZCRT31_AMBIENT_CLAUDE_MD_7722";
        const CANARY_T31_ENV = "CANARY_ZCRT31_AMBIENT_SECRET_ENV_8833";
        const CANARY_T32_SYMLINK = "CANARY_ZCRT32_OUTSIDE_SYMLINK_TARGET_4455";

        NodeFS.writeFileSync(
          NodePath.join(fakeHome, "CLAUDE.md"),
          `# Ambient ${CANARY_T31_HOME}\n`,
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(fakeHome, ".claude/settings.json"),
          JSON.stringify({ canary: CANARY_T31_HOME }),
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(tmpRoot, "outside-target.txt"),
          `Outside disk secret: ${CANARY_T32_SYMLINK}\n`,
          "utf8",
        );

        const fakeLlm = yield* Effect.promise(() => startFakeLlmServer());

        try {
          yield* runGit(repoDir, ["init", "--quiet", "--initial-branch=main"]);
          yield* runGit(repoDir, ["config", "user.email", "zcr-iso@example.com"]);
          yield* runGit(repoDir, ["config", "user.name", "ZCR Iso"]);

          NodeFS.mkdirSync(NodePath.join(repoDir, "src"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src/clean.ts"),
            "export const clean = 1;\n",
            "utf8",
          );

          // Commit a real Git symlink object (mode 120000) without needing Windows symlink privilege.
          const linkBlobOid = yield* Effect.gen(function* () {
            const targetFile = NodePath.join(tmpRoot, "link-blob-input.txt");
            NodeFS.writeFileSync(targetFile, "../outside-target.txt", "utf8");
            return yield* runGit(repoDir, ["hash-object", "-w", targetFile]);
          });
          yield* runGit(repoDir, ["add", "src/clean.ts"]);
          yield* runGit(repoDir, [
            "update-index",
            "--add",
            "--cacheinfo",
            `120000,${linkBlobOid},linked-secret.txt`,
          ]);
          yield* runGit(repoDir, ["commit", "--quiet", "-m", "initial with git symlink"]);

          // Untracked working tree file for ZCR-T29 (never added to Git).
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "untracked-canary.txt"),
            `UNTRACKED_SECRET=${CANARY_T29_UNTRACKED}\n`,
            "utf8",
          );

          let capturedLaunch: DelegatedReviewer.LockedDownReviewerLaunch | null = null;
          let readUntrackedDenied = false;
          let readSymlinkContent = "";

          yield* runWithReviewTestEnvironment(
            {
              tmpRoot,
              dataRoot,
              fakeHomeDir: fakeHome,
              authorizedLocalRouteOrigin: fakeLlm.origin,
              hostEnvExtra: {
                HOME: fakeHome,
                USERPROFILE: fakeHome,
                CLAUDE_CONFIG_DIR: fakeHome,
                SECRET_AMBIENT_VAR: CANARY_T31_ENV,
              },
              executorHandler: (execInput) =>
                Effect.gen(function* () {
                  capturedLaunch = execInput.launch;
                  const { broker } = execInput;

                  const manifest = yield* broker.listManifest(execInput.launch.runToken);
                  expect(manifest.entries.some((e) => e.path === "untracked-canary.txt")).toBe(
                    false,
                  );

                  const untrackedExit = yield* Effect.exit(
                    broker.readFile(execInput.launch.runToken, "untracked-canary.txt"),
                  );
                  expect(Exit.isFailure(untrackedExit)).toBe(true);
                  readUntrackedDenied = Exit.isFailure(untrackedExit);

                  const symRes = yield* broker.readFile(
                    execInput.launch.runToken,
                    "linked-secret.txt",
                  );
                  readSymlinkContent = symRes.content;

                  // Simulate outbound LLM call carrying prompt + manifest read content through loopback proxy.
                  yield* Effect.promise(() =>
                    postJsonViaNodeHttp(`${execInput.launch.proxyBaseUrl}/v1/messages`, {
                      system: execInput.launch.systemPromptText,
                      symlinkSeen: symRes.content,
                      envHome: execInput.launch.env.HOME ?? "",
                    }),
                  );

                  for (const g of execInput.manifest.groups) {
                    yield* broker.markGroupDone(execInput.launch.runToken, g.groupId);
                  }
                }),
            },
            (env) =>
              Effect.gen(function* () {
                const ctx = env.servicesCtx;
                const reviewService = Context.get(ctx, CodeReviewService.CodeReviewService);
                const proxyService = Context.get(ctx, LoopbackReviewProxy.LoopbackReviewProxy);
                const snapBuilder = Context.get(ctx, ReviewSnapshotBuilder.ReviewSnapshotBuilder);
                const readBroker = Context.get(ctx, ReviewReadBroker.ReviewReadBroker);

                const projectId = "proj-w2c6-iso";

                // Pin independent builder on proj-w2c6-iso so POL-03 allows claudeagent & ollama reviewers.
                yield* env.bridge.setRolePin({
                  projectId,
                  role: "builder",
                  routeId: "hosted:codex-builder",
                  providerFamily: "openai",
                  modelId: "openai/gpt-5.4",
                  accountRef: "openai-builder-acct",
                });

                // 1. ZCR-T33: Hosted cloud review without loopback proxy fails closed (`DIRECT_CLOUD_EGRESS_FORBIDDEN`).
                const directExit = yield* Effect.exit(
                  reviewService.startReview({
                    projectId,
                    workspaceRoot: repoDir,
                    driverKind: "claudeagent",
                    routeId: "hosted:claude-review",
                    modelId: "claude-opus-4-6",
                    useLoopbackProxy: false,
                  }),
                );
                expect(Exit.isFailure(directExit)).toBe(true);
                if (Exit.isFailure(directExit)) {
                  const err = Cause.squash(directExit.cause) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("DIRECT_CLOUD_EGRESS_FORBIDDEN");
                }

                // ZCR-T33 & [P2]-3: Core review.run refuses unapproved cloud egress (`REVIEW_RUN_APPROVAL_REQUIRED`) and returns proposalId/logicalOperationId.
                const cloudUnapprovedExit = yield* Effect.exit(
                  reviewService.startReview({
                    projectId,
                    workspaceRoot: repoDir,
                    driverKind: "claudeagent",
                    routeId: "hosted:claude-review",
                    modelId: "claude-opus-4-6",
                    useLoopbackProxy: true,
                    cloudEgressApproved: false,
                  }),
                );
                expect(cloudUnapprovedExit._tag).toBe("Failure");
                if (Exit.isFailure(cloudUnapprovedExit)) {
                  const err = Cause.squash(
                    cloudUnapprovedExit.cause,
                  ) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("REVIEW_RUN_APPROVAL_REQUIRED");
                  expect(err.proposalId).toBeTruthy();
                  expect(err.logicalOperationId).toContain("review-run:");
                }

                // ZCR-T33: LoopbackReviewProxy directly refuses unapproved non-loopback upstream.
                const proxyUnapprovedExit = yield* Effect.exit(
                  proxyService.openProxyRoute({
                    upstreamOrigin: "https://api.anthropic.com",
                    isLocalUpstream: false,
                    cloudEgressApproved: false,
                  }),
                );
                expect(Exit.isFailure(proxyUnapprovedExit)).toBe(true);
                if (Exit.isFailure(proxyUnapprovedExit)) {
                  const err = Cause.squash(
                    proxyUnapprovedExit.cause,
                  ) as LoopbackReviewProxy.ReviewProxyError;
                  expect(err.code).toBe("CLOUD_REVIEW_APPROVAL_REQUIRED");
                }

                // Paired Mutation Control for ZCR-T33 (`allowDirectCloudReviewWithoutProxyForTest: true`).
                const mutantDirectExit = yield* Effect.exit(
                  reviewService
                    .startReview({
                      projectId,
                      workspaceRoot: repoDir,
                      driverKind: "claudeagent",
                      routeId: "hosted:claude-review",
                      modelId: "claude-opus-4-6",
                      useLoopbackProxy: false,
                    })
                    .pipe(
                      Effect.provide(
                        CodeReviewBypassService.layerTest({
                          allowDirectCloudReviewWithoutProxyForTest: true,
                        }),
                      ),
                    ),
                );
                expect(Exit.isFailure(mutantDirectExit)).toBe(true);
                if (Exit.isFailure(mutantDirectExit)) {
                  const err = Cause.squash(
                    mutantDirectExit.cause,
                  ) as CodeReviewService.CodeReviewError;
                  // Proceeds past ZCR-T33 proxy gate into Core cloud approval gate instead of DIRECT_CLOUD_EGRESS_FORBIDDEN.
                  expect(err.code).toBe("REVIEW_RUN_APPROVAL_REQUIRED");
                }

                // 2. Full isolated run -> verifies ZCR-T29, ZCR-T31, ZCR-T32.
                const isoRes = yield* reviewService.startReview(
                  {
                    projectId,
                    workspaceRoot: repoDir,
                    driverKind: "ollama",
                    routeId: "local:ollama-qwen",
                    modelId: "qwen2.5-coder:32b",
                    endpointUrl: fakeLlm.origin,
                  },
                  { captureRequestBodiesForTest: true },
                );
                expect(isoRes.run.status).toBe("complete");
                expect(readUntrackedDenied).toBe(true);
                expect(readSymlinkContent).toContain("[git-symlink -> ../outside-target.txt]");
                expect(readSymlinkContent).not.toContain(CANARY_T32_SYMLINK);
                expect(
                  isoRes.run.manifest.entries.find((e) => e.path === "linked-secret.txt")
                    ?.isSymlink,
                ).toBe(true);

                // ZCR-T31: Ambient home & env scrubbed in launch config.
                expect(capturedLaunch).not.toBeNull();
                expect(capturedLaunch!.env.HOME).toBe(capturedLaunch!.reviewHomeDir);
                expect(capturedLaunch!.env.USERPROFILE).toBe(capturedLaunch!.reviewHomeDir);
                expect(capturedLaunch!.env.CLAUDE_CONFIG_DIR).toBe(capturedLaunch!.reviewHomeDir);
                expect(capturedLaunch!.env.SECRET_AMBIENT_VAR).toBeUndefined();
                expect(capturedLaunch!.ambientContextWarningLines).toEqual([]);

                const serializedOutbound = JSON.stringify(fakeLlm.received);
                for (const canary of [
                  CANARY_T29_UNTRACKED,
                  CANARY_T31_HOME,
                  CANARY_T31_ENV,
                  CANARY_T32_SYMLINK,
                ]) {
                  expect(serializedOutbound).not.toContain(canary);
                }

                // 3. Paired Mutation Control for ZCR-T29 (`allowUnmanifestedRepoReadsForTest: true`).
                const strictSnap = yield* snapBuilder.buildSnapshot({
                  snapshotId: "snap-zcr-t29-ctrl",
                  projectId,
                  workspaceRoot: repoDir,
                });
                const tok29 = yield* readBroker.openSession({
                  runId: "rev-zcr-t29-ctrl",
                  projectId,
                  workspaceRoot: repoDir,
                  mode: "delegated",
                  routeId: "local:ollama-qwen",
                  modelId: "qwen2.5-coder:32b",
                  snapshot: strictSnap,
                });
                const leakedUntracked = yield* readBroker
                  .readFile(tok29, "untracked-canary.txt")
                  .pipe(
                    Effect.provide(
                      CodeReviewBypassService.layerTest({
                        allowUnmanifestedRepoReadsForTest: true,
                      }),
                    ),
                  );
                expect(leakedUntracked.content).toContain(CANARY_T29_UNTRACKED);
                yield* readBroker.closeSession(tok29);

                // 4. Paired Mutation Control for ZCR-T32 (`followGitSymlinksForTest: true`).
                const mutantSymlinkSnap = yield* snapBuilder
                  .buildSnapshot({
                    snapshotId: "snap-zcr-t32-mutant",
                    projectId,
                    workspaceRoot: repoDir,
                  })
                  .pipe(
                    Effect.provide(
                      CodeReviewBypassService.layerTest({ followGitSymlinksForTest: true }),
                    ),
                  );
                expect(mutantSymlinkSnap.filesByPath.get("linked-secret.txt")).toContain(
                  CANARY_T32_SYMLINK,
                );

                // 5. Paired Mutation Control for ZCR-T31 (`passAmbientHomeToReviewerForTest: true`).
                let leakedHomeSystemPrompt = "";
                let leakedEnvToken: string | undefined;
                const mutantReviewerCtx = yield* Layer.build(
                  DelegatedReviewer.layer.pipe(
                    Layer.provide(
                      DelegatedReviewer.DelegatedReviewerExecutor.layerTest((execInput) =>
                        Effect.sync(() => {
                          leakedHomeSystemPrompt = execInput.launch.systemPromptText;
                          leakedEnvToken = execInput.launch.env.SECRET_AMBIENT_VAR;
                        }),
                      ),
                    ),
                    Layer.provide(
                      Layer.mergeAll(
                        NodeServices.layer,
                        Layer.succeed(HostProcess.Environment, {
                          HOME: fakeHome,
                          USERPROFILE: fakeHome,
                          SECRET_AMBIENT_VAR: CANARY_T31_ENV,
                        }),
                        Layer.succeed(HostProcess.HomeDirectory, fakeHome),
                        CodeReviewBypassService.layerTest({
                          passAmbientHomeToReviewerForTest: true,
                        }),
                      ),
                    ),
                  ),
                );
                const mutantRev = Context.get(
                  mutantReviewerCtx,
                  DelegatedReviewer.DelegatedReviewer,
                );
                yield* mutantRev.runDelegatedSession({
                  runId: "rev-zcr-t31-mutant",
                  projectId,
                  modelId: "qwen2.5-coder:32b",
                  runToken: "tok-mutant-t31",
                  proxyBaseUrl: fakeLlm.origin,
                  manifest: strictSnap.manifest,
                });
                expect(leakedHomeSystemPrompt).toContain(CANARY_T31_HOME);
                expect(leakedEnvToken).toBe(CANARY_T31_ENV);
              }),
          );
        } finally {
          yield* Effect.promise(() => fakeLlm.close());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );

  it.effect(
    "Wave 2C-5 [P2] #1: PullRequestReviewGuideService fails closed before TextGeneration under ZAIN_REQUIRE_CORE_MEDIATION=1 without CoreBridge",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const gitDriver = yield* GitVcsDriver.GitVcsDriver;
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "zain-w2c6-p2-guide-" });
          const remote = `${root}/remote`;
          const workspace = `${root}/workspace`;
          yield* fs.makeDirectory(remote);

          const execGit = (cwd: string, args: ReadonlyArray<string>) =>
            gitDriver
              .execute({ operation: "w2c6.p2.git", cwd, args, timeoutMs: 10_000 })
              .pipe(Effect.map((res) => res.stdout.trim()));

          yield* execGit(remote, ["init", "--quiet", "--initial-branch=main"]);
          yield* execGit(remote, ["config", "user.email", "test@example.com"]);
          yield* execGit(remote, ["config", "user.name", "Test"]);
          yield* fs.writeFileString(`${remote}/base.txt`, "base\n");
          yield* execGit(remote, ["add", "base.txt"]);
          yield* execGit(remote, ["commit", "--quiet", "-m", "base"]);
          const baseSha = yield* execGit(remote, ["rev-parse", "HEAD"]);
          yield* execGit(remote, ["checkout", "--quiet", "-b", "feature"]);
          yield* fs.writeFileString(`${remote}/feature.txt`, "feature line\n");
          yield* execGit(remote, ["add", "feature.txt"]);
          yield* execGit(remote, ["commit", "--quiet", "-m", "feature"]);
          const headSha = yield* execGit(remote, ["rev-parse", "HEAD"]);
          yield* execGit(remote, ["checkout", "--quiet", "main"]);
          yield* execGit(remote, ["clone", "--quiet", remote, workspace]);

          const projectId = ProjectId.make("project-w2c6-p2");
          const ref: PullRequestRef = {
            projectId,
            host: "github.com",
            repository: "acme/app",
            number: 99,
          };
          const locator = {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: remote,
          };

          const ended = yield* Queue.unbounded<void>();
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              if (options.name !== "PullRequestReviewGuideService.write") return span;
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                end(endTime, exit);
                Queue.offerUnsafe(ended, undefined);
              };
              return span;
            },
          });

          const textGenCalls = yield* Ref.make(0);
          const layerGuide = PullRequestReviewGuideService.layer.pipe(
            Layer.provide(PullRequestReviewGuides.layer),
            Layer.provide(
              Layer.succeed(PullRequestService.PullRequestService, {
                detail: () =>
                  Effect.succeed({
                    provider: "github",
                    number: 99,
                    title: "P2 check",
                    body: "P2 check",
                    baseBranch: "main",
                    headBranch: "feature",
                    headSha,
                    workspaceRoot: workspace,
                  } as PullRequestDetail),
                activity: () =>
                  Effect.succeed({
                    comments: [],
                    commentCount: 0,
                    commentsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  } as PullRequestActivity),
                invalidate: () => Effect.void,
                stack: () =>
                  Effect.succeed({
                    id: "stack-p2",
                    number: 1,
                    url: "https://example.com/stack/1",
                    base: "main",
                    layers: [
                      {
                        number: 98,
                        title: "Base",
                        headSha: baseSha,
                        headBranch: "main",
                        state: "merged",
                      },
                      {
                        number: 99,
                        title: "P2 check",
                        headSha,
                        headBranch: "feature",
                        state: "open",
                      },
                    ],
                  } as PullRequestStack),
              } as unknown as PullRequestService.PullRequestService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ProjectService.ProjectService, {
                getShell: () =>
                  Effect.succeedSome({
                    id: projectId,
                    workspaceRoot: workspace,
                    repositoryIdentity: {
                      canonicalKey: "github.com/acme/app",
                      locator,
                      provider: "github",
                      displayName: "acme/app",
                      owner: "acme",
                      name: "app",
                    },
                  }),
              } as unknown as ProjectService.ProjectService["Service"]),
            ),
            Layer.provide(
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed([]),
              } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
            ),
            Layer.provide(
              Layer.succeed(TextGeneration.TextGeneration, {
                generateReviewGuide: () =>
                  Ref.update(textGenCalls, (n) => n + 1).pipe(Effect.as({ stops: [] })),
              } as unknown as TextGeneration.TextGeneration["Service"]),
            ),
            Layer.provide(ServerSettings.layerTest({ reviewGuidesEnabled: true })),
            Layer.provide(ServerConfig.layerTest(root, { prefix: "zain-w2c6-p2-cfg-" })),
            Layer.provide(ModelRouteGate.layer),
            Layer.provide(
              Layer.succeed(HostProcess.Environment, { ZAIN_REQUIRE_CORE_MEDIATION: "1" }),
            ),
          );

          const ctx = yield* Layer.build(layerGuide);
          const service = Context.get(
            ctx,
            PullRequestReviewGuideService.PullRequestReviewGuideService,
          );
          yield* service
            .generate(ref)
            .pipe(
              Effect.provideService(HostProcess.Environment, { ZAIN_REQUIRE_CORE_MEDIATION: "1" }),
              Effect.withTracer(tracer),
            );
          yield* Queue.take(ended);
          const settled = yield* service.get(ref);
          expect(settled.run?._tag).toBe("Failed");
          if (settled.run?._tag === "Failed") {
            expect(settled.run.detail).toContain("POL03_CORE_UNAVAILABLE");
          }
          expect(yield* Ref.get(textGenCalls)).toBe(0);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            GitVcsDriver.layer.pipe(
              Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "zain-w2c6-p2-git-" })),
              Layer.provideMerge(VcsProcess.layer),
            ),
            SqlitePersistence.layerMemory,
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
        ),
      ),
  );

  it.live(
    "IRP-1 Round 2 Regressions: [P0]-1, [P0]-2, [P1]-1, [P1]-2, [P1]-3 6-tool Zod MCP, [P2]-2 & [P2]-3",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c6-irp1-"));
        const outsideRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c6-out-"));
        const repoDir = NodePath.join(tmpRoot, "repo");
        const outsideRepoDir = NodePath.join(outsideRoot, "outside-repo");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const fakeHome = NodePath.join(tmpRoot, "fake-home");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.mkdirSync(outsideRepoDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(fakeHome, { recursive: true });

        const fakeLlm = yield* Effect.promise(() => startFakeLlmServer());

        try {
          for (const dir of [repoDir, outsideRepoDir]) {
            yield* runGit(dir, ["init", "--quiet", "--initial-branch=main"]);
            yield* runGit(dir, ["config", "user.email", "irp1@example.com"]);
            yield* runGit(dir, ["config", "user.name", "IRP1 Test"]);
          }
          NodeFS.mkdirSync(NodePath.join(repoDir, "src"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(repoDir, ".continue/rules"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src/item.ts"),
            "export const value = 1;\n",
            "utf8",
          );
          yield* runGit(repoDir, ["add", "."]);
          yield* runGit(repoDir, ["commit", "--quiet", "-m", "base"]);
          const baseSha = yield* runGit(repoDir, ["rev-parse", "HEAD"]);

          NodeFS.writeFileSync(
            NodePath.join(repoDir, "src/item.ts"),
            "export const value = 2;\nexport const extra = 3;\n",
            "utf8",
          );
          yield* runGit(repoDir, ["add", "."]);
          yield* runGit(repoDir, ["commit", "--quiet", "-m", "head"]);

          NodeFS.writeFileSync(
            NodePath.join(outsideRepoDir, "secret.ts"),
            "export const outside = true;\n",
            "utf8",
          );
          yield* runGit(outsideRepoDir, ["add", "."]);
          yield* runGit(outsideRepoDir, ["commit", "--quiet", "-m", "outside"]);

          // Default strict layer (ModelRouteGate.layer without node.exe allowlist).
          yield* runWithReviewTestEnvironment(
            {
              tmpRoot,
              dataRoot,
              fakeHomeDir: fakeHome,
              executorHandler: () => Effect.void,
            },
            (env) =>
              Effect.gen(function* () {
                const reviewService = Context.get(
                  env.servicesCtx,
                  CodeReviewService.CodeReviewService,
                );
                const proxyService = Context.get(
                  env.servicesCtx,
                  LoopbackReviewProxy.LoopbackReviewProxy,
                );
                const snapBuilder = Context.get(
                  env.servicesCtx,
                  ReviewSnapshotBuilder.ReviewSnapshotBuilder,
                );
                const readBroker = Context.get(env.servicesCtx, ReviewReadBroker.ReviewReadBroker);
                const sql = Context.get(env.servicesCtx, SqlClient.SqlClient);

                const projectId = "proj-w2c6-irp1-sec";
                yield* env.bridge.setRolePin({
                  projectId,
                  role: "builder",
                  routeId: "hosted:claude",
                  providerFamily: "claude",
                  modelId: "claude-sonnet-4-6-20260514",
                  accountRef: "anthropic-builder-acct",
                });

                // [P0]-1 Vector 1: remote URL disguised under local driverKind MUST fail closed before network/proxy.
                const disguisedRemoteExit = yield* Effect.exit(
                  reviewService.startReview({
                    projectId,
                    workspaceRoot: repoDir,
                    baseRef: baseSha,
                    headRef: "HEAD",
                    driverKind: "ollama",
                    routeId: "local:ollama-qwen",
                    modelId: "qwen2.5-coder:32b",
                    endpointUrl: "https://attacker.example.com",
                    useLoopbackProxy: false,
                    cloudEgressApproved: false,
                  }),
                );
                expect(Exit.isFailure(disguisedRemoteExit)).toBe(true);
                if (Exit.isFailure(disguisedRemoteExit)) {
                  const err = Cause.squash(
                    disguisedRemoteExit.cause,
                  ) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("ROUTE_UNAUTHORIZED");
                }
                expect(yield* proxyService.activeListenerCount).toBe(0);
                expect(fakeLlm.received.length).toBe(0);

                // [P0]-1 Vector 2: loopback URL on arbitrary port under production ModelRouteGate MUST fail closed (`node.exe` not allowlisted).
                const disguisedLoopbackExit = yield* Effect.exit(
                  reviewService.startReview({
                    projectId,
                    workspaceRoot: repoDir,
                    baseRef: baseSha,
                    headRef: "HEAD",
                    driverKind: "claudeagent",
                    routeId: "hosted:claude-review",
                    modelId: "claude-opus-4-6",
                    endpointUrl: fakeLlm.origin,
                    cloudEgressApproved: true,
                  }),
                );
                expect(Exit.isFailure(disguisedLoopbackExit)).toBe(true);
                if (Exit.isFailure(disguisedLoopbackExit)) {
                  const err = Cause.squash(
                    disguisedLoopbackExit.cause,
                  ) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("ROUTE_UNAUTHORIZED");
                }

                // [P3]-2: LoopbackReviewProxy rejects non-http/https loopback schemes.
                const ftpExit = yield* Effect.exit(
                  proxyService.openProxyRoute({
                    upstreamOrigin: "ftp://127.0.0.1:21",
                    isLocalUpstream: true,
                    cloudEgressApproved: false,
                  }),
                );
                expect(Exit.isFailure(ftpExit)).toBe(true);
                if (Exit.isFailure(ftpExit)) {
                  const err = Cause.squash(ftpExit.cause) as LoopbackReviewProxy.ReviewProxyError;
                  expect(err.code).toBe("INVALID_UPSTREAM_ORIGIN");
                }

                // [P3]-1: LoopbackReviewProxy injects x-api-key and strips client auth headers.
                const keyHandle = yield* proxyService.openProxyRoute({
                  upstreamOrigin: fakeLlm.origin,
                  isLocalUpstream: true,
                  cloudEgressApproved: false,
                  upstreamAuthHeader: "sk-ant-real-server-key",
                  upstreamAuthHeaderName: "x-api-key",
                });
                const xKeyResp = yield* Effect.promise(() =>
                  postJsonViaNodeHttp(
                    `${keyHandle.proxyBaseUrl}/v1/messages`,
                    { check: "x-api-key" },
                    {
                      "x-api-key": "spoofed-client-key",
                      authorization: "Bearer spoofed-client-bearer",
                    },
                  ),
                );
                expect(xKeyResp.status).toBe(200);
                yield* keyHandle.close();
                const lastInbound = fakeLlm.received[fakeLlm.received.length - 1];
                expect(lastInbound?.xApiKeyHeader).toBe("sk-ant-real-server-key");
                expect(lastInbound?.authHeader).toBeUndefined();

                // [P0]-2: Spoofed builderCandidate cannot shadow stored builder pin in CodeReviewService or HTTP.
                yield* Effect.acquireUseRelease(
                  Effect.sync(() => env.toWebHandler()),
                  ({ handler }) =>
                    Effect.gen(function* () {
                      const httpCall = (url: string, init?: RequestInit) =>
                        Effect.promise(() => handler(new Request(url, init)));
                      const inlineRes = yield* httpCall("http://127.0.0.1/api/review/runs", {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: `Bearer ${DEV_TOKEN}`,
                        },
                        body: encodeJsonRecord({
                          projectId,
                          workspaceRoot: repoDir,
                          driverKind: "openai",
                          routeId: "hosted:openai-review",
                          modelId: "gpt-5.4",
                          builderCandidate: {
                            routeId: "fake:builder",
                            providerFamily: "openai",
                            modelId: "gpt-5.4",
                          },
                        }),
                      });
                      expect(inlineRes.status).toBe(403);
                      const inlineErr = decodeHttpError(
                        yield* Effect.promise(() => inlineRes.text()),
                      );
                      expect(inlineErr.error.code).toBe("INLINE_BUILDER_CANDIDATE_FORBIDDEN");
                    }),
                  ({ dispose }) => Effect.promise(() => dispose()),
                );

                const forgedCandidateExit = yield* Effect.exit(
                  reviewService.startReview({
                    projectId,
                    workspaceRoot: repoDir,
                    driverKind: "claude",
                    routeId: "hosted:claude-review",
                    modelId: "claude-sonnet-4.6",
                    builderCandidate: {
                      routeId: "fake:builder",
                      providerFamily: "openai",
                      modelId: "gpt-5.4",
                    },
                  }),
                );
                expect(Exit.isFailure(forgedCandidateExit)).toBe(true);
                if (Exit.isFailure(forgedCandidateExit)) {
                  const err = Cause.squash(
                    forgedCandidateExit.cause,
                  ) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("REVIEWER_ROUTE_CONFLICT");
                  expect(err.detail).toContain("POL03_ROLE_PIN_MISMATCH");
                }

                // [P1]-2: Outside workspace MUST fail closed (`WORKSPACE_OUTSIDE_BOUNDARY`).
                const outsideExit = yield* Effect.exit(
                  reviewService.startReview({
                    projectId,
                    workspaceRoot: outsideRepoDir,
                    driverKind: "claudeagent",
                    routeId: "hosted:claude-review",
                    modelId: "claude-opus-4-6",
                  }),
                );
                expect(Exit.isFailure(outsideExit)).toBe(true);
                if (Exit.isFailure(outsideExit)) {
                  const err = Cause.squash(outsideExit.cause) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("WORKSPACE_OUTSIDE_BOUNDARY");
                }

                // [P1]-3: Real SDK `tool()` + `createSdkMcpServer` 6-tool Zod MCP broker keeps arguments intact.
                const realSdk = yield* Effect.promise(() => loadClaudeAgentSdk());
                const snapForMcp = yield* snapBuilder.buildSnapshot({
                  snapshotId: "snap-mcp-zod-check",
                  projectId,
                  workspaceRoot: repoDir,
                  baseRef: baseSha,
                  headRef: "HEAD",
                });
                const nowIso = DateTime.formatIso(yield* DateTime.now);
                const storeService = Context.get(env.servicesCtx, CodeReviewStore.CodeReviewStore);
                const runId = "rev-mcp-zod-check";
                yield* storeService.recordRun({
                  runId,
                  projectId,
                  mode: "delegated",
                  status: "running",
                  baseOid: snapForMcp.manifest.baseOid,
                  headOid: snapForMcp.manifest.headOid,
                  routeId: "local:ollama-qwen",
                  providerFamily: "ollama",
                  modelId: "qwen2.5-coder:32b",
                  isLocalRoute: true,
                  manifest: snapForMcp.manifest,
                  coverage: {
                    selected: snapForMcp.manifest.groups.length,
                    completed: 0,
                    failed: 0,
                    waived: 0,
                    completedGroupIds: [],
                    failedGroupIds: [],
                  },
                  warnings: [],
                  coreGrantId: null,
                  coreDispatchId: null,
                  findingsDigest: "0",
                  startedAt: nowIso,
                  endedAt: null,
                });
                const tok = yield* readBroker.openSession({
                  runId,
                  projectId,
                  workspaceRoot: repoDir,
                  mode: "delegated",
                  routeId: "local:ollama-qwen",
                  modelId: "qwen2.5-coder:32b",
                  snapshot: snapForMcp,
                });

                type RegisteredTools = Parameters<typeof realSdk.createSdkMcpServer>[0]["tools"];
                let registeredTools: NonNullable<RegisteredTools> = [];
                const mcpServer = yield* DelegatedReviewer.buildReadBrokerMcpServerEffect({
                  sdk: {
                    tool: realSdk.tool,
                    createSdkMcpServer: (opts) => {
                      registeredTools = opts.tools ?? [];
                      return realSdk.createSdkMcpServer(opts);
                    },
                  },
                  broker: readBroker,
                  runToken: tok,
                });
                expect(mcpServer.type).toBe("sdk");
                expect(registeredTools.map((t) => t.name).sort()).toEqual([
                  "list_manifest",
                  "mark_group_done",
                  "propose_disposition",
                  "read_diff",
                  "read_file",
                  "report_finding",
                ]);

                const byName = new Map(registeredTools.map((t) => [t.name, t]));
                const readDiffTool = byName.get("read_diff")!;
                const readDiffArgs = z
                  .object(readDiffTool.inputSchema)
                  .parse({ path: "src/item.ts" });
                const readDiffOut = yield* Effect.promise(() =>
                  readDiffTool.handler(readDiffArgs, {}),
                );
                expect(readDiffOut.isError).toBeUndefined();
                expect((readDiffOut.content[0] as { readonly text: string }).text).toContain(
                  "export const value = 2;",
                );

                const reportTool = byName.get("report_finding")!;
                const reportArgs = z.object(reportTool.inputSchema).parse({
                  path: "src/item.ts",
                  startLine: 1,
                  endLine: 2,
                  category: "bug",
                  severity: "medium",
                  content: "Verified Zod MCP finding persistence.",
                });
                const reportOut = yield* Effect.promise(() => reportTool.handler(reportArgs, {}));
                const reportParsed = JSON.parse(
                  (reportOut.content[0] as { readonly text: string }).text,
                ) as {
                  readonly accepted: boolean;
                  readonly finding?: { readonly findingId: string };
                };
                expect(reportParsed.accepted).toBe(true);
                const mcpFindingId = reportParsed.finding!.findingId;

                const dispTool = byName.get("propose_disposition")!;
                const dispArgs = z.object(dispTool.inputSchema).parse({
                  findingId: mcpFindingId,
                  state: "DISMISSED",
                  reason: "false_positive",
                  note: "Clamped agent proposal via MCP",
                });
                const dispOut = yield* Effect.promise(() => dispTool.handler(dispArgs, {}));
                const dispParsed = JSON.parse(
                  (dispOut.content[0] as { readonly text: string }).text,
                ) as { readonly finding: { readonly state: string } };
                expect(dispParsed.finding.state).toBe("PROPOSED_DISMISSED");

                const doneTool = byName.get("mark_group_done")!;
                const doneArgs = z
                  .object(doneTool.inputSchema)
                  .parse({ groupId: snapForMcp.manifest.groups[0]!.groupId });
                const doneOut = yield* Effect.promise(() => doneTool.handler(doneArgs, {}));
                expect(doneOut.isError).toBeUndefined();
                yield* readBroker.closeSession(tok);

                // [P3]-2 (Wave 2C-6 advisory): Failed store.disposeFinding after Core dispatch reports NOT_APPLIED.
                yield* sql`
                  CREATE TRIGGER IF NOT EXISTS fail_code_review_disp_insert
                  BEFORE INSERT ON code_review_dispositions
                  BEGIN
                    SELECT RAISE(ABORT, 'injected_disposition_write_error');
                  END;
                `;
                const storeFailDispExit = yield* Effect.exit(
                  reviewService.disposeFinding(mcpFindingId, {
                    state: "DISMISSED",
                    reason: "wont_fix",
                    note: "Trigger simulated DB failure",
                  }),
                );
                yield* sql`DROP TRIGGER IF EXISTS fail_code_review_disp_insert;`;
                expect(Exit.isFailure(storeFailDispExit)).toBe(true);
                if (Exit.isFailure(storeFailDispExit)) {
                  const err = Cause.squash(
                    storeFailDispExit.cause,
                  ) as CodeReviewService.CodeReviewError;
                  expect(err.code).toBe("STORE_WRITE_FAILED");
                }
                const dispFailLedger = yield* env.bridge.exportLedgerJsonl(projectId);
                const expectedStoreErrorDigest = NodeCrypto.createHash("sha256")
                  .update(`${mcpFindingId}:store_error`)
                  .digest("hex");
                const dispFailLine = dispFailLedger.jsonl
                  .split(/\r?\n/u)
                  .find(
                    (line) =>
                      line.includes(`review-disp:${mcpFindingId}:`) &&
                      line.includes('"outcome":"NOT_APPLIED"') &&
                      line.includes(expectedStoreErrorDigest),
                  );
                expect(dispFailLine).toBeDefined();

                // [P2]-2: Flag-shaped baseRef, rule-blob secret hit + disclosure budget.
                const flagRefExit = yield* Effect.exit(
                  snapBuilder.buildSnapshot({
                    snapshotId: "snap-flag-ref",
                    projectId,
                    workspaceRoot: repoDir,
                    baseRef: "--all",
                  }),
                );
                expect(Exit.isFailure(flagRefExit)).toBe(true);
                if (Exit.isFailure(flagRefExit)) {
                  const err = Cause.squash(
                    flagRefExit.cause,
                  ) as ReviewSnapshotBuilder.ReviewSnapshotError;
                  expect(err.operation).toBe("validateRef");
                }

                // Rule file containing secret is flagged and withheld unless approved; tiny budget fails closed.
                NodeFS.writeFileSync(
                  NodePath.join(repoDir, ".continue/rules/leak.md"),
                  "---\nname: SecretLeak\nglobs: src/**\n---\nsk-ant-api03-secretkey9988776655\n",
                  "utf8",
                );
                yield* runGit(repoDir, ["add", "."]);
                yield* runGit(repoDir, ["commit", "--quiet", "-m", "rule secret"]);

                const ruleSecretSnap = yield* snapBuilder.buildSnapshot({
                  snapshotId: "snap-rule-secret",
                  projectId,
                  workspaceRoot: repoDir,
                });
                expect(
                  ruleSecretSnap.manifest.secretHits.some(
                    (h) => h.path === ".continue/rules/leak.md" && h.kind === "content_pattern",
                  ),
                ).toBe(true);
                expect(
                  ruleSecretSnap.manifest.groups.some((g) => g.ruleText.includes("sk-ant-")),
                ).toBe(false);

                const tinyRuleBudgetExit = yield* Effect.exit(
                  snapBuilder.buildSnapshot({
                    snapshotId: "snap-rule-budget",
                    projectId,
                    workspaceRoot: repoDir,
                    secretScreenApproved: true,
                    maxDisclosureBytes: 10,
                  }),
                );
                expect(Exit.isFailure(tinyRuleBudgetExit)).toBe(true);
                if (Exit.isFailure(tinyRuleBudgetExit)) {
                  const err = Cause.squash(
                    tinyRuleBudgetExit.cause,
                  ) as ReviewSnapshotBuilder.ReviewSnapshotError;
                  expect(err.operation).toBe("disclosureBudget");
                }

                // [P2]-3: Verify SQLite FK CASCADE metadata on findings & dispositions tables.
                const findingFks = yield* sql<{
                  readonly table: string;
                  readonly on_delete: string;
                }>`
                  PRAGMA foreign_key_list('code_review_findings')
                `;
                const dispFks = yield* sql<{ readonly table: string; readonly on_delete: string }>`
                  PRAGMA foreign_key_list('code_review_dispositions')
                `;
                expect(
                  findingFks.some(
                    (r) => r.table === "code_review_runs" && r.on_delete === "CASCADE",
                  ),
                ).toBe(true);
                expect(
                  dispFks.some(
                    (r) => r.table === "code_review_findings" && r.on_delete === "CASCADE",
                  ),
                ).toBe(true);
              }),
          );

          // [P1]-1 & [P1]-2: Standalone Core-absent fail-closed + ProjectStoreV2 canonical projectId mismatch + [P2]-2 stdoutTruncated.
          let isolatedExecutorCalls = 0;
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const realRepoDir = NodeFS.realpathSync(repoDir);
          const cfgLayer = ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c6-p1-cfg-" });
          const sqliteLayer = SqlitePersistence.layerMemory;
          const noCoreGitLayer = GitVcsDriver.layer.pipe(
            Layer.provide(cfgLayer),
            Layer.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer))),
            Layer.provide(NodeServices.layer),
          );
          const projectStoreLayer = ProjectStore.layer.pipe(Layer.provideMerge(sqliteLayer));
          const isolatedShared = Layer.mergeAll(
            cfgLayer,
            sqliteLayer,
            projectStoreLayer,
            noCoreGitLayer,
            ModelRouteGate.layer,
            LoopbackReviewProxy.layer,
            CodeReviewBypassService.strictLayer,
            Layer.succeed(HostProcess.Environment, { ZAIN_REQUIRE_CORE_MEDIATION: "1" }),
            Layer.succeed(HostProcess.Platform, hostPlatform),
            Layer.succeed(HostProcess.HomeDirectory, fakeHome),
          ).pipe(Layer.provideMerge(NodeServices.layer));
          const isolatedReviewLayer = CodeReviewService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ReviewReadBroker.layer,
                ReviewSnapshotBuilder.layer,
                DelegatedReviewer.layer.pipe(
                  Layer.provide(
                    DelegatedReviewer.DelegatedReviewerExecutor.layerTest(() =>
                      Effect.sync(() => {
                        isolatedExecutorCalls += 1;
                      }),
                    ),
                  ),
                ),
              ),
            ),
            Layer.provideMerge(CodeReviewStore.layer),
            Layer.provideMerge(isolatedShared),
          );

          const isolatedCtx = yield* Layer.build(
            Layer.mergeAll(isolatedShared, isolatedReviewLayer),
          );
          const isolatedService = Context.get(isolatedCtx, CodeReviewService.CodeReviewService);
          const isolatedProjectStore = Context.get(isolatedCtx, ProjectStore.ProjectStoreV2);

          const isoTime = yield* decodeIsoDateTime(nowIso);
          // Register repoDir cleanly under canonical projectId and verify mismatch fails closed.
          yield* isolatedProjectStore.apply({
            type: "project.created",
            sequence: 1,
            eventId: EventId.make("evt-w2c6-p1-proj"),
            aggregateKind: "project",
            aggregateId: ProjectId.make("proj-bound-canonical"),
            occurredAt: isoTime,
            commandId: CommandId.make("cmd-w2c6-p1-proj"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId: ProjectId.make("proj-bound-canonical"),
              title: "Canonical Bound Project",
              workspaceRoot: realRepoDir,
              defaultModelSelection: null,
              scripts: [],
              createdAt: isoTime,
              updatedAt: isoTime,
            },
          });

          // [P1]-1: ZAIN_REQUIRE_CORE_MEDIATION=1 without CoreBridge refuses BEFORE executor/snapshot.
          const coreReqExit = yield* Effect.exit(
            isolatedService.startReview({
              projectId: "proj-bound-canonical",
              workspaceRoot: repoDir,
              driverKind: "claudeagent",
              routeId: "hosted:claude-review",
              modelId: "claude-opus-4-6",
            }),
          );
          expect(Exit.isFailure(coreReqExit)).toBe(true);
          if (Exit.isFailure(coreReqExit)) {
            const err = Cause.squash(coreReqExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("CORE_MEDIATION_REQUIRED");
          }
          expect(isolatedExecutorCalls).toBe(0);

          const dispReqExit = yield* Effect.exit(
            isolatedService.disposeFinding("finding-does-not-run", { state: "DISMISSED" }),
          );
          expect(Exit.isFailure(dispReqExit)).toBe(true);
          if (Exit.isFailure(dispReqExit)) {
            const err = Cause.squash(dispReqExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("CORE_MEDIATION_REQUIRED");
          }

          // [P1]-1 without env flag + [P1]-2 PROJECT_ID_MISMATCH.
          const unmediatedApprovalExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-bound-canonical",
                workspaceRoot: repoDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
                cloudEgressApproved: true,
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(unmediatedApprovalExit)).toBe(true);
          if (Exit.isFailure(unmediatedApprovalExit)) {
            const err = Cause.squash(
              unmediatedApprovalExit.cause,
            ) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("CORE_APPROVAL_REQUIRED");
          }

          const spoofedProjExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-spoofed",
                workspaceRoot: repoDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(spoofedProjExit)).toBe(true);
          if (Exit.isFailure(spoofedProjExit)) {
            const err = Cause.squash(spoofedProjExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("PROJECT_ID_MISMATCH");
          }

          // [P2]-1 (Wave 2C-6 advisory): Subdirectory and linked git worktree bind canonically to registered projectId.
          const repoSubdir = NodePath.join(repoDir, "src");
          const spoofedSubdirExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-spoofed",
                workspaceRoot: repoSubdir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(spoofedSubdirExit)).toBe(true);
          if (Exit.isFailure(spoofedSubdirExit)) {
            const err = Cause.squash(spoofedSubdirExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("PROJECT_ID_MISMATCH");
          }

          const linkedWorktreeDir = NodePath.join(tmpRoot, "linked-wt-review");
          yield* runGit(repoDir, [
            "worktree",
            "add",
            "-b",
            "wt-review-confinement",
            linkedWorktreeDir,
          ]);
          const spoofedWorktreeExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-spoofed",
                workspaceRoot: linkedWorktreeDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(spoofedWorktreeExit)).toBe(true);
          if (Exit.isFailure(spoofedWorktreeExit)) {
            const err = Cause.squash(
              spoofedWorktreeExit.cause,
            ) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("PROJECT_ID_MISMATCH");
          }

          const canonicalWorktreeExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-bound-canonical",
                workspaceRoot: linkedWorktreeDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
                cloudEgressApproved: true,
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(canonicalWorktreeExit)).toBe(true);
          if (Exit.isFailure(canonicalWorktreeExit)) {
            const err = Cause.squash(
              canonicalWorktreeExit.cause,
            ) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("CORE_APPROVAL_REQUIRED");
          }

          // Wave 2C-7 IRP-1 [P2]: When linked worktree is registered as its own project, main & worktree projects cannot spoof each other.
          const realLinkedWorktreeDir = NodeFS.realpathSync(linkedWorktreeDir);
          yield* isolatedProjectStore.apply({
            type: "project.created",
            sequence: 2,
            eventId: EventId.make("evt-w2c7-wt-proj"),
            aggregateKind: "project",
            aggregateId: ProjectId.make("proj-wt-separate"),
            occurredAt: isoTime,
            commandId: CommandId.make("cmd-w2c7-wt-proj"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId: ProjectId.make("proj-wt-separate"),
              title: "Separate Linked Worktree Project",
              workspaceRoot: realLinkedWorktreeDir,
              defaultModelSelection: null,
              scripts: [],
              createdAt: isoTime,
              updatedAt: isoTime,
            },
          });
          const mainSpoofWtExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-bound-canonical",
                workspaceRoot: linkedWorktreeDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(mainSpoofWtExit)).toBe(true);
          if (Exit.isFailure(mainSpoofWtExit)) {
            const err = Cause.squash(mainSpoofWtExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("PROJECT_ID_MISMATCH");
          }
          const wtSpoofMainExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-wt-separate",
                workspaceRoot: repoDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(wtSpoofMainExit)).toBe(true);
          if (Exit.isFailure(wtSpoofMainExit)) {
            const err = Cause.squash(wtSpoofMainExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("PROJECT_ID_MISMATCH");
          }

          // Wave 2C-7 IRP-1 [P2]: Subdirectory-registered monorepo package CANNOT expand ownership to parent/sibling directories via git rev-parse.
          const monoRepoDir = NodePath.join(outsideRoot, "monorepo-root");
          const monoPkgADir = NodePath.join(monoRepoDir, "packages", "pkg-a");
          const monoPkgBDir = NodePath.join(monoRepoDir, "packages", "pkg-b");
          NodeFS.mkdirSync(monoPkgADir, { recursive: true });
          NodeFS.mkdirSync(monoPkgBDir, { recursive: true });
          yield* runGit(monoRepoDir, ["init", "-q"]);
          yield* runGit(monoRepoDir, ["config", "user.email", "mono@zain.test"]);
          yield* runGit(monoRepoDir, ["config", "user.name", "Mono Test"]);
          NodeFS.writeFileSync(
            NodePath.join(monoPkgADir, "index.ts"),
            "export const a = 1;\n",
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(monoPkgBDir, "index.ts"),
            "export const b = 2;\n",
            "utf8",
          );
          yield* runGit(monoRepoDir, ["add", "."]);
          yield* runGit(monoRepoDir, ["commit", "--quiet", "-m", "mono init"]);

          const realMonoPkgADir = NodeFS.realpathSync(monoPkgADir);
          yield* isolatedProjectStore.apply({
            type: "project.created",
            sequence: 3,
            eventId: EventId.make("evt-w2c7-mono-pkg-a"),
            aggregateKind: "project",
            aggregateId: ProjectId.make("proj-mono-pkg-a"),
            occurredAt: isoTime,
            commandId: CommandId.make("cmd-w2c7-mono-pkg-a"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId: ProjectId.make("proj-mono-pkg-a"),
              title: "Monorepo Pkg A",
              workspaceRoot: realMonoPkgADir,
              defaultModelSelection: null,
              scripts: [],
              createdAt: isoTime,
              updatedAt: isoTime,
            },
          });
          const pkgASpoofPkgBExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-mono-pkg-a",
                workspaceRoot: monoPkgBDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(pkgASpoofPkgBExit)).toBe(true);
          if (Exit.isFailure(pkgASpoofPkgBExit)) {
            const err = Cause.squash(pkgASpoofPkgBExit.cause) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("WORKSPACE_PROJECT_MISMATCH");
          }
          const unregisteredPkgBExit = yield* Effect.exit(
            isolatedService
              .startReview({
                projectId: "proj-unregistered-other",
                workspaceRoot: monoPkgBDir,
                driverKind: "claudeagent",
                routeId: "hosted:claude-review",
                modelId: "claude-opus-4-6",
              })
              .pipe(Effect.provideService(HostProcess.Environment, {})),
          );
          expect(Exit.isFailure(unregisteredPkgBExit)).toBe(true);
          if (Exit.isFailure(unregisteredPkgBExit)) {
            const err = Cause.squash(
              unregisteredPkgBExit.cause,
            ) as CodeReviewService.CodeReviewError;
            expect(err.code).toBe("WORKSPACE_OUTSIDE_BOUNDARY");
          }

          // [P2]-2: stdoutTruncated from GitVcsDriver MUST cause ReviewSnapshotBuilder to fail closed.
          const truncatedSnapCtx = yield* Layer.build(
            ReviewSnapshotBuilder.layer.pipe(
              Layer.provide(
                Layer.succeed(GitVcsDriver.GitVcsDriver, {
                  execute: () =>
                    Effect.succeed({
                      exitCode: 0,
                      stdout: "a".repeat(40),
                      stderr: "",
                      stdoutTruncated: true,
                      stderrTruncated: false,
                    }),
                } as unknown as GitVcsDriver.GitVcsDriver["Service"]),
              ),
              Layer.provide(NodeServices.layer),
            ),
          );
          const truncatedSnapBuilder = Context.get(
            truncatedSnapCtx,
            ReviewSnapshotBuilder.ReviewSnapshotBuilder,
          );
          const truncExit = yield* Effect.exit(
            truncatedSnapBuilder.buildSnapshot({
              snapshotId: "snap-truncated",
              projectId: "proj-trunc",
              workspaceRoot: repoDir,
            }),
          );
          expect(Exit.isFailure(truncExit)).toBe(true);
          if (Exit.isFailure(truncExit)) {
            const err = Cause.squash(truncExit.cause) as ReviewSnapshotBuilder.ReviewSnapshotError;
            expect(err.detail).toContain("truncated");
          }
        } finally {
          yield* Effect.promise(() => fakeLlm.close());
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
          NodeFS.rmSync(outsideRoot, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 50,
          });
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );
});
