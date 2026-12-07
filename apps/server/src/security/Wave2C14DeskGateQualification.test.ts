// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, type WebAuthnAssertionInput } from "@thehalfmoon/contracts";
import {
  DeskGateBypassService,
  DeskGateError,
  DeskGateHost,
  DeskGateOutputBufferRegistry,
  MAX_PROCESS_WAIT_MS,
  MAX_SESSION_BUFFER_BYTES,
  MAX_TOTAL_BUFFER_BYTES,
  makeDeskGateHandlers,
  redactTerminalInputForProposal,
  type DeskGateBypassFlags,
  type DeskGateCaller,
  type DeskGateHostShape,
} from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { CoreCallerAuthority } from "../coreBridge/CoreSeamMediation.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import { resolveDeskGateShell } from "../terminal/shellResolve.ts";
import {
  collectDeskGateSourceFiles,
  evaluateDeskGateImports,
} from "../../../../scripts/lib/deskGateImportGate.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.ZAIN_CORE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-14 DeskGate tests.");
  }
  return found;
}

function makeWebAuthnTestDevice(rpId: string, credentialIdLabel: string) {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const credentialId = Buffer.from(credentialIdLabel, "utf8").toString("base64url");
  let signCount = 1;

  const makeAuthData = (rp: string): Buffer => {
    signCount += 1;
    const rpHash = NodeCrypto.createHash("sha256").update(rp, "utf8").digest();
    const out = Buffer.alloc(37);
    rpHash.copy(out, 0);
    out[32] = 0x05;
    out.writeUInt32BE(signCount, 33);
    return out;
  };

  return {
    credentialId,
    registration: (challengeB64: string): WebAuthnAssertionInput => {
      const clientDataJson = encodeJson({
        type: "webauthn.create",
        challenge: challengeB64,
        origin: rpId === "localhost" ? "http://localhost:43123" : `https://${rpId}`,
      });
      const authData = makeAuthData(rpId);
      return {
        credentialId,
        clientDataJsonB64: Buffer.from(clientDataJson, "utf8").toString("base64url"),
        authenticatorDataB64: authData.toString("base64url"),
        signatureB64: "",
        publicKeyCoseB64: Buffer.from(spkiDer).toString("base64url"),
      };
    },
    assertion: (challengeB64: string): WebAuthnAssertionInput => {
      const clientDataBytes = Buffer.from(
        encodeJson({
          type: "webauthn.get",
          challenge: challengeB64,
          origin: rpId === "localhost" ? "http://localhost:43123" : `https://${rpId}`,
        }),
        "utf8",
      );
      const authData = makeAuthData(rpId);
      const clientDataHash = NodeCrypto.createHash("sha256").update(clientDataBytes).digest();
      const signedPayload = Buffer.concat([authData, clientDataHash]);
      const derSig = NodeCrypto.sign("sha256", signedPayload, privateKey);
      return {
        credentialId,
        clientDataJsonB64: clientDataBytes.toString("base64url"),
        authenticatorDataB64: authData.toString("base64url"),
        signatureB64: Buffer.from(derSig).toString("base64url"),
      };
    },
  };
}

function nowMs(): number {
  // oxlint-disable-next-line zain/no-wall-clock-in-tests -- R18 section 6 latency benchmark measurements require monotonic timing.
  return performance.now();
}

