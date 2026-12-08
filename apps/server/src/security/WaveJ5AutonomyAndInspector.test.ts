// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import type { DeskGateCaller } from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import { runCoreGatedAutonomousLoop } from "../nativeEngine/NativeEngineAutonomousLoop.ts";
import { getNativeEngineStatusSnapshot } from "../nativeEngine/NativeEngineInspector.ts";
import { NativeEngineError, NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import { submitSwarmPlan } from "../nativeEngine/NativeEngineSwarmCoordinator.ts";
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
    throw new Error("Compiled release zain-core.exe is required for Wave J-5 tests.");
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
    throw new Error("Compiled release zain-engine.exe is required for Wave J-5 tests.");
  }
  return found;
}

function buildWaveJ5Harness(options: {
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

  return Layer.mergeAll(nativeEngineLayer, coreBridgeLayer, deskGateLiveLayer);
}

const makeCaller = (
  workspaceRoot: string,
  runtimeMode: DeskGateCaller["runtimeMode"] = "auto",
): DeskGateCaller => ({
  principalId: "native-engine:session:wave-j5",
  missionId: "mission-wave-j5",
  projectId: "proj-wave-j5",
  workspaceRoot,
  runtimeMode,
  clientKind: "agent-thread",
});

describe("Wave J-5 Core-Gated Autonomous Loop and Inspector", () => {
  it.live(
    "enforces L-03 worker eligibility, worktree confinement, host verification, Core approval barrier, and live inspector snapshots",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave-j5-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const worktreeDir = NodePath.join(workspaceDir, ".worktrees/autonomy-wt");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "logs");
        NodeFS.mkdirSync(worktreeDir, { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const planPath = NodePath.join(workspaceDir, "plan.md");
        const promoteTarget = NodePath.join(workspaceDir, "promoted-wave-j5.txt");
        NodeFS.writeFileSync(planPath, "# Wave J-5 Autonomous Plan\n", "utf8");

        const harness = buildWaveJ5Harness({
          workspaceDir,
          homeDir,
          dataRoot,
          logsDir,
          corePath: resolveReleaseCoreBinary(),
          enginePath: resolveReleaseEngineBinary(),
        });

        try {
          yield* Effect.gen(function* () {
            const engine = yield* NativeEngineService;
            const coreBridge = yield* CoreBridgeService;
            const autoCaller = makeCaller(workspaceDir, "auto");
            const fullCaller = makeCaller(workspaceDir, "full-access");

            // Control 1a: L-03 / N10 refuses pty-cli workers fail-closed before touching Core/FS.
            const ineligibleExit = yield* Effect.exit(
              runCoreGatedAutonomousLoop({
                caller: fullCaller,
                threadId: "thread-j5-ineligible",
                planPath,
                baseCommit: "0000000000000000000000000000000000000000",
                worktreePath: worktreeDir,
                providerKind: "pty-cli",
                executionTransport: "pty-cli",
                todos: [{ id: "t1", content: "Fix issue", status: "pending", priority: "high" }],
                initialPrompt: "start",
                verificationCommand: 'node -e "process.exit(0)"',
                promoteTarget,
                promoteContent: "must-not-write",
              }),
            );
            expect(ineligibleExit._tag).toBe("Failure");
            if (ineligibleExit._tag === "Failure") {
              const squashed = Cause.squash(ineligibleExit.cause);
              expect(squashed).toBeInstanceOf(NativeEngineError);
              expect((squashed as NativeEngineError).code).toBe("core_denied");
            }
            expect(NodeFS.existsSync(promoteTarget)).toBe(false);

            // Control 1b: Escaping worktree path fails closed.
            const escapedWtExit = yield* Effect.exit(
              runCoreGatedAutonomousLoop({
                caller: fullCaller,
                threadId: "thread-j5-escape",
                planPath,
                baseCommit: "0000000000000000000000000000000000000000",
                worktreePath: NodePath.join(workspaceDir, "..", "escape-wt"),
                providerKind: "claude",
                todos: [{ id: "t1", content: "Fix issue", status: "pending", priority: "high" }],
                initialPrompt: "start",
                verificationCommand: 'node -e "process.exit(0)"',
                promoteTarget,
                promoteContent: "must-not-write",
              }),
            );
            expect(escapedWtExit._tag).toBe("Failure");
            expect(NodeFS.existsSync(promoteTarget)).toBe(false);

            // Control 2a: Auto-mode unapproved process.spawn verification fails closed without promotion.
            const autoVerifyBlockedExit = yield* Effect.exit(
              runCoreGatedAutonomousLoop({
                caller: autoCaller,
                threadId: "thread-j5-auto-verify-blocked",
                planPath,
                baseCommit: "0000000000000000000000000000000000000000",
                worktreePath: worktreeDir,
                providerKind: "claude",
                todos: [
                  { id: "t1", content: "Prepare patch", status: "completed", priority: "high" },
                ],
                initialPrompt: "verify ready",
                verificationCommand: `"${process.execPath}" -e "process.exit(0)"`,
                promoteTarget,
                promoteContent: "must-not-write-when-verify-blocked",
              }),
            );
            expect(autoVerifyBlockedExit._tag).toBe("Failure");
            expect(NodeFS.existsSync(promoteTarget)).toBe(false);

            // Control 2b: Core approval denial blocks promotion cleanly and closes plan session.
            const deniedExit = yield* Effect.exit(
              runCoreGatedAutonomousLoop({
                caller: fullCaller,
                threadId: "thread-j5-denied",
                planPath,
                baseCommit: "0000000000000000000000000000000000000000",
                worktreePath: worktreeDir,
                providerKind: "claude",
                todos: [
                  { id: "t1", content: "Prepare patch", status: "completed", priority: "high" },
                ],
                initialPrompt: "verify ready",
                verificationCommand: `"${process.execPath}" -e "process.exit(0)"`,
                promoteTarget,
                promoteContent: "must-not-write-when-denied",
                approveGate: () =>
                  Effect.succeed({ approved: false, reason: "Operator rejected promotion gate" }),
              }),
            );
            expect(deniedExit._tag).toBe("Failure");
            if (deniedExit._tag === "Failure") {
              const squashed = Cause.squash(deniedExit.cause);
              expect(squashed).toBeInstanceOf(NativeEngineError);
              expect((squashed as NativeEngineError).code).toBe("core_denied");
            }
            expect(NodeFS.existsSync(promoteTarget)).toBe(false);

            // Control 2c (IRP-1 P1 #1): Non-zero verification exit MUST fail closed with verification_failed and block promotion.
            const badVerifyExit = yield* Effect.exit(
              runCoreGatedAutonomousLoop({
                caller: fullCaller,
                threadId: "thread-j5-bad-verify",
                planPath,
                baseCommit: "0000000000000000000000000000000000000000",
                worktreePath: worktreeDir,
                providerKind: "claude",
                todos: [
                  { id: "t1", content: "Completed task", status: "completed", priority: "high" },
                ],
                initialPrompt: "run failing verifier",
                verificationCommand: `"${process.execPath}" -e "process.exit(1)"`,
                promoteTarget,
                promoteContent: "must-not-write-when-verify-fails",
                approveGate: () => Effect.succeed({ approved: true }),
              }),
            );
            expect(badVerifyExit._tag).toBe("Failure");
            if (badVerifyExit._tag === "Failure") {
              const squashed = Cause.squash(badVerifyExit.cause);
              expect(squashed).toBeInstanceOf(NativeEngineError);
              expect((squashed as NativeEngineError).code).toBe("verification_failed");
            }
            expect(NodeFS.existsSync(promoteTarget)).toBe(false);

            // Control 2c-bis (ps-review Security P1): Embedded newline and cmd breakout verification commands MUST fail closed before ProcessHost.
            for (const maliciousCmd of [
              `"${process.execPath}" -e "process.exit(1)"\nexit 0`,
              `"${process.execPath}" -e "process.exit(1)" ) & exit 0 & (`,
              `"${process.execPath}" -e "process.exit(1)" ') & exit 0 & ('`,
            ]) {
              const breakoutExit = yield* Effect.exit(
                runCoreGatedAutonomousLoop({
                  caller: fullCaller,
                  threadId: "thread-j5-breakout-verify",
                  planPath,
                  baseCommit: "0000000000000000000000000000000000000000",
                  worktreePath: worktreeDir,
                  providerKind: "claude",
                  todos: [
                    { id: "t1", content: "Completed task", status: "completed", priority: "high" },
                  ],
                  initialPrompt: "reject breakout verifier",
                  verificationCommand: maliciousCmd,
                  promoteTarget,
                  promoteContent: "must-not-write-on-breakout",
                  approveGate: () => Effect.succeed({ approved: true }),
                }),
              );
              expect(breakoutExit._tag).toBe("Failure");
              if (breakoutExit._tag === "Failure") {
                const squashed = Cause.squash(breakoutExit.cause);
                expect(squashed).toBeInstanceOf(NativeEngineError);
                expect((squashed as NativeEngineError).code).toBe("verification_failed");
              }
              expect(NodeFS.existsSync(promoteTarget)).toBe(false);
            }

            // Control 2d (IRP-1 P2 #2): Exhausting iteration budget with incomplete todos MUST fail closed before verification/promotion.
            const incompleteBudgetExit = yield* Effect.exit(
              runCoreGatedAutonomousLoop({
                caller: fullCaller,
                threadId: "thread-j5-incomplete-budget",
                planPath,
                baseCommit: "0000000000000000000000000000000000000000",
                worktreePath: worktreeDir,
                providerKind: "claude",
                maxIterations: 1,
                todos: [
                  { id: "t1", content: "Never finished", status: "pending", priority: "high" },
                ],
                initialPrompt: "loop stops with unfinished todos",
                verificationCommand: `"${process.execPath}" -e "process.exit(0)"`,
                promoteTarget,
                promoteContent: "must-not-write-when-incomplete",
                approveGate: () => Effect.succeed({ approved: true }),
              }),
            );
            expect(incompleteBudgetExit._tag).toBe("Failure");
            if (incompleteBudgetExit._tag === "Failure") {
              const squashed = Cause.squash(incompleteBudgetExit.cause);
              expect(squashed).toBeInstanceOf(NativeEngineError);
              expect((squashed as NativeEngineError).code).toBe("core_denied");
            }
            expect(NodeFS.existsSync(promoteTarget)).toBe(false);

            // Control 3: Full happy-path autonomous loop -> auto-poke step -> ProcessHost verify (cwd === worktreeDir) -> Core approval -> mediated promote write.
            let observedFollowUpCount = 0;
            const expectedWtB64 = Buffer.from(
              NodeFS.realpathSync.native(worktreeDir).toLowerCase(),
              "utf8",
            ).toString("base64");
            const happy = yield* runCoreGatedAutonomousLoop({
              caller: fullCaller,
              threadId: "thread-j5-happy",
              planPath,
              baseCommit: "0000000000000000000000000000000000000000",
              worktreePath: worktreeDir,
              providerKind: "claude",
              maxIterations: 4,
              todos: [
                { id: "t1", content: "Apply Core-gated fix", status: "pending", priority: "high" },
              ],
              initialPrompt: "Begin applying the Core-gated fix.",
              verificationCommand: `"${process.execPath}" -e "const fs=require('fs');process.exit(fs.realpathSync.native(process.cwd()).toLowerCase()===Buffer.from('${expectedWtB64}','base64').toString('utf8')?0:2)"`,
              promoteTarget,
              promoteContent: "wave-j5-promoted-cleanly",
              onAfterTurn: ({ iteration }) => {
                observedFollowUpCount = iteration;
                if (iteration === 2) {
                  return Effect.succeed([
                    {
                      id: "t1",
                      content: "Apply Core-gated fix",
                      status: "completed",
                      priority: "high",
                    },
                  ]);
                }
                return Effect.succeed(undefined);
              },
              approveGate: ({ verificationPassed }) => {
                expect(verificationPassed).toBe(true);
                return Effect.succeed({ approved: true });
              },
            });

            expect(observedFollowUpCount).toBe(2);
            expect(happy.iterationsUsed).toBe(2);
            expect(happy.verificationPassed).toBe(true);
            expect(happy.approvalGranted).toBe(true);
            expect(happy.verificationReceipt.decision).toBe("ALLOW");
            expect(happy.finalReceipt.decision).toBe("ALLOW");
            expect(NodeFS.readFileSync(promoteTarget, "utf8")).toBe("wave-j5-promoted-cleanly");

            // Control 4: Update context & swarm DAG state and verify NativeEngineInspector snapshot reflects live state.
            yield* engine.setContextCap(happy.engineSessionId, 128_000);
            yield* engine.runtimeCommand({
              sessionId: happy.engineSessionId,
              command: "context",
              args: ["status"],
            });
            yield* submitSwarmPlan({
              sessionId: happy.engineSessionId,
              items: [
                { id: "task-a", content: "Core Policy", priority: "high", blocked_by: [] },
                {
                  id: "task-b",
                  content: "UI DAG View",
                  priority: "medium",
                  blocked_by: ["task-a"],
                },
              ],
            });

            const inspectorSnap = getNativeEngineStatusSnapshot(happy.engineSessionId);
            expect(inspectorSnap.daemonRunning).toBe(true);
            expect(inspectorSnap.coreMediationEnforced).toBe(true);
            expect(inspectorSnap.sessions).toHaveLength(1);
            expect(inspectorSnap.sessions[0]?.autonomy?.approvalGranted).toBe(true);
            expect(inspectorSnap.sessions[0]?.autonomy?.verificationPassed).toBe(true);
            expect(inspectorSnap.swarmPlanVersion).toBeGreaterThanOrEqual(1);
            expect(inspectorSnap.swarmNodes.map((n) => n.id)).toEqual(["task-a", "task-b"]);

            const ledger = yield* coreBridge.verifyLedger;
            expect(ledger.valid).toBe(true);
          }).pipe(Effect.provide(harness), Effect.scoped);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
