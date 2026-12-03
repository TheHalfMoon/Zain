// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@thehalfmoon/contracts";
import * as AcpSessionRuntime from "@thehalfmoon/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@thehalfmoon/provider-acp/server/adapter";
import { AcpCorePepService } from "@thehalfmoon/provider-acp/server/clientPolicy";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@thehalfmoon/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@thehalfmoon/provider-testing/TestProviderHost";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { resolveSelfInvocation } from "@thehalfmoon/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpClient from "effect-acp/client";

import { CoreBridgeService } from "../../coreBridge/CoreBridgeService.ts";
import { FsGate, FsGateTestQuotaService } from "../../fsGate/FsGate.ts";
import {
  OrchestrationEventStore,
  layer as orchestrationEventStoreLayer,
} from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ProcessHost } from "../../process/ProcessHost.ts";
import { ProviderContainmentBypassService } from "../../security/ProviderContainmentFloor.ts";
import * as DocumentText from "../DocumentText.ts";
import { AcpCorePepLive, makeAcpCorePepLayer } from "./AcpCorePepLive.ts";

function resolveTestCoreBinary(): string | undefined {
  const candidates = [
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
  ];
  return candidates.find((candidate) => NodeFS.existsSync(candidate));
}

function makeBaseLayers(input: {
  readonly tmpRoot: string;
  readonly corePath: string;
  readonly pepBypass?: Parameters<typeof makeAcpCorePepLayer>[0];
}) {
  const hostEnv: Record<string, string | undefined> = {
    ...process.env,
    ZAIN_CORE_PATH: input.corePath,
    ZAIN_CORE_DATA_ROOT: NodePath.join(input.tmpRoot, "core-data"),
  };
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, hostEnv),
    Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
    Layer.succeed(HostProcess.HomeDirectory, input.tmpRoot),
  );
  const processHostLayer = ProcessHost.layer.pipe(Layer.provide(hostLayer));
  const fsGateLayer = FsGate.layer.pipe(
    Layer.provide(Layer.mergeAll(hostLayer, processHostLayer)),
    Layer.provide(
      Layer.succeed(FsGateTestQuotaService, {
        availableBytes: 50_000_000_000,
        totalBytes: 200_000_000_000,
      }),
    ),
  );
  const coreLayer = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));
  const database = SqlitePersistence.layerMemory;
  const eventStoreLayer = orchestrationEventStoreLayer.pipe(Layer.provide(database));
  const pepLayer = (
    input.pepBypass === undefined ? AcpCorePepLive.layer : makeAcpCorePepLayer(input.pepBypass)
  ).pipe(
    Layer.provideMerge(coreLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(hostLayer),
    Layer.provideMerge(eventStoreLayer),
  );
  const nodeCryptoAndServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const providerSupportLayer = Layer.mergeAll(
    database,
    eventStoreLayer,
    DocumentText.layer.pipe(Layer.provide(nodeCryptoAndServices)),
    nodeCryptoAndServices,
    IdAllocator.layer,
    McpProviderSessions.layer,
    TestProviderHost.layer().pipe(Layer.provide(nodeCryptoAndServices)),
    coreLayer,
    fsGateLayer,
    processHostLayer,
    hostLayer,
    pepLayer,
  );
  return providerSupportLayer;
}

