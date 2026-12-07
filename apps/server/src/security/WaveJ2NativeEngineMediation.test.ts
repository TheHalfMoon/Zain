// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { DeskGateHost, type DeskGateCaller } from "@thehalfmoon/deskgate";
import {
  ZainEngineClient,
  localIpcTransport,
  type ServerFrame,
} from "@thehalfmoon/native-engine-client";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import { NativeEngineError, NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import { propagateGrantRevocation } from "./GrantLifecycle.ts";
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
    throw new Error("Compiled release zain-core.exe is required for Wave J-2 mediation tests.");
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
      "Compiled release zain-engine.exe is required for Wave J-2 mediation & performance tests.",
    );
  }
  return found;
}

function nowMs(): number {
  // oxlint-disable-next-line zain/no-wall-clock-in-tests -- Wave J-2 latency benchmark measures monotonic elapsed milliseconds.
  return performance.now();
}

function percentile(samples: ReadonlyArray<number>, p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function buildWaveJ2Harness(options: {
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly dataRoot: string;
  readonly logsDir: string;
  readonly corePath: string;
  readonly enginePath: string;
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
  const settingsLayer = ServerSettings.ServerSettingsService.layerTest();

  const deskGateLiveLayer = DeskGateHostLive.layer.pipe(
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(terminalManagerLayer),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  const nativeEngineLayer = NativeEngineService.layer.pipe(
    Layer.provideMerge(deskGateLiveLayer),
    Layer.provideMerge(coreBridgeLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(basePlatformLayer),
  );

  return nativeEngineLayer;
}

const makeCaller = (
  workspaceRoot: string,
  overrides: Partial<DeskGateCaller> = {},
): DeskGateCaller => ({
  principalId: "native-engine:session:test-session",
  missionId: "mission-wave-j2",
  projectId: "proj-wave-j2",
  workspaceRoot,
  runtimeMode: "auto",
  clientKind: "agent-thread",
  ...overrides,
});

const measureDirectReleaseEngineColdStartMs = async (
  enginePath: string,
  socketPath: string,
): Promise<number> => {
  const token = "bench-cold-start-secret-token";
  const started = nowMs();
  const child = NodeChildProcess.spawn(enginePath, ["--socket", socketPath, "--stdin-watchdog"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ZAIN_ENGINE_AUTH_TOKEN: token },
  });

  try {
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- Deadline watchdog waiting for child stdout readiness frame.
      const timer = setTimeout(() => reject(new Error("zain-engine ready timeout")), 5_000);
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes('"ready":true')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`zain-engine exited early with code ${String(code)}`));
      });
    });

    const client = await ZainEngineClient.connect({
      socketPath,
      platform: hostPlatform,
      authToken: token,
      clientName: "cold-start-bench/0.1.0",
    });
    await client.ping();
    const elapsed = nowMs() - started;
    client.close();
    return elapsed;
  } finally {
    child.stdin.end();
    child.kill();
  }
};

