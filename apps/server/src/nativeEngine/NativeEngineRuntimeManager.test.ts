// @effect-diagnostics nodeBuiltinImport:off - Integration test verifies live zain-engine spawn/shutdown lifecycle via ProcessHost + CoreBridgeService.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import { getNativeEngineStatusSnapshot } from "./NativeEngineInspector.ts";
import { NativeEngineRuntimeManager } from "./NativeEngineRuntimeManager.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";

const hostPlatform = HostProcess.Platform.defaultValue();

function resolveReleaseCoreBinary(): string {
  const candidates = [
    process.env.ZAIN_CORE_PATH,
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      "Compiled release zain-core.exe is required for NativeEngineRuntimeManager tests.",
    );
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
    throw new Error(
      "Compiled release zain-engine.exe is required for NativeEngineRuntimeManager tests.",
    );
  }
  return found;
}

function buildRuntimeManagerTestLayer(options: {
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly dataRoot: string;
  readonly logsDir: string;
  readonly corePath: string;
  readonly enginePath: string;
  readonly initialNativeEngineEnabled?: boolean | undefined;
  readonly envOverrides?: Readonly<NodeJS.ProcessEnv> | undefined;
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
    ...options.envOverrides,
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
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest(
    options.initialNativeEngineEnabled !== undefined
      ? { nativeEngineEnabled: options.initialNativeEngineEnabled }
      : {},
  );
  const deskGateLiveLayer = DeskGateHostLive.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(terminalManagerLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  return NativeEngineRuntimeManager.layer.pipe(
    Layer.provideMerge(deskGateLiveLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(basePlatformLayer),
  );
}

const makeTempHarnessDirs = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-runtime-mgr-"));
    NodeFS.mkdirSync(NodePath.join(root, "workspace"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "home"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "core-data"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "logs"), { recursive: true });
    return root;
  }),
  (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

describe("NativeEngineRuntimeManager", () => {
  it.effect(
    "stays idle when disabled by default, spawns zain-engine on opt-in, and terminates cleanly on opt-out",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const corePath = resolveReleaseCoreBinary();
          const enginePath = resolveReleaseEngineBinary();
          const tmpRoot = yield* makeTempHarnessDirs;

          const layer = buildRuntimeManagerTestLayer({
            workspaceDir: NodePath.join(tmpRoot, "workspace"),
            homeDir: NodePath.join(tmpRoot, "home"),
            dataRoot: NodePath.join(tmpRoot, "core-data"),
            logsDir: NodePath.join(tmpRoot, "logs"),
            corePath,
            enginePath,
          });

          yield* Effect.scoped(
            Effect.gen(function* () {
              const manager = yield* NativeEngineRuntimeManager;
              expect(yield* manager.isEnabled).toBe(false);
              expect(Option.isNone(yield* manager.getActiveService)).toBe(true);
              expect(getNativeEngineStatusSnapshot().daemonRunning).toBe(false);

              const started = yield* manager.syncEnabled(true);
              expect(started).toEqual({ enabled: true, running: true });
              expect(yield* manager.isEnabled).toBe(true);
              expect(getNativeEngineStatusSnapshot().daemonRunning).toBe(true);

              const activeOpt = yield* manager.getActiveService;
              expect(Option.isSome(activeOpt)).toBe(true);
              if (Option.isSome(activeOpt)) {
                yield* activeOpt.value.ping;
              }

              const stopped = yield* manager.syncEnabled(false);
              expect(stopped).toEqual({ enabled: false, running: false });
              expect(yield* manager.isEnabled).toBe(false);
              expect(Option.isNone(yield* manager.getActiveService)).toBe(true);
              expect(getNativeEngineStatusSnapshot().daemonRunning).toBe(false);
            }).pipe(Effect.provide(layer)),
          );
        }),
      ),
  );

  it.effect("fails gracefully without leaking state when zain-engine executable is missing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const corePath = resolveReleaseCoreBinary();
        const tmpRoot = yield* makeTempHarnessDirs;

        const layer = buildRuntimeManagerTestLayer({
          workspaceDir: NodePath.join(tmpRoot, "workspace"),
          homeDir: NodePath.join(tmpRoot, "home"),
          dataRoot: NodePath.join(tmpRoot, "core-data"),
          logsDir: NodePath.join(tmpRoot, "logs"),
          corePath,
          enginePath: NodePath.join(tmpRoot, "missing-zain-engine.exe"),
          envOverrides: {
            CARGO_TARGET_DIR: NodePath.join(tmpRoot, "empty-cargo-target"),
          },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const manager = yield* NativeEngineRuntimeManager;
            const result = yield* manager.syncEnabled(true);
            expect(result.enabled).toBe(true);
            expect(result.running).toBe(false);
            expect(result.error).toContain("Native Engine failed to start");
            expect(yield* manager.isEnabled).toBe(false);
            expect(Option.isNone(yield* manager.getActiveService)).toBe(true);
            expect(getNativeEngineStatusSnapshot().daemonRunning).toBe(false);
          }).pipe(Effect.provide(layer)),
        );
      }),
    ),
  );

  it.effect("auto-starts zain-engine when persisted ServerSettings opt in on startup", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const corePath = resolveReleaseCoreBinary();
        const enginePath = resolveReleaseEngineBinary();
        const tmpRoot = yield* makeTempHarnessDirs;

        const layer = buildRuntimeManagerTestLayer({
          workspaceDir: NodePath.join(tmpRoot, "workspace"),
          homeDir: NodePath.join(tmpRoot, "home"),
          dataRoot: NodePath.join(tmpRoot, "core-data"),
          logsDir: NodePath.join(tmpRoot, "logs"),
          corePath,
          enginePath,
          initialNativeEngineEnabled: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const manager = yield* NativeEngineRuntimeManager;
            // Acquiring getActiveService serializes behind the semaphore until forked startup settles.
            const activeOpt = yield* manager.getActiveService;
            expect(Option.isSome(activeOpt)).toBe(true);
            expect(yield* manager.isEnabled).toBe(true);
            expect(getNativeEngineStatusSnapshot().daemonRunning).toBe(true);
            if (Option.isSome(activeOpt)) {
              const active = activeOpt.value;
              yield* active.ping;
              const created = yield* active.createSession({
                workingDir: tmpRoot,
                systemPrompt: "Runtime manager recovery test",
              });
              yield* active.runtimeCommand({
                sessionId: created.session_id,
                command: "context",
                args: [
                  "append_assistant",
                  JSON.stringify({ content: "checkpointed assistant summary" }),
                ],
              });
              const snapshot = yield* active.exportSessionSnapshot(created.session_id);

              const disabled = yield* manager.syncEnabled(false);
              expect(disabled.running).toBe(false);
              expect(Option.isNone(yield* manager.getActiveService)).toBe(true);

              const reEnabled = yield* manager.syncEnabled(true);
              expect(reEnabled.running).toBe(true);
              const hydrated = yield* manager.recoverAndHydrateSession({ snapshot });
              expect(hydrated.restoredMessages).toBe(1);
              const restartedSvc = Option.getOrThrow(yield* manager.getActiveService);
              const history = yield* restartedSvc.getHistory(hydrated.session.session_id);
              expect(history[0]?.content).toBe("checkpointed assistant summary");
            }
          }).pipe(Effect.provide(layer)),
        );
        expect(getNativeEngineStatusSnapshot().daemonRunning).toBe(false);
      }),
    ),
  );
});