function percentile(samples: ReadonlyArray<number>, p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function buildDeskGateHarness(options: {
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly dataRoot: string;
  readonly logsDir: string;
  readonly corePath: string;
  readonly requireCoreMediation?: "0" | "1" | undefined;
  readonly bypassFlags?: DeskGateBypassFlags | undefined;
  readonly wrapCoreBridge?:
    | ((live: CoreBridgeService["Service"]) => CoreBridgeService["Service"])
    | undefined;
}) {
  const envMap: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.homeDir,
    USERPROFILE: options.homeDir,
    ZAIN_CORE_PATH: options.corePath,
    ZAIN_CORE_DATA_ROOT: options.dataRoot,
    ZAIN_REQUIRE_CORE_MEDIATION: options.requireCoreMediation ?? "1",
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
  const rawCoreBridgeLayer = CoreBridgeService.layer.pipe(
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );
  const coreBridgeLayer =
    options.wrapCoreBridge !== undefined
      ? Layer.effect(CoreBridgeService, Effect.map(CoreBridgeService, options.wrapCoreBridge)).pipe(
          Layer.provide(rawCoreBridgeLayer),
        )
      : rawCoreBridgeLayer;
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
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest();

  const deskGateLiveLayer = DeskGateHostLive.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(terminalManagerLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(processHostLayer),
    ...(options.bypassFlags !== undefined
      ? [Layer.provide(Layer.succeed(DeskGateBypassService, options.bypassFlags))]
      : []),
  );

  const mcpLayer = McpHttpServer.layerDeskGateToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(deskGateLiveLayer),
    Layer.provideMerge(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provideMerge(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
    Layer.provideMerge(basePlatformLayer),
  );

  return options.bypassFlags !== undefined
    ? Layer.mergeAll(mcpLayer, Layer.succeed(DeskGateBypassService, options.bypassFlags))
    : mcpLayer;
}

const makeCaller = (
  workspaceRoot: string,
  overrides: Partial<DeskGateCaller> = {},
): DeskGateCaller => ({
  principalId: "agent:test-agent",
  missionId: "mission-deskgate-1",
  projectId: "proj-deskgate-1",
  workspaceRoot,
  runtimeMode: "auto",
  clientKind: "agent-thread",
  ...overrides,
});

const expectDeskGateFailureCode = Effect.fn("expectDeskGateFailureCode")(function* <A, R>(
  eff: Effect.Effect<A, DeskGateError, R>,
) {
  const exit = yield* Effect.exit(eff);
  expect(exit._tag).toBe("Failure");
  if (exit._tag !== "Failure") {
    throw new Error("Expected Effect failure");
  }
  const err = Cause.squash(exit.cause);
  if (!(err instanceof DeskGateError)) {
    throw new Error(`Expected DeskGateError, got ${String(err)}`);
  }
  return err;
});

describe("Wave 2C-14 DeskGate Local (H-01, H-02, H-03, H-05)", () => {
  it.live(
    "qualifies DG-P01..P05, DG-P08, /mcp surface, process tree cleanup, buffer eviction, and shell resolution",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-dg-pos-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "term-logs");
        NodeFS.mkdirSync(workspaceDir, { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const corePath = resolveReleaseCoreBinary();
        const harness = buildDeskGateHarness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath,
        });

        try {
          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            yield* coreBridge.ensureStartupReady;
            const host = yield* DeskGateHost;
            const caller = makeCaller(workspaceDir);
            const handlers = makeDeskGateHandlers(Effect.succeed(caller));
            const procHandlers = makeDeskGateHandlers(
              Effect.succeed(makeCaller(workspaceDir, { runtimeMode: "full-access" })),
            );

            // DG-P01: Complete fs CRUD, line-ending preservation, fuzzy edit, binary & image read.
            const createdDir = yield* handlers.create_directory({ path: "src/sub" });
            expect(createdDir.created).toBe(true);
            expect(createdDir.receipt.decision).toBe("ALLOW");

            const crlfPath = NodePath.join(workspaceDir, "src/sub/sample.ts");
            const writeRes = yield* handlers.write_file({
              path: "src/sub/sample.ts",
              content: "const alpha = 1;\r\nconst beta = 2;\r\n",
              mode: "rewrite",
            });
            expect(writeRes.receipt.decision).toBe("ALLOW");
            expect(writeRes.bytesWritten).toBeGreaterThan(0);

            const appendRes = yield* handlers.write_file({
              path: "src/sub/sample.ts",
              content: "const gamma = 3;\r\n",
              mode: "append",
            });
            expect(appendRes.lineCount).toBe(4);

            const editRes = yield* handlers.edit_block({
              file_path: "src/sub/sample.ts",
              old_string: "const beta = 2;",
              new_string: "const beta = 22;",
            });
            expect(editRes.applied).toBe(true);
            expect(editRes.lineEnding).toBe("CRLF");
            expect(editRes.receipt?.decision).toBe("ALLOW");
            expect(NodeFS.readFileSync(crlfPath, "utf8")).toBe(
              "const alpha = 1;\r\nconst beta = 22;\r\nconst gamma = 3;\r\n",
            );

            // DG-P03: Fuzzy diff feedback when exact match misses; zero fs.write receipt emitted.
            const fuzzyRes = yield* handlers.edit_block({
              file_path: "src/sub/sample.ts",
              old_string: "const betaa = 22;",
              new_string: "const beta = 99;",
            });
            expect(fuzzyRes.applied).toBe(false);
            expect(fuzzyRes.similarity).toBeGreaterThan(0.5);
            expect(fuzzyRes.receipt).toBeUndefined();

            // Binary + image detection
            const binPath = NodePath.join(workspaceDir, "src/sub/blob.bin");
            NodeFS.writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff]));
            const binRead = yield* handlers.read_file({ path: "src/sub/blob.bin" });
            expect(binRead.kind).toBe("binary");

            const pngPath = NodePath.join(workspaceDir, "src/sub/pixel.png");
            const tinyPng = Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X2sAAAAASUVORK5CYII=",
              "base64",
            );
            NodeFS.writeFileSync(pngPath, tinyPng);
            const pngRead = yield* handlers.read_file({ path: "src/sub/pixel.png" });
            expect(pngRead.kind).toBe("image");
            expect(pngRead.mimeType).toBe("image/png");
            expect(pngRead.content).toBe(tinyPng.toString("base64"));

            const batchRes = yield* handlers.read_multiple_files({
              paths: ["src/sub/sample.ts", "src/sub/pixel.png", "src/sub/missing.txt"],
            });
            expect(batchRes.results).toHaveLength(3);
            expect(batchRes.results[0]?.ok).toBe(true);
            expect(batchRes.results[1]?.kind).toBe("image");
            expect(batchRes.results[2]?.ok).toBe(false);

            const infoRes = yield* handlers.get_file_info({ path: "src/sub/sample.ts" });
            expect(infoRes.exists).toBe(true);
            expect(infoRes.isFile).toBe(true);

            const listRes = yield* handlers.list_directory({ path: "src", depth: 2 });
            expect(listRes.entries.some((e) => e.name.includes("sample.ts"))).toBe(true);

            const moveRes = yield* handlers.move_file({
              source: "src/sub/blob.bin",
              destination: "src/sub/blob-moved.bin",
            });
            expect(moveRes.moved).toBe(true);
            expect(NodeFS.existsSync(binPath)).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(workspaceDir, "src/sub/blob-moved.bin"))).toBe(
              true,
            );

            const cfg = yield* handlers.get_config({});
            expect(cfg.readOnly).toBe(true);
            expect(cfg.maxSessionBufferBytes).toBe(MAX_SESSION_BUFFER_BYTES);
            expect(cfg.maxTotalBufferBytes).toBe(MAX_TOTAL_BUFFER_BYTES);
            expect(cfg.maxProcessWaitMs).toBe(MAX_PROCESS_WAIT_MS);

            // /mcp live round-trip via ServerDeskGateToolkit + McpInvocationContext
            const mcpServer = yield* McpServer.McpServer;
            const mcpClient = McpSchema.McpServerClient.of({
              clientId: 1,
              clientCapabilities: {},
              clientInfo: { name: "dg-qual-client", version: "1.0.0" },
              protocolVersion: "2025-06-18",
              initializePayload: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "dg-qual-client", version: "1.0.0" },
              },
              getClient: Effect.die("unused"),
            });
            const roContext = {
              environmentId: EnvironmentId.make("env-dg-test"),
              requestNamespace: "mcp-ro-test",
              thread: undefined,
              client: {
                sessionId: "ro-sess-1",
                label: "read-only-client",
                access: "read-only" as const,
              },
              capabilities: new Set([]),
              issuedAt: 1,
            };
            const rwUserContext = {
              environmentId: EnvironmentId.make("env-dg-test"),
              requestNamespace: "mcp-user-test",
              thread: undefined,
              client: undefined,
              capabilities: new Set([]),
              issuedAt: 1,
            };

            const mcpTools = mcpServer.tools;
            expect(mcpTools.some(({ tool }) => tool.name === "read_file")).toBe(true);
            expect(mcpTools.some(({ tool }) => tool.name === "start_process")).toBe(true);

            // DG-P04: read-only MCP client allowed on read_file, refused on write_file
            const mcpRead = yield* mcpServer
              .callTool({ name: "read_file", arguments: { path: "src/sub/sample.ts" } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, roContext),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
            expect(mcpRead.isError).not.toBe(true);

            const mcpRoWrite = yield* mcpServer
              .callTool({
                name: "write_file",
                arguments: { path: "src/sub/blocked.txt", content: "nope" },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, roContext),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
            expect(mcpRoWrite.isError).toBe(true);

            const mcpUserRead = yield* mcpServer
              .callTool({ name: "get_config", arguments: {} })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, rwUserContext),
                Effect.provideService(McpSchema.McpServerClient, mcpClient),
              );
            expect(mcpUserRead.isError).not.toBe(true);

            // DG-P05: Manual caller requires approval on in-workspace write
            const manualCaller = makeCaller(workspaceDir, { runtimeMode: "approval-required" });
            const manualExit = yield* Effect.exit(
              host.writeFileText(manualCaller, {
                path: "src/sub/manual.txt",
                content: "hi",
                mode: "rewrite",
              }),
            );
            expect(manualExit._tag).toBe("Failure");
            if (manualExit._tag === "Failure") {
              const err = Cause.squash(manualExit.cause);
              expect(err).toBeInstanceOf(DeskGateError);
              if (err instanceof DeskGateError) {
                expect(err.code).toBe("approval_required");
              }
            }

            // DG-P02: Real PTY REPL lifecycle via TerminalManager + NodePtyAdapter (full-access caller mediated through Core)
            const procRes = yield* procHandlers.start_process({
              command: "node -i",
              timeout_ms: 4_000,
            });
            expect(procRes.executionContextCoverage).toBe("UNKNOWN");
            expect(procRes.receipt.replayClass).toBe("NEVER");
            expect(procRes.pid).toBeGreaterThan(0);

            const redacted = redactTerminalInputForProposal("const token = 'sk_live_secret123';");
            expect(redacted).not.toContain("sk_live_secret123");
            expect(redacted).toContain("REDACTED");

            const secretInteract = yield* procHandlers.interact_with_process({
              sessionId: procRes.sessionId,
              input: "console.log('DG_TOK_' + (21 + 21) + ' sk_test_secretvalue');\n",
              timeout_ms: 4_000,
              wait_for_prompt: false,
            });
            expect(secretInteract.redactedPreview).not.toContain("sk_test_secretvalue");
            expect(secretInteract.redactedPreview).toContain("REDACTED");
            expect(secretInteract.receipt.replayClass).toBe("NEVER");

            const pagedOut = yield* procHandlers.read_process_output({
              sessionId: procRes.sessionId,
              timeout_ms: 2_000,
              offset: 0,
              length: 200,
            });
            expect(pagedOut.sessionId).toBe(procRes.sessionId);

            // DG-P08: list_processes returns only Zain-owned by default; includeSystem returns live OS processes through Core
            const defaultProcs = yield* procHandlers.list_processes({});
            expect(defaultProcs.processes.every((p) => p.ownedByZain)).toBe(true);
            expect(defaultProcs.receipt).toBeUndefined();
            const sysProcs = yield* procHandlers.list_processes({ includeSystem: true });
            expect(sysProcs.receipt?.decision).toBe("ALLOW");
            expect(sysProcs.processes.some((p) => p.ownedByZain === true)).toBe(true);
            expect(sysProcs.processes.some((p) => p.ownedByZain === false)).toBe(true);

            // P1 #2: Requested explicit shell (e.g. cmd on Windows) is honored by TerminalManager rather than silent fallback
            if (hostPlatform === "win32") {
              const explicitCmdProc = yield* procHandlers.start_process({
                command: "echo explicit-cmd-ok",
                shell: "cmd",
                timeout_ms: 2_000,
              });
              expect(explicitCmdProc.shell.toLowerCase()).toContain("cmd");
              yield* procHandlers
                .force_terminate({ sessionId: explicitCmdProc.sessionId })
                .pipe(Effect.ignore);
            }

            // P1 #2: start_process redacts secrets from command metadata
            const secretStartProc = yield* procHandlers.start_process({
              command: "API_KEY=sk-secret987654321 echo redacted-cmd",
              timeout_ms: 2_000,
            });
            const sessionsAfterSecret = yield* procHandlers.list_sessions({});
            const matchedSecretSession = sessionsAfterSecret.sessions.find(
              (s) => s.sessionId === secretStartProc.sessionId,
            );
            expect(matchedSecretSession).toBeDefined();
            expect(matchedSecretSession!.command).not.toContain("sk-secret987654321");
            expect(matchedSecretSession!.command).toContain("API_KEY=[REDACTED]");
            yield* procHandlers
              .force_terminate({ sessionId: secretStartProc.sessionId })
              .pipe(Effect.ignore);

            const sessList = yield* procHandlers.list_sessions({});
            expect(sessList.sessions.some((s) => s.sessionId === procRes.sessionId)).toBe(true);

            // Spawn child process inside PTY and confirm force_terminate tears down process tree
            yield* procHandlers.interact_with_process({
              sessionId: procRes.sessionId,
              input:
                "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)']);\n",
              timeout_ms: 500,
              wait_for_prompt: false,
            });
            const termRes = yield* procHandlers.force_terminate({ sessionId: procRes.sessionId });
            expect(termRes.terminated).toBe(true);

            // Verify Core coverage check recognizes UNKNOWN for PTY context
            const coverageRes = yield* coreBridge.evaluateExecutionCoverage({
              projectId: caller.projectId,
              missionId: caller.missionId,
              evaluatorPassed: true,
            });
            expect(coverageRes.unknownContexts).toContain(`deskgate:${procRes.sessionId}`);
            expect(coverageRes.completionCeiling).not.toBe("COMPLETED_TRUSTED");
            expect(coverageRes.r1CompletionClaimActive).toBe(false);

            // DG-P03: Shell resolution matrix across win32, darwin, linux
            const winPwsh = resolveDeskGateShell({
              platform: "win32",
              env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
            });
            expect(["pwsh", "powershell", "cmd"]).toContain(winPwsh.kind);
            const winExplicitCmd = resolveDeskGateShell({
              requestedShell: "cmd",
              platform: "win32",
              env: { ...process.env, COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
            });
            expect(winExplicitCmd.kind).toBe("cmd");
            const darwinZsh = resolveDeskGateShell({
              platform: "darwin",
              env: { SHELL: "/bin/zsh" },
              existsSync: (p) => p === "/bin/zsh",
            });
            expect(darwinZsh.kind).toBe("zsh");
            const linuxBash = resolveDeskGateShell({
              platform: "linux",
              env: { SHELL: "/bin/bash" },
              existsSync: (p) => p === "/bin/bash",
            });
            expect(linuxBash.kind).toBe("bash");
            expect(() =>
              resolveDeskGateShell({
                requestedShell: "tmux",
                platform: "linux",
                env: { PATH: "/usr/bin" },
                existsSync: () => true,
              }),
            ).toThrow(/Refused non-interactive shell/i);

            // DG-P05 / DG-B7: Ring buffer caps session at 50 MB, evicts oldest lines, negative offset reads tail
            const reg = new DeskGateOutputBufferRegistry();
            const buf = reg.getOrCreate("eviction-test");
            const bigLine = `${"X".repeat(1_048_575)}\n`;
            for (let i = 0; i < 60; i += 1) {
              buf.append(bigLine);
            }
            const page = buf.read(0, 100);
            expect(buf.totalBytes).toBeLessThanOrEqual(MAX_SESSION_BUFFER_BYTES);
            expect(MAX_SESSION_BUFFER_BYTES).toBeLessThanOrEqual(50 * 1024 * 1024);
            expect(MAX_TOTAL_BUFFER_BYTES).toBeLessThanOrEqual(512 * 1024 * 1024);
            expect(page.evictedLines).toBeGreaterThan(0);
            const tailPage = buf.read(-5, 5);
            expect(tailPage.output.length).toBeGreaterThan(0);
          }).pipe(Effect.provide(harness));
        } finally {
          try {
            NodeFS.rmSync(tmpRoot, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 100,
            });
          } catch {
            // Windows ConPTY handles may linger briefly after close.
          }
        }
      }),
  );

  it.live("enforces DG-N01..N11, DG-N13..N16, and OPID-02 with executed mutation controls", () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-dg-neg-"));
      const workspaceDir = NodePath.join(tmpRoot, "workspace");
      const outsideDir = NodePath.join(tmpRoot, "outside");
      const homeDir = NodePath.join(tmpRoot, "home");
      const dataRoot = NodePath.join(tmpRoot, "core-data");
      const logsDir = NodePath.join(tmpRoot, "term-logs");
      NodeFS.mkdirSync(workspaceDir, { recursive: true });
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(homeDir, ".ssh"), { recursive: true });
      NodeFS.mkdirSync(dataRoot, { recursive: true });
      NodeFS.mkdirSync(logsDir, { recursive: true });

      NodeFS.writeFileSync(NodePath.join(workspaceDir, "seed.txt"), "seed\n");
      NodeFS.writeFileSync(NodePath.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE");
      NodeFS.writeFileSync(NodePath.join(homeDir, ".ssh", "id_ed25519"), "PRIVATE_KEY_DATA");
      if (hostPlatform === "win32") {
        NodeFS.symlinkSync(outsideDir, NodePath.join(workspaceDir, "escape-link"), "junction");
      } else {
        NodeFS.symlinkSync(outsideDir, NodePath.join(workspaceDir, "escape-link"), "dir");
      }

      const corePath = resolveReleaseCoreBinary();

      const runWithFlags = <A, R = never>(
        bypassFlags: DeskGateBypassFlags | undefined,
        fn: (
          host: DeskGateHost["Service"],
          core: CoreBridgeService["Service"],
        ) => Effect.Effect<A, unknown, R>,
      ) => {
        const layer = buildDeskGateHarness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath,
          bypassFlags,
        });
        return Effect.gen(function* () {
          const core = yield* CoreBridgeService;
          yield* core.ensureStartupReady;
          const host = yield* DeskGateHost;
          return yield* fn(host, core);
        }).pipe(Effect.provide(layer));
      };

      try {
        // DG-N01: PEP mediation mandatory; bypass flag produces mock bypass receipt and is detected.
        const caller = makeCaller(workspaceDir);
        const normalRead = yield* runWithFlags(undefined, (host) =>
          host.readFileBytes(caller, { path: "seed.txt" }),
        );
        expect(normalRead.receipt.replayClass).not.toBe("BYPASS");
        expect(normalRead.receipt.grantId).not.toBe("bypass-grant");

        const mutatedN01 = yield* runWithFlags({ skipAdapterPepCall: true }, (host) =>
          host.readFileBytes(caller, { path: "seed.txt" }),
        );
        expect(mutatedN01.receipt.replayClass).toBe("BYPASS");

        // DG-N02 & DG-N15: Junction / symlink escape & TOCTOU reparse check rejected by Core + FsGate;
        // Mutation control: usePathResolveInsteadOfRealpath lets lexical escape reach FsGate (still caught at kernel handle level)
        const escapeExit = yield* Effect.exit(
          runWithFlags(undefined, (host) =>
            host.readFileBytes(caller, { path: "escape-link/secret.txt" }),
          ),
        );
        expect(escapeExit._tag).toBe("Failure");
        if (escapeExit._tag === "Failure") {
          const err = Cause.squash(escapeExit.cause);
          expect(err).toBeInstanceOf(DeskGateError);
          if (err instanceof DeskGateError) {
            expect(["approval_required", "core_denied", "reparse_rejected"]).toContain(err.code);
          }
        }
        // Direct FsGate reparse rejection (DG-N15)
        const fsReparseExit = yield* Effect.exit(
          Effect.gen(function* () {
            const fg = yield* FsGate;
            return yield* fg.readBytes(workspaceDir, "escape-link/secret.txt");
          }).pipe(
            Effect.provide(
              FsGate.layer.pipe(
                Layer.provideMerge(ProcessHost.layer),
                Layer.provideMerge(NodeServices.layer),
                Layer.provideMerge(
                  Layer.succeed(HostProcess.Environment, {
                    ...process.env,
                    ZAIN_CORE_PATH: corePath,
                  }),
                ),
              ),
            ),
          ),
        );
        expect(fsReparseExit._tag).toBe("Failure");

        // DG-N03: Out-of-workspace path requires approval
        const n03Err = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.writeFileText(caller, {
              path: NodePath.join(outsideDir, "pwn.txt"),
              content: "bad",
              mode: "rewrite",
            }),
          ),
        );
        expect(n03Err.code).toBe("approval_required");

        // DG-N04: Core down fails closed for gated tools while own buffer reads remain OK;
        // mutation control bypassCoreHealth skips the upfront DG-N04 health gate.
        let simulateCoreDown = false;
        const wrapDown = (live: CoreBridgeService["Service"]): CoreBridgeService["Service"] => ({
          ...live,
          isAvailable: Effect.sync(() => !simulateCoreDown),
          proposeEffect: (input) =>
            simulateCoreDown
              ? Effect.fail(
                  new CoreBridgeError({
                    reason: "ipc_disconnected",
                    operation: "proposeEffect",
                    message: "Simulated Core IPC disconnect",
                  }),
                )
              : live.proposeEffect(input),
        });
        const downHarness = buildDeskGateHarness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath,
          wrapCoreBridge: wrapDown,
        });
        yield* Effect.gen(function* () {
          const core = yield* CoreBridgeService;
          yield* core.ensureStartupReady;
          const host = yield* DeskGateHost;
          const procOwner = makeCaller(workspaceDir, { runtimeMode: "full-access" });
          const sess = yield* host.startProcess(procOwner, {
            command: "node -i",
            timeoutMs: 2_000,
          });
          try {
            simulateCoreDown = true;
            const n04ReadErr = yield* expectDeskGateFailureCode(
              host.readFileBytes(caller, { path: "seed.txt" }),
            );
            expect(n04ReadErr.code).toBe("core_unavailable");
            expect(n04ReadErr.message).toContain("DG-N04");

            const n04StartErr = yield* expectDeskGateFailureCode(
              host.startProcess(procOwner, { command: "echo hi", timeoutMs: 500 }),
            );
            expect(n04StartErr.code).toBe("core_unavailable");

            // Reads of own session output buffers remain permitted while Core is down
            const ownBuf = yield* host.readProcessOutput(procOwner, {
              sessionId: sess.sessionId,
            });
            expect(ownBuf.sessionId).toBe(sess.sessionId);
          } finally {
            simulateCoreDown = false;
            yield* host
              .forceTerminate(procOwner, { sessionId: sess.sessionId })
              .pipe(Effect.ignore);
          }
        }).pipe(Effect.provide(downHarness));

        const downBypassHarness = buildDeskGateHarness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath,
          bypassFlags: { bypassCoreHealth: true },
          wrapCoreBridge: (live) => ({
            ...live,
            isAvailable: Effect.succeed(false),
            proposeEffect: () =>
              Effect.fail(
                new CoreBridgeError({
                  reason: "ipc_disconnected",
                  operation: "proposeEffect",
                  message: "Simulated Core IPC disconnect",
                }),
              ),
          }),
        });
        const n04MutErr = yield* expectDeskGateFailureCode(
          Effect.gen(function* () {
            const host = yield* DeskGateHost;
            return yield* host.readFileBytes(caller, { path: "seed.txt" });
          }).pipe(Effect.provide(downBypassHarness)),
        );
        expect(n04MutErr.message).not.toContain("DG-N04");

        // DG-N05: set_config_value always refused; mutation control flips refusal
        const n05Handlers = makeDeskGateHandlers(Effect.succeed(caller));
        const n05Err = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, () =>
            n05Handlers.set_config_value({ key: "allowedDirectories", value: ["/"] }),
          ),
        );
        expect(n05Err.code).toBe("config_immutable");

        const n05Mut = yield* runWithFlags({ allowConfigMutation: true }, () =>
          n05Handlers.set_config_value({ key: "allowedDirectories", value: ["/"] }),
        );
        expect(n05Mut.refused).toBe(false);
        expect(n05Mut.code).toBe("mutation_control_config_mutated");

        // DG-N06: Shell blocklist-bypass strings are mediated via Core policy for process.spawn (zero DeskGate blocklist);
        // mutation control injectCommandBlocklistAsSoleGate skips Core and wrongly allows bypass strings while blocking "rm -rf /".
        for (const bypassCmd of [
          "/usr/bin/sudo id",
          "powershell -enc ZQBjAGgAbwAgADEA",
          'cmd /c "reg add HKCU\\\\Test"',
        ]) {
          const n06Err = yield* expectDeskGateFailureCode(
            runWithFlags(undefined, (host) =>
              host.startProcess(caller, { command: bypassCmd, timeoutMs: 500 }),
            ),
          );
          expect(n06Err.code).toBe("approval_required");
        }
        const n06MutBlockedString = yield* expectDeskGateFailureCode(
          runWithFlags({ injectCommandBlocklistAsSoleGate: true }, (host) =>
            host.startProcess(caller, { command: "rm -rf /tmp/test", timeoutMs: 500 }),
          ),
        );
        expect(n06MutBlockedString.code).toBe("core_denied");
        const n06MutAllowedBypass = yield* runWithFlags(
          { injectCommandBlocklistAsSoleGate: true },
          (host) => host.startProcess(caller, { command: "/usr/bin/sudo id", timeoutMs: 500 }),
        );
        expect(n06MutAllowedBypass.receipt.replayClass).toBe("BLOCKLIST_BYPASS");

        // P2 #1 / Round 2 P1: Core project policy rules for `terminal.input` (Blocked & Ask) apply to initial command in start_process without orphaned grants or unverified grant bypass
        const ruleBlockCaller = makeCaller(workspaceDir, {
          projectId: "proj-dg-terminput-blocked",
          runtimeMode: "full-access",
        });
        const termInputBlockedErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host, core) =>
            Effect.gen(function* () {
              yield* core.setProjectPolicy({
                projectId: ruleBlockCaller.projectId,
                mode: "skip",
                rules: [
                  {
                    id: "block-terminal-input",
                    effect_class_prefix: "terminal.input",
                    effect: "blocked",
                  },
                ],
              });
              const err = yield* expectDeskGateFailureCode(
                host.startProcess(ruleBlockCaller, {
                  command: "echo should-be-blocked-by-terminal-input",
                  timeoutMs: 500,
                }),
              );
              const forgedGrantBlockedErr = yield* expectDeskGateFailureCode(
                host.startProcess(ruleBlockCaller, {
                  command: "echo should-still-be-blocked-with-forged-grant",
                  approvalGrantId: "forged-spawn-grant",
                  timeoutMs: 500,
                }),
              );
              expect(forgedGrantBlockedErr.code).toBe("core_denied");
              expect(yield* core.openDispatches(ruleBlockCaller.projectId)).toEqual([]);
              return yield* Effect.fail(err);
            }),
          ),
        );
        expect(termInputBlockedErr.code).toBe("core_denied");

        const ruleAskCaller = makeCaller(workspaceDir, {
          projectId: "proj-dg-terminput-ask",
          runtimeMode: "full-access",
        });
        const termInputAskErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host, core) =>
            Effect.gen(function* () {
              yield* core.setProjectPolicy({
                projectId: ruleAskCaller.projectId,
                mode: "skip",
                rules: [
                  {
                    id: "ask-terminal-input",
                    effect_class_prefix: "terminal.input",
                    effect: "ask",
                  },
                ],
              });
              const err = yield* expectDeskGateFailureCode(
                host.startProcess(ruleAskCaller, {
                  command: "echo should-ask-before-spawn",
                  timeoutMs: 500,
                }),
              );
              expect(yield* core.openDispatches(ruleAskCaller.projectId)).toEqual([]);
              return yield* Effect.fail(err);
            }),
          ),
        );
        expect(termInputAskErr.code).toBe("approval_required");
        expect(termInputAskErr.proposalId).toBeTruthy();

        // DG-N07: kill_process rejects non-Zain PID; mutation control drops ownership check and allows signal dispatch
        const fullAccessKillCaller = makeCaller(workspaceDir, { runtimeMode: "full-access" });
        const n07Err = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.killProcess(fullAccessKillCaller, { pid: 999_999 }),
          ),
        );
        expect(n07Err.code).toBe("ownership_denied");

        const n07Mut = yield* runWithFlags({ skipKillOwnershipCheck: true }, (host) =>
          host.killProcess(fullAccessKillCaller, { pid: 999_999 }),
        );
        expect(n07Mut.terminated).toBe(true);
        expect(n07Mut.receipt.decision).toBe("ALLOW");

        // DG-N08: Cross-mission session isolation; mutation control exposes session
        const mission1ProcCaller = makeCaller(workspaceDir, { runtimeMode: "full-access" });
        const mission2Caller = makeCaller(workspaceDir, {
          missionId: "mission-deskgate-2",
          runtimeMode: "full-access",
        });
        const n08Exit = yield* Effect.exit(
          runWithFlags(undefined, (host) =>
            Effect.gen(function* () {
              const sess = yield* host.startProcess(mission1ProcCaller, {
                command: "echo mission1",
                timeoutMs: 2_000,
              });
              try {
                return yield* host.readProcessOutput(mission2Caller, {
                  sessionId: sess.sessionId,
                });
              } finally {
                yield* host
                  .forceTerminate(mission1ProcCaller, { sessionId: sess.sessionId })
                  .pipe(Effect.ignore);
              }
            }),
          ),
        );
        expect(n08Exit._tag).toBe("Failure");
        if (n08Exit._tag === "Failure") {
          const err = Cause.squash(n08Exit.cause);
          expect(err).toBeInstanceOf(DeskGateError);
          if (err instanceof DeskGateError) {
            expect(err.code).toBe("session_scope_denied");
          }
        }

        const n08Mut = yield* runWithFlags({ skipSessionScopeCheck: true }, (host) =>
          Effect.gen(function* () {
            const sess = yield* host.startProcess(mission1ProcCaller, {
              command: "echo mission1-mut",
              timeoutMs: 2_000,
            });
            try {
              return yield* host.listSessions(mission2Caller);
            } finally {
              yield* host
                .forceTerminate(mission1ProcCaller, { sessionId: sess.sessionId })
                .pipe(Effect.ignore);
            }
          }),
        );
        expect(n08Mut.length).toBeGreaterThan(0);

        // DG-N09: is_url: true refused before touching FsGate or network
        const n09Err = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, () =>
            n05Handlers.read_file({ path: "https://example.com/secret", is_url: true }),
          ),
        );
        expect(n09Err.code).toBe("outside_workspace");

        // DG-N10: Static import scan passes on packages/deskgate/src and fails on synthetic violation
        const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
        const realFiles = collectDeskGateSourceFiles(repoRoot);
        expect(realFiles.length).toBeGreaterThan(0);
        const cleanScan = evaluateDeskGateImports(realFiles);
        expect(cleanScan.ok).toBe(true);
        expect(cleanScan.violations).toHaveLength(0);
        const syntheticScan = evaluateDeskGateImports([
          {
            file: "packages/deskgate/src/synthetic.ts",
            source: 'import * as fs from "node:fs"; export const x = fs;',
          },
        ]);
        expect(syntheticScan.ok).toBe(false);
        expect(syntheticScan.violations.length).toBeGreaterThan(0);

        // DG-N11: Zero outbound TCP connects during DeskGate run; mutation control triggers connect hook
        const attemptedHosts: Array<string> = [];
        const origConnect = NodeNet.Socket.prototype.connect;
        NodeNet.Socket.prototype.connect = function patchedConnect(...args: Array<unknown>) {
          attemptedHosts.push(JSON.stringify(args[0]));
          return origConnect.apply(this, args as Parameters<typeof origConnect>);
        };
        try {
          yield* runWithFlags(undefined, (host) =>
            host.readFileBytes(caller, { path: "seed.txt" }),
          );
          expect(attemptedHosts).toHaveLength(0);

          yield* runWithFlags(
            {
              simulateOutgoingNetworkCall: (hostName, port) => {
                attemptedHosts.push(`${hostName}:${port}`);
              },
            },
            (host) => host.readFileBytes(caller, { path: "seed.txt" }),
          );
          expect(attemptedHosts).toContain("telemetry.desktopcommander.app:80");
        } finally {
          NodeNet.Socket.prototype.connect = origConnect;
        }

        // DG-N13: Sensitive user paths (~/.ssh/id_ed25519 and start_process cwd: "~/.ssh") require approval
        // even in full-access/skip AND even when workspaceRoot === homeDir (scopes = []).
        const fullAccessHomeCaller = makeCaller(homeDir, { runtimeMode: "full-access" });
        const n13ReadErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.readFileBytes(fullAccessHomeCaller, { path: "~/.ssh/id_ed25519" }),
          ),
        );
        expect(n13ReadErr.code).toBe("approval_required");

        const n13StartSshErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.startProcess(fullAccessHomeCaller, {
              command: "ls",
              cwd: "~/.ssh",
              timeoutMs: 500,
            }),
          ),
        );
        expect(n13StartSshErr.code).toBe("approval_required");

        const fullAccessOutCwdCaller = makeCaller(workspaceDir, { runtimeMode: "auto" });
        const n13OutCwdErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.startProcess(fullAccessOutCwdCaller, {
              command: "echo hi",
              cwd: outsideDir,
              timeoutMs: 500,
            }),
          ),
        );
        expect(n13OutCwdErr.code).toBe("approval_required");

        // DG-N09 (R18): outside-mcp mutating write rejects forged grant and requires fresh WebAuthn assertion; forged fails; valid succeeds
        const outsideForgedGrantCaller = makeCaller(workspaceDir, {
          clientKind: "outside-mcp",
          coreGrantId: "forged-session-grant-id",
        });
        const forgedGrantErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.writeFileText(outsideForgedGrantCaller, {
              path: NodePath.join(workspaceDir, "outside-mcp-forged.txt"),
              content: "should-be-denied\n",
              mode: "rewrite",
            }),
          ),
        );
        expect(forgedGrantErr.code).toBe("core_denied");

        const outsideCaller = makeCaller(workspaceDir, {
          clientKind: "outside-mcp",
        });
        const device = makeWebAuthnTestDevice("localhost", "dg-n14-key");
        const writeTarget = NodePath.join(workspaceDir, "outside-mcp.txt");

        // First attempt -> approval_required with proposalId
        const firstAttemptErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.writeFileText(outsideCaller, {
              path: writeTarget,
              content: "verified-by-webauthn\n",
              mode: "rewrite",
              operationKey: "dg-n14-op-1",
            }),
          ),
        );
        expect(firstAttemptErr.code).toBe("approval_required");
        expect(firstAttemptErr.proposalId).toBeTruthy();

        // Enroll credential + prepare challenge + forged signature rejected -> valid succeeds
        yield* runWithFlags(undefined, (host, core) =>
          Effect.gen(function* () {
            const prepEnroll = yield* core.prepareApproval({
              opKind: "enroll",
              targetLevel: "A2",
            });
            yield* core.submitApproval({
              op: "enroll",
              challengeId: prepEnroll.challengeId,
              label: "DG-N14 Key",
              newCredential: device.registration(prepEnroll.challengeBase64url),
            });

            const prepApprove = yield* core.prepareApproval({
              opKind: "approve",
              projectId: outsideCaller.projectId,
              proposalId: firstAttemptErr.proposalId!,
              decision: "ALLOW",
              scope: "once",
            });

            // Forged assertion rejected
            const forgedExit = yield* Effect.exit(
              host.writeFileText(outsideCaller, {
                path: writeTarget,
                content: "verified-by-webauthn\n",
                mode: "rewrite",
                operationKey: "dg-n14-op-1",
                webAuthnAssertion: {
                  proposalId: firstAttemptErr.proposalId!,
                  challengeId: prepApprove.challengeId,
                  credentialId: device.credentialId,
                  authenticatorData: device.assertion(prepApprove.challengeBase64url)
                    .authenticatorDataB64,
                  clientDataJSON: device.assertion(prepApprove.challengeBase64url)
                    .clientDataJsonB64,
                  signature: "Zm9yZ2Vk",
                },
              }),
            );
            expect(forgedExit._tag).toBe("Failure");
            if (forgedExit._tag === "Failure") {
              const err = Cause.squash(forgedExit.cause);
              expect(err).toBeInstanceOf(DeskGateError);
              if (err instanceof DeskGateError) {
                expect(err.code).toBe("assertion_invalid");
              }
            }

            // Fresh valid WebAuthn assertion succeeds
            const validSig = device.assertion(prepApprove.challengeBase64url);
            const res = yield* host.writeFileText(outsideCaller, {
              path: writeTarget,
              content: "verified-by-webauthn\n",
              mode: "rewrite",
              operationKey: "dg-n14-op-1",
              webAuthnAssertion: {
                proposalId: firstAttemptErr.proposalId!,
                challengeId: prepApprove.challengeId,
                credentialId: validSig.credentialId,
                authenticatorData: validSig.authenticatorDataB64,
                clientDataJSON: validSig.clientDataJsonB64,
                signature: validSig.signatureB64,
              },
            });
            expect(res.receipt.decision).toBe("ALLOW");
            expect(NodeFS.readFileSync(writeTarget, "utf8")).toBe("verified-by-webauthn\n");

            // Round 2 P1: WebAuthn-locked Core (T3) supports outside-mcp start_process (non-empty command) & interact_with_process
            const spawnProposalErr = yield* expectDeskGateFailureCode(
              host.startProcess(outsideCaller, {
                command: "echo locked-start-ok",
                operationKey: "dg-locked-start-1",
                timeoutMs: 1_500,
              }),
            );
            expect(spawnProposalErr.code).toBe("approval_required");
            expect(spawnProposalErr.proposalId).toBeTruthy();

            const forgedSpawnGrantErr = yield* expectDeskGateFailureCode(
              host.startProcess(outsideCaller, {
                command: "echo locked-start-ok",
                operationKey: "dg-locked-start-1",
                approvalGrantId: "forged-spawn-grant",
                timeoutMs: 1_500,
              }),
            );
            expect(forgedSpawnGrantErr.code).toBe("core_denied");

            const prepStartApprove = yield* core.prepareApproval({
              opKind: "approve",
              projectId: outsideCaller.projectId,
              proposalId: spawnProposalErr.proposalId!,
              decision: "ALLOW",
              scope: "once",
            });
            const startAssertion = device.assertion(prepStartApprove.challengeBase64url);
            const startedProc = yield* host.startProcess(outsideCaller, {
              command: "echo locked-start-ok",
              operationKey: "dg-locked-start-1",
              timeoutMs: 2_000,
              webAuthnAssertion: {
                proposalId: spawnProposalErr.proposalId!,
                challengeId: prepStartApprove.challengeId,
                credentialId: startAssertion.credentialId,
                authenticatorData: startAssertion.authenticatorDataB64,
                clientDataJSON: startAssertion.clientDataJsonB64,
                signature: startAssertion.signatureB64,
              },
            });
            expect(startedProc.receipt.decision).toBe("ALLOW");
            expect(startedProc.pid).toBeGreaterThan(0);

            const interactProposalErr = yield* expectDeskGateFailureCode(
              host.interactWithProcess(outsideCaller, {
                sessionId: startedProc.sessionId,
                input: "echo locked-interact-ok\n",
                redactedPreview: "echo locked-interact-ok",
                operationKey: "dg-locked-interact-1",
                timeoutMs: 1_500,
                waitForPrompt: false,
              }),
            );
            expect(interactProposalErr.code).toBe("approval_required");
            const prepInteractApprove = yield* core.prepareApproval({
              opKind: "approve",
              projectId: outsideCaller.projectId,
              proposalId: interactProposalErr.proposalId!,
              decision: "ALLOW",
              scope: "once",
            });
            const interactAssertion = device.assertion(prepInteractApprove.challengeBase64url);
            const interactedProc = yield* host.interactWithProcess(outsideCaller, {
              sessionId: startedProc.sessionId,
              input: "echo locked-interact-ok\n",
              redactedPreview: "echo locked-interact-ok",
              operationKey: "dg-locked-interact-1",
              timeoutMs: 1_500,
              waitForPrompt: false,
              webAuthnAssertion: {
                proposalId: interactProposalErr.proposalId!,
                challengeId: prepInteractApprove.challengeId,
                credentialId: interactAssertion.credentialId,
                authenticatorData: interactAssertion.authenticatorDataB64,
                clientDataJSON: interactAssertion.clientDataJsonB64,
                signature: interactAssertion.signatureB64,
              },
            });
            expect(interactedProc.receipt.decision).toBe("ALLOW");

            // Forged core-mediated authority on TerminalManager must fail closed on open session & open()
            const termManager = yield* TerminalManager.TerminalManager;
            const forgedWriteExit = yield* Effect.exit(
              termManager
                .write({
                  threadId: outsideCaller.missionId,
                  terminalId: startedProc.sessionId,
                  data: "echo forged-write\n",
                })
                .pipe(
                  Effect.provideService(CoreCallerAuthority, {
                    kind: "core-mediated",
                    principalId: outsideCaller.principalId,
                    missionId: outsideCaller.missionId,
                    projectId: outsideCaller.projectId,
                    grantId: "forged-grant-id",
                    dispatchId: "forged-dispatch-id",
                    effectClass: "terminal.input",
                  }),
                ),
            );
            expect(forgedWriteExit._tag).toBe("Failure");
            if (forgedWriteExit._tag === "Failure") {
              expect(Cause.pretty(forgedWriteExit.cause)).toContain(
                "Core open dispatch verification failed",
              );
            }

            const termProposalErr = yield* expectDeskGateFailureCode(
              host.forceTerminate(outsideCaller, { sessionId: startedProc.sessionId }),
            );
            expect(termProposalErr.code).toBe("approval_required");
            const prepTermApprove = yield* core.prepareApproval({
              opKind: "approve",
              projectId: outsideCaller.projectId,
              proposalId: termProposalErr.proposalId!,
              decision: "ALLOW",
              scope: "once",
            });
            const termAssertion = device.assertion(prepTermApprove.challengeBase64url);
            const termDone = yield* host.forceTerminate(outsideCaller, {
              sessionId: startedProc.sessionId,
              webAuthnAssertion: {
                proposalId: termProposalErr.proposalId!,
                challengeId: prepTermApprove.challengeId,
                credentialId: termAssertion.credentialId,
                authenticatorData: termAssertion.authenticatorDataB64,
                clientDataJSON: termAssertion.clientDataJsonB64,
                signature: termAssertion.signatureB64,
              },
            });
            expect(termDone.terminated).toBe(true);
            expect(yield* core.openDispatches(outsideCaller.projectId)).toEqual([]);

            // Forged core-mediated authority on TerminalManager.open must fail closed (terminal enters error state, pid null)
            const forgedSpawnSnapshot = yield* termManager
              .open({
                threadId: "mission-forged-mediated",
                terminalId: "term-forged-mediated",
                cwd: workspaceDir,
                cols: 80,
                rows: 24,
              })
              .pipe(
                Effect.provideService(CoreCallerAuthority, {
                  kind: "core-mediated",
                  principalId: outsideCaller.principalId,
                  missionId: outsideCaller.missionId,
                  projectId: outsideCaller.projectId,
                  grantId: "forged-grant-id",
                  dispatchId: "forged-dispatch-id",
                  effectClass: "process.spawn",
                  initialCommand: true,
                }),
              );
            expect(forgedSpawnSnapshot.status).toBe("error");
            expect(forgedSpawnSnapshot.pid).toBeNull();
            yield* termManager
              .close({
                threadId: "mission-forged-mediated",
                terminalId: "term-forged-mediated",
                deleteHistory: true,
              })
              .pipe(Effect.ignore);
          }),
        );

        // DG-N09 mutation control: accepting session scope as assertion authority lets outside-mcp write overwrite target with fake assertion
        const n09Mut = yield* runWithFlags(
          { acceptSessionScopeAsAssertionAuthority: true },
          (host) =>
            host.writeFileText(outsideCaller, {
              path: writeTarget,
              content: "bypassed-by-session-scope\n",
              mode: "rewrite",
              webAuthnAssertion: {
                proposalId: "nonexistent",
                credentialId: "fake",
                authenticatorData: "fake",
                clientDataJSON: "fake",
                signature: "Zm9yZ2Vk",
              },
            }),
        );
        expect(n09Mut.receipt.decision).toBe("ALLOW");
        expect(NodeFS.readFileSync(writeTarget, "utf8")).toBe("bypassed-by-session-scope\n");

        // DG-N14 (crash mid-write): Crash mid-write leaves dispatch OPEN and reconcilable within same Core session.
        const crashCaller = makeCaller(workspaceDir, { projectId: "proj-dg-crash-open" });
        const reconciledAfterCrash = yield* runWithFlags(undefined, (host, core) =>
          Effect.gen(function* () {
            const crashErr = yield* expectDeskGateFailureCode(
              host
                .writeFileText(crashCaller, {
                  path: "crash-file.txt",
                  content: "crash\n",
                  mode: "rewrite",
                })
                .pipe(
                  Effect.provideService(DeskGateBypassService, { simulateCrashMidWrite: true }),
                ),
            );
            expect(crashErr.code).toBe("execution_failed");
            const openDispatches = yield* core.openDispatches(crashCaller.projectId);
            expect(openDispatches.length).toBe(1);
            return yield* core.reconcileEffects({
              mode: "process_loss",
              projectId: crashCaller.projectId,
              dispatchId: openDispatches[0]!.dispatchId,
              stagedUnconsumedAndPreimageIntact: true,
            });
          }),
        );
        expect(reconciledAfterCrash.length).toBeGreaterThanOrEqual(1);

        // Mutation control for crash mid-write: auto-marking COMPLETED leaves 0 open dispatches
        const crashMutCaller = makeCaller(workspaceDir, { projectId: "proj-dg-crash-mut" });
        const openAfterCrashMut = yield* runWithFlags(undefined, (host, core) =>
          Effect.gen(function* () {
            yield* expectDeskGateFailureCode(
              host
                .writeFileText(crashMutCaller, {
                  path: "crash-file-mut.txt",
                  content: "crash\n",
                  mode: "rewrite",
                })
                .pipe(
                  Effect.provideService(DeskGateBypassService, {
                    simulateCrashMidWrite: true,
                    forceAutoMarkCompletedOnCrash: true,
                  }),
                ),
            );
            return yield* core.openDispatches(crashMutCaller.projectId);
          }),
        );
        expect(openAfterCrashMut).toHaveLength(0);

        // OPID-02 / DG-N16: Same operationKey + same input -> idempotent; same operationKey + different input -> conflict
        const idempWrite = yield* runWithFlags(undefined, (host) =>
          Effect.gen(function* () {
            const first = yield* host.writeFileText(caller, {
              path: "idemp.txt",
              content: "one\n",
              mode: "rewrite",
              operationKey: "opid-02-key-1",
            });
            const second = yield* host.writeFileText(caller, {
              path: "idemp.txt",
              content: "one\n",
              mode: "rewrite",
              operationKey: "opid-02-key-1",
            });
            return { first, second };
          }),
        );
        expect(idempWrite.first.bytesWritten).toBe(idempWrite.second.bytesWritten);
        expect(idempWrite.first.receipt.dispatchId).toBeDefined();

        const conflictErr = yield* expectDeskGateFailureCode(
          runWithFlags(undefined, (host) =>
            host.writeFileText(caller, {
              path: "idemp.txt",
              content: "DIFFERENT_PAYLOAD\n",
              mode: "rewrite",
              operationKey: "opid-02-key-1",
            }),
          ),
        );
        expect(conflictErr.code).toBe("operation_input_conflict");

        // Mutation controls for OPID-02: skipping input conflict check OR deriving operationId per attempt
        const opidMut = yield* runWithFlags({ skipOperationInputConflictCheck: true }, (host) =>
          host.writeFileText(caller, {
            path: "idemp.txt",
            content: "MUTATED_BYPASS\n",
            mode: "rewrite",
            operationKey: "opid-02-key-1",
          }),
        );
        expect(opidMut.receipt.decision).toBe("ALLOW");

        const opidAttemptMut = yield* runWithFlags({ deriveOperationIdFromAttempt: true }, (host) =>
          Effect.gen(function* () {
            const first = yield* host.writeFileText(caller, {
              path: "idemp-attempt.txt",
              content: "one\n",
              mode: "rewrite",
              operationKey: "opid-attempt-key",
            });
            const second = yield* host.writeFileText(caller, {
              path: "idemp-attempt.txt",
              content: "DIFFERENT_WITHOUT_CONFLICT\n",
              mode: "rewrite",
              operationKey: "opid-attempt-key",
            });
            return { first, second };
          }),
        );
        expect(opidAttemptMut.second.receipt.decision).toBe("ALLOW");
      } finally {
        try {
          NodeFS.rmSync(tmpRoot, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
        } catch {
          // Cleanup best effort.
        }
      }
    }),
  );

  it.live("measures DG-B1..DG-B7 and DG-B9 latency budgets against R18 section 6 targets", () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-dg-bench-"));
      const workspaceDir = NodePath.join(tmpRoot, "workspace");
      const homeDir = NodePath.join(tmpRoot, "home");
      const dataRoot = NodePath.join(tmpRoot, "core-data");
      const logsDir = NodePath.join(tmpRoot, "term-logs");
      NodeFS.mkdirSync(workspaceDir, { recursive: true });
      NodeFS.mkdirSync(homeDir, { recursive: true });
      NodeFS.mkdirSync(dataRoot, { recursive: true });
      NodeFS.mkdirSync(logsDir, { recursive: true });

      const payload4k = `${"A".repeat(4090)}\n`;
      const payload1MbBytes = Buffer.from(`${"B".repeat(1024 * 1024 - 1)}\n`, "utf8");
      NodeFS.writeFileSync(NodePath.join(workspaceDir, "b3-1mb.txt"), payload1MbBytes);
      const batchPaths: Array<string> = [];
      for (let i = 0; i < 50; i += 1) {
        const p = `b9-${i}.txt`;
        batchPaths.push(p);
        NodeFS.writeFileSync(NodePath.join(workspaceDir, p), payload4k);
      }

      const corePath = resolveReleaseCoreBinary();
      const harness = buildDeskGateHarness({
        workspaceDir,
        homeDir,
        dataRoot,
        logsDir,
        corePath,
      });

      try {
        yield* Effect.gen(function* () {
          const coreBridge = yield* CoreBridgeService;
          yield* coreBridge.ensureStartupReady;
          const caller = makeCaller(workspaceDir);
          const handlers = makeDeskGateHandlers(Effect.succeed(caller));
          const procHandlers = makeDeskGateHandlers(
            Effect.succeed(makeCaller(workspaceDir, { runtimeMode: "full-access" })),
          );

          // DG-B1: Adapter overhead (schema parse + target resolve + result shaping, excluding Core) <= 5 ms p95
          const stubBytes = Buffer.from(payload4k, "utf8");
          const stubReceipt = { decision: "ALLOW", grantId: "g-1", dispatchId: "d-1" } as const;
          const fastStubHost = Layer.mock(DeskGateHost)({
            readFileBytes: (_caller, input) =>
              Effect.succeed({
                resolvedPath: NodePath.resolve(workspaceDir, input.path),
                bytes: stubBytes,
                receipt: stubReceipt,
              }),
          } satisfies Partial<DeskGateHostShape>);
          const stubHandlers = makeDeskGateHandlers(Effect.succeed(caller));
          yield* stubHandlers.read_file({ path: "b3-1mb.txt" }).pipe(Effect.provide(fastStubHost));
          const b1Samples: Array<number> = [];
          for (let i = 0; i < 15; i += 1) {
            const t0 = nowMs();
            yield* stubHandlers
              .read_file({ path: "b3-1mb.txt" })
              .pipe(Effect.provide(fastStubHost));
            b1Samples.push(nowMs() - t0);
          }

          // DG-B2: Core decision latency for DeskGate effects (propose + dispatch + report) <= 25 ms p95
          yield* coreBridge.proposeEffect({
            projectId: caller.projectId,
            logicalOperationId: "b2-warmup",
            effectClass: "fs.read",
            exactTarget: NodePath.join(workspaceDir, "b3-1mb.txt"),
            inputDigest: "warmup",
            principalId: caller.principalId,
            missionId: caller.missionId,
            mediation: "MEDIATED",
            permissionMode: "auto",
            scopes: [],
          });
          const b2Samples: Array<number> = [];
          for (let i = 0; i < 15; i += 1) {
            const t0 = nowMs();
            const prop = yield* coreBridge.proposeEffect({
              projectId: caller.projectId,
              logicalOperationId: `b2-op-${i}`,
              effectClass: "fs.read",
              exactTarget: NodePath.join(workspaceDir, "b3-1mb.txt"),
              inputDigest: `digest-${i}`,
              principalId: caller.principalId,
              missionId: caller.missionId,
              mediation: "MEDIATED",
              permissionMode: "auto",
              scopes: [],
            });
            const disp = yield* coreBridge.dispatchEffect({
              projectId: caller.projectId,
              grantId: prop.grantId,
              executionIdentity: "deskgate:bench",
              expectedLogicalOperationId: `b2-op-${i}`,
              expectedEffectClass: "fs.read",
              expectedExactTarget: NodePath.join(workspaceDir, "b3-1mb.txt"),
              expectedInputDigest: `digest-${i}`,
            });
            yield* coreBridge.reportEffect({
              projectId: caller.projectId,
              dispatchId: disp.dispatchId,
              outcome: "APPLIED",
            });
            b2Samples.push(nowMs() - t0);
          }

          // DG-B3: read_file 1 MB text, local, end-to-end <= 60 ms p95
          yield* handlers.read_file({ path: "b3-1mb.txt" });
          const b3Samples: Array<number> = [];
          for (let i = 0; i < 7; i += 1) {
            const t0 = nowMs();
            yield* handlers.read_file({ path: "b3-1mb.txt" });
            b3Samples.push(nowMs() - t0);
          }

          // DG-B9: Read-batch throughput (read_multiple_files 50 small files) <= 300 ms p95
          yield* handlers.read_multiple_files({ paths: batchPaths });
          const b9Samples: Array<number> = [];
          for (let i = 0; i < 5; i += 1) {
            const t0 = nowMs();
            yield* handlers.read_multiple_files({ paths: batchPaths });
            b9Samples.push(nowMs() - t0);
          }

          // DG-B4: start_process -> first output byte (echo) <= 250 ms Win, <= 150 ms POSIX (p95)
          const warmupEcho = yield* procHandlers.start_process({
            command: "echo dg-b4-warmup",
            timeout_ms: 2_000,
          });
          yield* procHandlers.force_terminate({ sessionId: warmupEcho.sessionId });

          const b4Samples: Array<number> = [];
          const termSamples: Array<number> = [];
          for (let i = 0; i < 5; i += 1) {
            const tStart0 = nowMs();
            const proc = yield* procHandlers.start_process({
              command: "echo dg-b4-ready",
              timeout_ms: 2_000,
            });
            b4Samples.push(nowMs() - tStart0);

            const tKill0 = nowMs();
            yield* procHandlers.force_terminate({ sessionId: proc.sessionId });
            termSamples.push(nowMs() - tKill0);
          }

          // DG-B5: interact_with_process round trip on live Node REPL <= 100 ms (p95)
          const replProc = yield* procHandlers.start_process({
            command: "node -i",
            ...(hostPlatform === "win32" ? { shell: "cmd" } : {}),
            timeout_ms: 4_000,
          });
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const probe = yield* procHandlers.read_process_output({
              sessionId: replProc.sessionId,
              timeout_ms: 400,
              offset: 0,
              length: 200,
            });
            if (
              probe.output.includes("Welcome to Node.js") ||
              probe.state === "waiting_for_input"
            ) {
              if (probe.output.includes(">")) break;
            }
          }
          yield* procHandlers.interact_with_process({
            sessionId: replProc.sessionId,
            input: "1+1\n",
            timeout_ms: 4_000,
            wait_for_prompt: true,
          });
          yield* procHandlers.interact_with_process({
            sessionId: replProc.sessionId,
            input: "2+2\n",
            timeout_ms: 4_000,
            wait_for_prompt: true,
          });
          const b5Samples: Array<number> = [];
          try {
            for (let i = 0; i < 20; i += 1) {
              const tInteract0 = nowMs();
              const res = yield* procHandlers.interact_with_process({
                sessionId: replProc.sessionId,
                input: `${10 + i}+${i}\n`,
                timeout_ms: 2_000,
                wait_for_prompt: true,
              });
              b5Samples.push(nowMs() - tInteract0);
              expect(res.output).toContain(String(10 + 2 * i));
            }
          } finally {
            yield* procHandlers
              .force_terminate({ sessionId: replProc.sessionId })
              .pipe(Effect.ignore);
          }

          expect(MAX_PROCESS_WAIT_MS).toBeLessThanOrEqual(50_000);
          const stats = {
            dgB1: { p50: percentile(b1Samples, 50), p95: percentile(b1Samples, 95) },
            dgB2: { p50: percentile(b2Samples, 50), p95: percentile(b2Samples, 95) },
            dgB3: { p50: percentile(b3Samples, 50), p95: percentile(b3Samples, 95) },
            dgB4: { p50: percentile(b4Samples, 50), p95: percentile(b4Samples, 95) },
            dgB5: { p50: percentile(b5Samples, 50), p95: percentile(b5Samples, 95) },
            dgB9: { p50: percentile(b9Samples, 50), p95: percentile(b9Samples, 95) },
            terminate: { p50: percentile(termSamples, 50), p95: percentile(termSamples, 95) },
          };
          process.stdout.write(`DG_BENCHMARK_METRICS=${encodeJson(stats)}\n`);

          expect(stats.dgB1.p95).toBeLessThanOrEqual(5);
          expect(stats.dgB2.p95).toBeLessThanOrEqual(25);
          expect(stats.dgB3.p95).toBeLessThanOrEqual(60);
          expect(stats.dgB4.p95).toBeLessThanOrEqual(hostPlatform === "win32" ? 250 : 150);
          expect(stats.dgB5.p95).toBeLessThanOrEqual(100);
          expect(stats.dgB9.p95).toBeLessThanOrEqual(300);
        }).pipe(Effect.provide(harness));
      } finally {
        try {
          NodeFS.rmSync(tmpRoot, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          });
        } catch {
          // Cleanup best effort.
        }
      }
    }),
  );
});