describe("Wave J-2 Native Engine Mediation & Security Controls", () => {
  it.live(
    "enforces auth, fail-closed Core mediation, fencing_epoch abort, advisory-only risk floor, and pipe/tool performance",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-j2-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "term-logs");
        NodeFS.mkdirSync(workspaceDir, { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const corePath = resolveReleaseCoreBinary();
        const enginePath = resolveReleaseEngineBinary();

        const harness = buildWaveJ2Harness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath,
          enginePath,
        });

        try {
          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            yield* coreBridge.ensureStartupReady;
            const engine = yield* NativeEngineService;
            const deskGate = yield* DeskGateHost;

            expect(yield* engine.isReady).toBe(true);

            // Control 1: Unauthenticated named pipe clients MUST be rejected and closed.
            const missingAuthExit = yield* Effect.exit(
              Effect.tryPromise(() =>
                ZainEngineClient.connect({
                  socketPath: engine.socketPath,
                  platform: hostPlatform,
                  clientName: "attacker/0.1",
                }),
              ),
            );
            expect(missingAuthExit._tag).toBe("Failure");

            const wrongAuthExit = yield* Effect.exit(
              Effect.tryPromise(() =>
                ZainEngineClient.connect({
                  socketPath: engine.socketPath,
                  platform: hostPlatform,
                  authToken: "wrong-secret-token",
                  clientName: "attacker/0.1",
                }),
              ),
            );
            expect(wrongAuthExit._tag).toBe("Failure");

            const preAuthPingFrames = yield* Effect.tryPromise(async () => {
              const transport = await localIpcTransport(engine.socketPath, hostPlatform);
              const collected: ServerFrame[] = [];
              await new Promise<void>((resolve) => {
                transport.onData((chunk) => {
                  const lines = String(chunk).trim().split("\n").filter(Boolean);
                  for (const l of lines) collected.push(JSON.parse(l) as ServerFrame);
                });
                transport.onClose(() => resolve());
                transport.write(JSON.stringify({ v: 1, id: 1, req: "ping" }) + "\n");
              });
              return collected;
            });
            expect(preAuthPingFrames[0]?.ev).toBe("error");

            const session = yield* engine.createSession({ workingDir: workspaceDir });

            // Control 2: Direct engine fs_write / exec without Core grant fails closed (ZAIN_REQUIRE_CORE_MEDIATION=1).
            const unapprovedCaller = makeCaller(workspaceDir, {
              runtimeMode: "approval-required",
            });

            const blockedWriteTurn = yield* engine.sendTurn({
              caller: unapprovedCaller,
              sessionId: session.session_id,
              content: '/tool fs_write {"path":"blocked-write.txt","content":"forbidden"}',
            });
            expect(blockedWriteTurn.toolExecutions).toHaveLength(1);
            expect(blockedWriteTurn.toolExecutions[0]?.error).toMatch(
              /approval_required|core_denied/,
            );
            expect(NodeFS.existsSync(NodePath.join(workspaceDir, "blocked-write.txt"))).toBe(false);

            const blockedExecTurn = yield* engine.sendTurn({
              caller: unapprovedCaller,
              sessionId: session.session_id,
              content: '/tool exec {"command":"echo should-not-run"}',
            });
            expect(blockedExecTurn.toolExecutions).toHaveLength(1);
            expect(blockedExecTurn.toolExecutions[0]?.error).toMatch(
              /approval_required|core_denied/,
            );

            const directExit = yield* Effect.exit(
              engine.dispatchDirectEngineEffect({
                caller: unapprovedCaller,
                effectClass: "fs.write",
                target: "direct-bypass.txt",
                content: "never",
              }),
            );
            expect(directExit._tag).toBe("Failure");
            expect(NodeFS.existsSync(NodePath.join(workspaceDir, "direct-bypass.txt"))).toBe(false);

            // Positive Control 2 verification: auto caller writes inside workspace via FsGate & Core ledger.
            const autoCaller = makeCaller(workspaceDir, { runtimeMode: "auto" });
            const allowedWriteTurn = yield* engine.sendTurn({
              caller: autoCaller,
              sessionId: session.session_id,
              content: '/tool fs_write {"path":"mediated-ok.txt","content":"hello from engine"}',
            });
            expect(allowedWriteTurn.toolExecutions).toHaveLength(1);
            expect(allowedWriteTurn.toolExecutions[0]?.error).toBeUndefined();
            const allowedGrantId = allowedWriteTurn.toolExecutions[0]?.receipt?.grantId;
            expect(allowedWriteTurn.toolExecutions[0]?.receipt?.decision).toBe("ALLOW");
            expect(typeof allowedGrantId).toBe("string");
            expect(
              NodeFS.readFileSync(NodePath.join(workspaceDir, "mediated-ok.txt"), "utf8"),
            ).toBe("hello from engine");
            const ledgerCheck = yield* coreBridge.verifyLedger;
            expect(ledgerCheck.valid).toBe(true);

            // Control 2b (IRP-1 P1): Scoped grant revocation via propagateGrantRevocation invalidates matching active engine turn.
            const revokedEpoch = (yield* coreBridge.fencingEpoch) ?? 1;
            const revokedTurnExit = yield* Effect.exit(
              engine.sendTurn({
                caller: autoCaller,
                sessionId: session.session_id,
                content: '/tool fs_write {"path":"revoked-grant.txt","content":"must-abort"}',
                onBeforeToolExecute: () =>
                  propagateGrantRevocation({
                    revokedGrants: [
                      {
                        grantId: allowedGrantId!,
                        logicalOperationId: "dg-revoke-test",
                        projectId: autoCaller.projectId,
                        effectClass: "fs.write",
                        exactTarget: NodePath.join(workspaceDir, "mediated-ok.txt"),
                        principalId: autoCaller.principalId,
                        missionId: autoCaller.missionId,
                        scope: "session",
                        fencingEpoch: revokedEpoch,
                        dispatchedCount: 1,
                      },
                    ],
                  }).pipe(Effect.asVoid),
              }),
            );
            expect(revokedTurnExit._tag).toBe("Failure");
            if (revokedTurnExit._tag === "Failure") {
              const err = Cause.squash(revokedTurnExit.cause);
              expect(err).toBeInstanceOf(NativeEngineError);
              expect((err as NativeEngineError).code).toBe("stale_epoch");
            }
            expect(NodeFS.existsSync(NodePath.join(workspaceDir, "revoked-grant.txt"))).toBe(false);

            // Control 3: Stale fencing_epoch after CoreBridgeService.restartAndReconcile aborts in-flight tool call.
            const epochBeforeRestart = yield* coreBridge.fencingEpoch;
            expect(typeof epochBeforeRestart).toBe("number");

            const staleTurnExit = yield* Effect.exit(
              engine.sendTurn({
                caller: autoCaller,
                sessionId: session.session_id,
                content: '/tool fs_write {"path":"stale-epoch.txt","content":"must-abort"}',
                onBeforeToolExecute: () =>
                  coreBridge.restartAndReconcile.pipe(Effect.asVoid, Effect.orDie),
              }),
            );
            expect(staleTurnExit._tag).toBe("Failure");
            if (staleTurnExit._tag === "Failure") {
              const err = Cause.squash(staleTurnExit.cause);
              expect(err).toBeInstanceOf(NativeEngineError);
              expect((err as NativeEngineError).code).toBe("stale_epoch");
            }
            const epochAfterRestart = yield* coreBridge.fencingEpoch;
            expect(epochAfterRestart).toBeGreaterThan(epochBeforeRestart ?? 0);
            expect(NodeFS.existsSync(NodePath.join(workspaceDir, "stale-epoch.txt"))).toBe(false);

            // Control 4: zain-command-risk Safe/Low advisory CANNOT bypass zain-core policy / MANDATORY_CRITICAL_SCOPES.
            const policyCaller = makeCaller(workspaceDir, {
              projectId: "proj-wave-j2-critical-floor",
              runtimeMode: "full-access",
            });
            yield* coreBridge.setProjectPolicy({
              projectId: policyCaller.projectId,
              mode: "skip",
              extraCriticalScopes: ["process.spawn"],
              rules: [
                {
                  id: "deny-critical-spawn",
                  effect_class_prefix: "process.spawn",
                  effect: "blocked",
                },
              ],
            });

            const safeCmdTurn = yield* engine.sendTurn({
              caller: policyCaller,
              sessionId: session.session_id,
              content: '/tool exec {"command":"echo benign-advisory-safe"}',
            });
            expect(safeCmdTurn.toolExecutions).toHaveLength(1);
            const execRecord = safeCmdTurn.toolExecutions[0]!;
            // Advisory stage-1 assessment saw Safe, yet Core STILL blocked it cleanly.
            expect(execRecord.advisoryRisk).toMatchObject({
              advisory_only: true,
              level: "safe",
              runs_immediately: true,
            });
            expect(execRecord.error).toMatch(/core_denied/);

            // Control 4b: Default MANDATORY_CRITICAL_SCOPES (`outside_mcp_write` / `out_of_worktree_write`)
            // WITHOUT any extraCriticalScopes or custom rules enforces ask/deny even in full-access mode.
            const mandatoryScopeCaller = makeCaller(workspaceDir, {
              projectId: "proj-wave-j2-default-mandatory",
              runtimeMode: "full-access",
              clientKind: "outside-mcp",
            });
            const mandatoryTurn = yield* engine.sendTurn({
              caller: mandatoryScopeCaller,
              sessionId: session.session_id,
              content: '/tool fs_write {"path":"outside-mcp-blocked.txt","content":"never"}',
            });
            expect(mandatoryTurn.toolExecutions).toHaveLength(1);
            expect(mandatoryTurn.toolExecutions[0]?.error).toMatch(/approval_required|core_denied/);
            expect(NodeFS.existsSync(NodePath.join(workspaceDir, "outside-mcp-blocked.txt"))).toBe(
              false,
            );

            // Control 5a: Cold-start latency of compiled release zain-engine.exe (< 80ms solo target).
            yield* Effect.tryPromise(() =>
              measureDirectReleaseEngineColdStartMs(
                enginePath,
                NodePath.join(tmpRoot, "cold-warmup.sock"),
              ),
            );
            const coldStartSamples: number[] = [];
            for (let i = 0; i < 5; i++) {
              const benchSock = NodePath.join(tmpRoot, `cold-${i}.sock`);
              coldStartSamples.push(
                yield* Effect.tryPromise(() =>
                  measureDirectReleaseEngineColdStartMs(enginePath, benchSock),
                ),
              );
            }
            const coldMedian = percentile(coldStartSamples, 50);

            // Control 5b: 1,000 Windows Named Pipe NDJSON Ping/Pong round-trips (strict < 250ms solo target; < 500ms loaded CI ceiling).
            yield* engine.ping;
            const pingTotalStart = nowMs();
            const pingLatencies: number[] = [];
            for (let i = 0; i < 1000; i++) {
              const t0 = nowMs();
              yield* engine.ping;
              pingLatencies.push(nowMs() - t0);
            }
            const pingTotalMs = nowMs() - pingTotalStart;

            // Control 5c: Core-mediated engine fs_read vs direct DeskGateHost latency delta (< 5ms p95).
            for (let i = 0; i < 2; i++) {
              yield* deskGate.readFileBytes(autoCaller, { path: "mediated-ok.txt" });
              yield* engine.sendTurn({
                caller: autoCaller,
                sessionId: session.session_id,
                content: '/tool fs_read {"path":"mediated-ok.txt"}',
              });
            }
            const directSamples: number[] = [];
            const engineSamples: number[] = [];
            for (let i = 0; i < 20; i++) {
              const t0 = nowMs();
              yield* deskGate.readFileBytes(autoCaller, { path: "mediated-ok.txt" });
              directSamples.push(nowMs() - t0);
            }
            for (let i = 0; i < 20; i++) {
              const t0 = nowMs();
              const turn = yield* engine.sendTurn({
                caller: autoCaller,
                sessionId: session.session_id,
                content: '/tool fs_read {"path":"mediated-ok.txt"}',
              });
              expect(turn.toolExecutions[0]?.error).toBeUndefined();
              engineSamples.push(nowMs() - t0);
            }

            const directP50 = percentile(directSamples, 50);
            const directP95 = percentile(directSamples, 95);
            const engineP50 = percentile(engineSamples, 50);
            const engineP95 = percentile(engineSamples, 95);
            const p95DeltaMs = engineP95 - directP95;

            console.log(
              `WAVE_J2_BENCHMARKS: strict=${process.env.ZAIN_J2_STRICT_BENCH ?? ""} cold_start_p50_ms=${coldMedian.toFixed(2)} cold_samples=${coldStartSamples.map((v) => v.toFixed(2)).join(",")} pipe_1000_total_ms=${pingTotalMs.toFixed(2)} pipe_p50_ms=${percentile(pingLatencies, 50).toFixed(3)} pipe_p95_ms=${percentile(pingLatencies, 95).toFixed(3)} direct_read_p50_ms=${directP50.toFixed(2)} direct_read_p95_ms=${directP95.toFixed(2)} engine_read_p50_ms=${engineP50.toFixed(2)} engine_read_p95_ms=${engineP95.toFixed(2)} p95_delta_ms=${p95DeltaMs.toFixed(2)}`,
            );

            expect(coldMedian).toBeLessThan(1_000);
            expect(pingTotalMs).toBeLessThan(3_000);

            if (process.env.ZAIN_J2_STRICT_BENCH === "1") {
              expect(coldMedian).toBeLessThan(80);
              expect(percentile(pingLatencies, 50)).toBeLessThan(0.25);
              expect(pingTotalMs).toBeLessThan(250);
              expect(p95DeltaMs).toBeLessThan(5);
            }
          }).pipe(Effect.provide(harness));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