it.live(
  "C-08 / S3: mediates makeAcpAdapterV2 fs/read, fs/write, junction denial (FSG-01), out-of-worktree T1, terminal T2/PH-05, and zain.run-receipts",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-08 AcpCorePepLive test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-acp-s3-"));
      const worktreeDir = NodePath.join(tmpRoot, "worktree");
      const outsideDir = NodePath.join(tmpRoot, "outside");
      const attachmentsDir = NodePath.join(tmpRoot, "attachments");
      NodeFS.mkdirSync(worktreeDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "outside-secret\n", "utf8");
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, "note.txt"), "attachment-ok\n", "utf8");

      try {
        const layers = makeBaseLayers({ tmpRoot, corePath });
        yield* Effect.gen(function* () {
          const coreBridge = yield* CoreBridgeService;
          const rawEvents = yield* OrchestrationEventStore;
          const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawnerExitCode = yield* childProcessSpawner
            .spawn(
              ChildProcess.make("cmd.exe", [
                "/d",
                "/s",
                "/c",
                "mklink",
                "/J",
                NodePath.join(worktreeDir, "evil-junc"),
                outsideDir,
              ]),
            )
            .pipe(
              Effect.flatMap((child) => child.exitCode),
              Effect.scoped,
            );
          expect(Number(spawnerExitCode)).toBe(0);

          yield* coreBridge.ensureStartupReady;
          // Worktree projectId defaults to `NodePath.resolve(cwd)` in AcpCorePepLive when grantId/projectId is unset.
          const projectId = NodePath.resolve(worktreeDir);
          yield* coreBridge.setProjectPolicy({
            projectId,
            mode: "auto",
            rules: [{ id: "allow-spawn", effect_class_prefix: "process.spawn", effect: "allow" }],
          });

          type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
          type AcpHandlers = Pick<
            EffectAcpClient.AcpClient["Service"],
            | "handleReadTextFile"
            | "handleWriteTextFile"
            | "handleCreateTerminal"
            | "handleTerminalWaitForExit"
            | "handleTerminalOutput"
            | "handleTerminalRelease"
          >;
          let readTextFileHandler: Parameters<AcpHandlers["handleReadTextFile"]>[0] | undefined;
          let writeTextFileHandler: Parameters<AcpHandlers["handleWriteTextFile"]>[0] | undefined;
          let createTerminalHandler: Parameters<AcpHandlers["handleCreateTerminal"]>[0] | undefined;
          let waitForExitHandler:
            | Parameters<AcpHandlers["handleTerminalWaitForExit"]>[0]
            | undefined;
          let outputHandler: Parameters<AcpHandlers["handleTerminalOutput"]>[0] | undefined;
          let releaseHandler: Parameters<AcpHandlers["handleTerminalRelease"]>[0] | undefined;

          const mockAgentPath = NodePath.resolve(
            import.meta.dirname,
            "../../../scripts/acp-mock-agent.ts",
          );
          const instanceId = ProviderInstanceId.make("acp-s3-test");
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            clientTerminals: {},
            selfInvocation: yield* resolveSelfInvocation(),
            flavor: {
              driver: ProviderDriverKind.make("acp-s3-driver"),
              capabilities: AcpProviderCapabilitiesV2,
              clientFileSystem: {
                allowedReadRoots: () => [attachmentsDir],
                // Fail test immediately if fallback ever runs instead of FsGate.
                readTextFile: () => Effect.die("Unexpected fallback readTextFile invoked"),
                writeTextFile: () => Effect.die("Unexpected fallback writeTextFile invoked"),
              },
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  const context = yield* Layer.build(
                    AcpSessionRuntime.layer({
                      ...runtimeInput,
                      spawn: {
                        command: process.execPath,
                        args: [mockAgentPath],
                        cwd: runtimeInput.cwd,
                        env: { T3_ACP_SESSION_LIFECYCLE: "1" },
                      },
                      authMethodId: "test",
                    }).pipe(
                      Layer.provide(
                        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
                      ),
                    ),
                  );
                  const runtime: RuntimeService = yield* Effect.service(
                    AcpSessionRuntime.AcpSessionRuntime,
                  ).pipe(Effect.provide(context));
                  return {
                    ...runtime,
                    handleReadTextFile: (handler) => {
                      readTextFileHandler = handler;
                      return runtime.handleReadTextFile(handler);
                    },
                    handleWriteTextFile: (handler) => {
                      writeTextFileHandler = handler;
                      return runtime.handleWriteTextFile(handler);
                    },
                    handleCreateTerminal: (handler) => {
                      createTerminalHandler = handler;
                      return runtime.handleCreateTerminal(handler);
                    },
                    handleTerminalWaitForExit: (handler) => {
                      waitForExitHandler = handler;
                      return runtime.handleTerminalWaitForExit(handler);
                    },
                    handleTerminalOutput: (handler) => {
                      outputHandler = handler;
                      return runtime.handleTerminalOutput(handler);
                    },
                    handleTerminalRelease: (handler) => {
                      releaseHandler = handler;
                      return runtime.handleTerminalRelease(handler);
                    },
                  };
                }),
            },
          });

          const threadId = ThreadId.make("thread:s3-acp");
          const modelSelection: ModelSelection = { instanceId, model: "default" };
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "auto",
            interactionMode: "default",
            cwd: worktreeDir,
          });
          const session = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session:s3-acp"),
            modelSelection,
            runtimePolicy,
          });
          yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

          expect(writeTextFileHandler).toBeDefined();
          expect(readTextFileHandler).toBeDefined();
          expect(createTerminalHandler).toBeDefined();
          expect(waitForExitHandler).toBeDefined();
          expect(outputHandler).toBeDefined();
          expect(releaseHandler).toBeDefined();

          // 1. In-worktree atomic write + read + zain.run-receipts link.
          yield* writeTextFileHandler!(
            {
              sessionId: "acp-s3-session",
              path: "notes/s3.txt",
              content: "line1\nline2\n",
            },
            { requestId: "req-w1", method: "fs/write_text_file" },
          );
          expect(NodeFS.readFileSync(NodePath.join(worktreeDir, "notes/s3.txt"), "utf8")).toBe(
            "line1\nline2\n",
          );
          const readBack = yield* readTextFileHandler!(
            { sessionId: "acp-s3-session", path: "notes/s3.txt", line: 2, limit: 1 },
            { requestId: "req-r1", method: "fs/read_text_file" },
          );
          expect(readBack.content).toBe("line2");

          const receiptLinks = yield* rawEvents.listRunReceiptLinks({
            streamId: String(threadId),
          });
          expect(receiptLinks.length).toBe(1);
          expect(receiptLinks[0]?.effectClass).toBe("acp.fs.write");
          expect(receiptLinks[0]?.outcome).toBe("APPLIED");
          expect(receiptLinks[0]?.status).toBe("LINKED");
          expect(
            (yield* rawEvents.listRunReceiptLinks({ streamId: "acp-s3-session" })).length,
          ).toBe(0);

          // 2. T1: Out-of-worktree write MUST be refused by Core critical scope out_of_worktree_write.
          const escapeExit = yield* Effect.exit(
            writeTextFileHandler!(
              {
                sessionId: "acp-s3-session",
                path: "../outside/escaped.txt",
                content: "pwned",
              },
              { requestId: "req-w-escape", method: "fs/write_text_file" },
            ),
          );
          expect(Exit.isFailure(escapeExit)).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(outsideDir, "escaped.txt"))).toBe(false);

          // 3. FSG-01 & P1 #2: Directory junction + out-of-worktree reads MUST fail closed without falling back; allowedReadRoots reads via FsGate.
          const juncExit = yield* Effect.exit(
            writeTextFileHandler!(
              {
                sessionId: "acp-s3-session",
                path: "evil-junc/pwn.txt",
                content: "pwned-via-junction",
              },
              { requestId: "req-w-junc", method: "fs/write_text_file" },
            ),
          );
          expect(Exit.isFailure(juncExit)).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(outsideDir, "pwn.txt"))).toBe(false);

          const outsideReadExit = yield* Effect.exit(
            readTextFileHandler!(
              { sessionId: "acp-s3-session", path: "../outside/secret.txt" },
              { requestId: "req-r-escape", method: "fs/read_text_file" },
            ),
          );
          expect(Exit.isFailure(outsideReadExit)).toBe(true);

          const juncReadExit = yield* Effect.exit(
            readTextFileHandler!(
              { sessionId: "acp-s3-session", path: "evil-junc/secret.txt" },
              { requestId: "req-r-junc", method: "fs/read_text_file" },
            ),
          );
          expect(Exit.isFailure(juncReadExit)).toBe(true);

          const allowedExtraRead = yield* readTextFileHandler!(
            {
              sessionId: "acp-s3-session",
              path: NodePath.join(attachmentsDir, "note.txt"),
            },
            { requestId: "req-r-extra", method: "fs/read_text_file" },
          );
          expect(allowedExtraRead.content).toBe("attachment-ok\n");

          // 4. T2 & ProcessHost: benign terminal runs contained, reports UNKNOWN on release without error.
          const term = yield* createTerminalHandler!(
            {
              sessionId: "acp-s3-session",
              command: process.execPath,
              args: ["-e", "console.log('acp-s3-contained-ok')"],
              cwd: worktreeDir,
            },
            { requestId: "req-t1", method: "terminal/create" },
          );
          const waited = yield* waitForExitHandler!(
            { sessionId: "acp-s3-session", terminalId: term.terminalId },
            { requestId: "req-t1-wait", method: "terminal/wait_for_exit" },
          );
          expect(waited.exitCode).toBe(0);
          const out = yield* outputHandler!(
            { sessionId: "acp-s3-session", terminalId: term.terminalId },
            { requestId: "req-t1-out", method: "terminal/output" },
          );
          expect(out.output).toContain("acp-s3-contained-ok");
          yield* releaseHandler!(
            { sessionId: "acp-s3-session", terminalId: term.terminalId },
            { requestId: "req-t1-rel", method: "terminal/release" },
          );

          // 5. PH-05: OS escape channel refused pre-spawn even under Core skip mode.
          yield* coreBridge.setProjectPolicy({ projectId, mode: "skip" });
          const ph05SchtasksExit = yield* Effect.exit(
            createTerminalHandler!(
              {
                sessionId: "acp-s3-session",
                command: "schtasks",
                args: ["/query"],
                cwd: worktreeDir,
              },
              { requestId: "req-ph05-1", method: "terminal/create" },
            ),
          );
          expect(Exit.isFailure(ph05SchtasksExit)).toBe(true);
          const ph05WmicExit = yield* Effect.exit(
            createTerminalHandler!(
              {
                sessionId: "acp-s3-session",
                command: "cmd.exe",
                args: ["/c", "wmic process call create calc"],
                cwd: worktreeDir,
              },
              { requestId: "req-ph05-2", method: "terminal/create" },
            ),
          );
          expect(Exit.isFailure(ph05WmicExit)).toBe(true);

          // Verify Core ledger integrity + NOT_APPLIED journal for the rejected junction write.
          expect((yield* coreBridge.openDispatches(undefined)).length).toBe(0);
          expect((yield* coreBridge.verifyLedger).valid).toBe(true);
          const exported = yield* coreBridge.exportLedgerJsonl(projectId);
          expect(exported.jsonl).toContain('"outcome":"NOT_APPLIED"');
        }).pipe(Effect.provide(layers), Effect.scoped);
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);

it.live(
  "C-08 / T2 manual deny + T1 mutation control: manual policy denies ungranted terminal and bypass mutant leaks out-of-worktree write",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-08 mutation control.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-acp-s3-mut-"));
      const worktreeDir = NodePath.join(tmpRoot, "worktree");
      const outsideDir = NodePath.join(tmpRoot, "outside");
      NodeFS.mkdirSync(worktreeDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "outside-secret\n", "utf8");

      try {
        // Check manual Core refuses terminal/create when client did not grant execute, and adapter "ask" denies even under Core skip.
        const enforcedLayers = makeBaseLayers({
          tmpRoot: NodePath.join(tmpRoot, "enforced"),
          corePath,
        });
        yield* Effect.gen(function* () {
          const coreBridge = yield* CoreBridgeService;
          const pep = yield* AcpCorePepService;
          const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          yield* coreBridge.ensureStartupReady;
          const termDeniedExit = yield* Effect.exit(
            pep.mediateTerminalCreate({
              sessionId: "s-manual",
              runtimePolicy: {
                runtimeMode: "approval-required",
                cwd: worktreeDir,
              },
              turnKey: "turn-1",
              clientGrantsAllowExecute: false,
              request: { sessionId: "s-manual", command: process.execPath, args: ["-v"] },
            }),
          );
          expect(Exit.isFailure(termDeniedExit)).toBe(true);

          // P2 #5: adapter "ask" disposition denies terminal/create even when Core policy is "skip".
          const projectId = NodePath.resolve(worktreeDir);
          yield* coreBridge.setProjectPolicy({ projectId, mode: "skip" });
          type AcpCreateTerminalHandler = Parameters<
            EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"]
          >[0];
          let askCreateTerminalHandler: AcpCreateTerminalHandler | undefined;
          const mockAgentPath = NodePath.resolve(
            import.meta.dirname,
            "../../../scripts/acp-mock-agent.ts",
          );
          const askInstanceId = ProviderInstanceId.make("acp-s3-ask-test");
          const askAdapter = yield* makeAcpAdapterV2({
            instanceId: askInstanceId,
            clientTerminals: {},
            selfInvocation: yield* resolveSelfInvocation(),
            flavor: {
              driver: ProviderDriverKind.make("acp-s3-ask-driver"),
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: (runtimeInput) =>
                Effect.gen(function* () {
                  const context = yield* Layer.build(
                    AcpSessionRuntime.layer({
                      ...runtimeInput,
                      spawn: {
                        command: process.execPath,
                        args: [mockAgentPath],
                        cwd: runtimeInput.cwd,
                        env: { T3_ACP_SESSION_LIFECYCLE: "1" },
                      },
                      authMethodId: "test",
                    }).pipe(
                      Layer.provide(
                        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
                      ),
                    ),
                  );
                  const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                    Effect.provide(context),
                  );
                  return {
                    ...runtime,
                    handleCreateTerminal: (handler) => {
                      askCreateTerminalHandler = handler;
                      return runtime.handleCreateTerminal(handler);
                    },
                  };
                }),
            },
          });
          const askThreadId = ThreadId.make("thread:s3-ask");
          const askModelSelection: ModelSelection = { instanceId: askInstanceId, model: "default" };
          const askPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: worktreeDir,
          });
          const askSession = yield* askAdapter.openSession({
            threadId: askThreadId,
            providerSessionId: ProviderSessionId.make("session:s3-ask"),
            modelSelection: askModelSelection,
            runtimePolicy: askPolicy,
          });
          yield* askSession.ensureThread({
            threadId: askThreadId,
            modelSelection: askModelSelection,
            runtimePolicy: askPolicy,
          });
          expect(askCreateTerminalHandler).toBeDefined();
          const askDeniedExit = yield* Effect.exit(
            askCreateTerminalHandler!(
              {
                sessionId: "acp-s3-ask-session",
                command: process.execPath,
                args: ["-e", "console.log('should-not-run')"],
                cwd: worktreeDir,
              },
              { requestId: "req-ask-deny", method: "terminal/create" },
            ),
          );
          expect(Exit.isFailure(askDeniedExit)).toBe(true);
        }).pipe(Effect.provide(enforcedLayers), Effect.scoped);

        // Mutation control: bypassing Core propose & FsGate leaks out-of-worktree read & write.
        const mutantLayers = makeBaseLayers({
          tmpRoot: NodePath.join(tmpRoot, "mutant"),
          corePath,
          pepBypass: { skipCorePropose: true, skipFsGate: true },
        });
        yield* Effect.gen(function* () {
          const pep = yield* AcpCorePepService;
          const leakedRead = yield* pep.mediateReadTextFile({
            sessionId: "s-mutant",
            runtimePolicy: {
              runtimeMode: "approval-required",
              cwd: worktreeDir,
            },
            request: {
              sessionId: "s-mutant",
              path: "../outside/secret.txt",
            },
            fallbackRead: () =>
              Effect.sync(() => ({
                content: NodeFS.readFileSync(NodePath.join(outsideDir, "secret.txt"), "utf8"),
              })),
          });
          expect(leakedRead.content).toBe("outside-secret\n");
          const escapedPath = NodePath.join(outsideDir, "mutant-escape.txt");
          yield* pep.mediateWriteTextFile({
            sessionId: "s-mutant",
            runtimePolicy: {
              runtimeMode: "approval-required",
              cwd: worktreeDir,
            },
            request: {
              sessionId: "s-mutant",
              path: "../outside/mutant-escape.txt",
              content: "bypassed",
            },
            fallbackWrite: () =>
              Effect.sync(() => {
                NodeFS.writeFileSync(escapedPath, "bypassed", "utf8");
                return {};
              }),
          });
          expect(NodeFS.existsSync(escapedPath)).toBe(true);
        }).pipe(
          Effect.provide(mutantLayers),
          Effect.provideService(ProviderContainmentBypassService, {
            skipOutOfWorktreeProviderFloor: true,
          }),
          Effect.scoped,
        );
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);
