// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import type { DeskGateCaller } from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { DeskGateHostLive } from "../deskgate/DeskGateHostLive.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  type HostedAgentRoute,
} from "../modelGateway/ModelRouteRegistry.ts";
import { NativeEngineService } from "../nativeEngine/NativeEngineService.ts";
import {
  completeSwarmTask,
  selectAuthorizedFailoverRoute,
  spawnSwarmWorker,
  submitSwarmPlan,
} from "../nativeEngine/NativeEngineSwarmCoordinator.ts";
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
    throw new Error("Compiled release zain-core.exe is required for Wave J-3 tests.");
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
    throw new Error("Compiled release zain-engine.exe is required for Wave J-3 tests.");
  }
  return found;
}

function buildWaveJ3Harness(options: {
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

  return Layer.mergeAll(nativeEngineLayer, coreBridgeLayer);
}

function makeHostedRoute(
  driverKind: string,
  allowedClasses: HostedAgentRoute["data_classes_allowed"],
): HostedAgentRoute {
  return {
    id: `hosted:${driverKind}`,
    kind: "hosted_agent",
    label: driverKind,
    driverKind,
    effectiveBaseUrl: null,
    data_classes_allowed: allowedClasses,
    probe: {
      tool_calls: "pass",
      json_schema: "pass",
      context_tokens: 200_000,
      fim: "unprobed",
      latency_p50_ms: 40,
      locality: "remote",
    },
    ...defaultBudgetFields(),
  };
}

function readWindowsProcessRssMb(pid: number): {
  readonly workingSetMb: number;
  readonly privateMb: number;
} {
  const script = `$p = Get-Process -Id ${pid} -ErrorAction Stop; "$($p.WorkingSet64),$($p.PrivateMemorySize64)"`;
  const raw = NodeChildProcess.execFileSync("powershell.exe", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
  }).trim();
  const [wsRaw, privRaw] = raw.split(",");
  const wsBytes = Number(wsRaw);
  const privBytes = Number(privRaw);
  if (!Number.isFinite(wsBytes) || !Number.isFinite(privBytes)) {
    throw new Error(`Unexpected Get-Process output for pid ${pid}: ${raw}`);
  }
  return {
    workingSetMb: wsBytes / (1024 * 1024),
    privateMb: privBytes / (1024 * 1024),
  };
}

const makeCaller = (workspaceRoot: string): DeskGateCaller => ({
  principalId: "native-engine:session:wave-j3",
  missionId: "mission-wave-j3",
  projectId: "proj-wave-j3",
  workspaceRoot,
  runtimeMode: "auto",
  clientKind: "agent-thread",
});

describe("Wave J-3 Provider Routing, Swarm DAG Coordination, and Multi-Session Scaling", () => {
  it.live(
    "enforces Z-11 failover gate, POL-03 reviewer!=builder, DAG/file-scope serialization, and Core ledger integrity",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave-j3-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "logs");
        NodeFS.mkdirSync(workspaceDir, { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const harness = buildWaveJ3Harness({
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
            const caller = makeCaller(workspaceDir);

            const coord = yield* engine.createSession({ workingDir: workspaceDir });

            // Control 1: Advisory failover from zain-provider-core filtered fail-closed by Z-11 ModelRouteGate.
            const mixedRegistry = new ModelRouteRegistry([
              makeHostedRoute("claude-oauth", ["public"]),
              makeHostedRoute("openai-oauth", ["public", "private-plan", "private-code"]),
            ]);
            const candidates = [
              {
                routeId: "hosted:claude-oauth",
                driverKind: "claude-oauth",
                model: "claude-opus-5-5",
                provider: "Anthropic",
                apiMethod: "claude-oauth",
                available: true,
              },
              {
                routeId: "hosted:openai-oauth",
                driverKind: "openai-oauth",
                model: "gpt-5.4",
                provider: "OpenAI",
                apiMethod: "openai-oauth",
                available: true,
              },
            ] as const;

            const failoverPick = yield* selectAuthorizedFailoverRoute({
              sessionId: coord.session_id,
              errorMessage: "Anthropic API error (401 Unauthorized): invalid x-api-key",
              currentModel: "claude-opus-5-5",
              currentProvider: "Anthropic",
              currentApiMethod: "anthropic-api-key",
              retryAfterHeader: "12",
              candidates,
              callerDataClass: "private-code",
              registry: mixedRegistry,
            });
            // Rust prefers same-provider alternate auth (`hosted:claude-oauth`) first, then cross-provider (`hosted:openai-oauth`).
            expect(failoverPick.rankedRouteIds).toEqual([
              "hosted:claude-oauth",
              "hosted:openai-oauth",
            ]);
            // Z-11 MUST refuse the `public`-only top candidate and select the authorized `private-code` candidate.
            expect(failoverPick.refusedCandidates).toHaveLength(1);
            expect(failoverPick.refusedCandidates[0]?.routeId).toBe("hosted:claude-oauth");
            expect(failoverPick.refusedCandidates[0]?.reason).toMatch(/private-code/i);
            expect(failoverPick.selectedRouteId).toBe("hosted:openai-oauth");
            expect(failoverPick.credentialFailure).toBe(true);
            expect(failoverPick.retryAfterSecs).toBe(12);

            const publicOnlyRegistry = new ModelRouteRegistry([
              makeHostedRoute("claude-oauth", ["public"]),
              makeHostedRoute("openai-oauth", ["public"]),
            ]);
            const allRefused = yield* Effect.result(
              selectAuthorizedFailoverRoute({
                sessionId: coord.session_id,
                errorMessage: "rate limit 429",
                currentModel: "claude-sonnet-4-5",
                currentProvider: "Anthropic",
                currentApiMethod: "anthropic-api-key",
                candidates,
                callerDataClass: "private-code",
                registry: publicOnlyRegistry,
              }),
            );
            expect(allRefused._tag).toBe("Failure");
            if (allRefused._tag === "Failure") {
              expect(allRefused.failure.reason).toContain("ALL_FAILOVER_CANDIDATES_REFUSED");
            }

            // Control 1b (IRP-1 P2 #4): Custom routeId restricted to ["public"] and nararouter relays fail closed even when hosted:driverKind is absent.
            const customRestrictedRoute: HostedAgentRoute = {
              ...makeHostedRoute("claude-oauth", ["public"]),
              id: "hosted:claude-oauth@restricted",
            };
            const customAndRelayRegistry = new ModelRouteRegistry([
              customRestrictedRoute,
              makeHostedRoute("openai-oauth", ["public", "private-plan", "private-code"]),
            ]);
            const customRelayPick = yield* selectAuthorizedFailoverRoute({
              sessionId: coord.session_id,
              errorMessage: "rate limit 429",
              currentModel: "claude-opus-5-5",
              currentProvider: "Anthropic",
              currentApiMethod: "anthropic-api-key",
              candidates: [
                {
                  routeId: "hosted:claude-oauth@restricted",
                  driverKind: "claude-oauth",
                  model: "claude-opus-5-5",
                  provider: "Anthropic",
                  apiMethod: "claude-oauth",
                  available: true,
                },
                {
                  routeId: "hosted:nararouter-blocked",
                  driverKind: "openai-oauth",
                  model: "gpt-5.6-sol",
                  provider: "OpenAI",
                  apiMethod: "openai-oauth",
                  available: true,
                  providerConfig: { providerId: "nararouter" },
                },
                {
                  routeId: "hosted:openai-oauth",
                  driverKind: "openai-oauth",
                  model: "gpt-5.4",
                  provider: "OpenAI",
                  apiMethod: "openai-oauth",
                  available: true,
                },
              ],
              callerDataClass: "private-code",
              registry: customAndRelayRegistry,
            });
            expect(customRelayPick.refusedCandidates.map((r) => r.routeId)).toContain(
              "hosted:claude-oauth@restricted",
            );
            expect(customRelayPick.selectedRouteId).toBe("hosted:openai-oauth");

            // Control 2: POL-03 reviewer != builder independence enforced via live zain-core.
            yield* coreBridge.setRolePin({
              projectId: caller.projectId,
              role: "builder",
              routeId: "hosted:claude-oauth",
              providerFamily: "claude-oauth",
              modelId: "claude-sonnet-4-6-20260514",
              accountRef: "anthropic-builder-acct",
            });

            const pol03Registry = new ModelRouteRegistry([
              makeHostedRoute("claude-oauth", ["public", "private-plan", "private-code"]),
              makeHostedRoute("openai-oauth", ["public", "private-plan", "private-code"]),
            ]);

            // Control 2a (IRP-1 P1 #1): POL-03 MUST also block reviewer failover onto builder's pinned route/model.
            const reviewerFailover = yield* selectAuthorizedFailoverRoute({
              sessionId: coord.session_id,
              errorMessage: "rate limit 429",
              currentModel: "claude-opus-4-6",
              currentProvider: "Anthropic",
              currentApiMethod: "anthropic-api-key",
              poolMembers: ["claude:builder"],
              candidates: [
                {
                  routeId: "hosted:claude-oauth",
                  driverKind: "claude-oauth",
                  model: "claude-sonnet-4-6-20260514",
                  provider: "Anthropic",
                  apiMethod: "claude-oauth@builder",
                  available: true,
                  accountRef: "anthropic-builder-acct",
                },
                {
                  routeId: "hosted:openai-oauth",
                  driverKind: "openai-oauth",
                  model: "openai/gpt-5.4",
                  provider: "OpenAI",
                  apiMethod: "openai-oauth",
                  available: true,
                  accountRef: "openai-reviewer-acct",
                },
              ],
              role: "reviewer",
              projectId: caller.projectId,
              callerDataClass: "private-code",
              registry: pol03Registry,
            });
            expect(reviewerFailover.refusedCandidates[0]?.routeId).toBe("hosted:claude-oauth");
            expect(reviewerFailover.refusedCandidates[0]?.reason).toMatch(/POL03_/);
            expect(reviewerFailover.selectedRouteId).toBe("hosted:openai-oauth");

            const badReviewer = yield* Effect.result(
              spawnSwarmWorker({
                coordinatorSessionId: coord.session_id,
                label: "bad-reviewer",
                role: "reviewer",
                driverKind: "claude-oauth",
                projectId: caller.projectId,
                modelId: "claude-sonnet-4-6-20260514",
                accountRef: "anthropic-builder-acct",
                registry: pol03Registry,
              }),
            );
            expect(badReviewer._tag).toBe("Failure");
            if (badReviewer._tag === "Failure") {
              expect(String(badReviewer.failure.message)).toMatch(/POL03_/);
            }
            // No orphan worker session leaked on POL-03 denial.
            expect((yield* engine.listSessions()).length).toBe(1);

            const goodReviewer = yield* spawnSwarmWorker({
              coordinatorSessionId: coord.session_id,
              label: "independent-reviewer",
              role: "reviewer",
              driverKind: "openai-oauth",
              projectId: caller.projectId,
              modelId: "openai/gpt-5.4",
              accountRef: "openai-reviewer-acct",
              registry: pol03Registry,
            });
            expect(goodReviewer.parentSessionId).toBe(coord.session_id);
            expect(goodReviewer.agentLabel).toBe("independent-reviewer");

            // Control 3: DAG cycle rejection, file-scope conflict serialization, and Core-mediated tool execution.
            const cyclicPlan = yield* Effect.result(
              submitSwarmPlan({
                sessionId: coord.session_id,
                items: [
                  { id: "a", content: "A", blocked_by: ["b"], file_scope: ["src/a.ts"] },
                  { id: "b", content: "B", blocked_by: ["a"], file_scope: ["src/b.ts"] },
                ],
              }),
            );
            expect(cyclicPlan._tag).toBe("Failure");

            const planRes = yield* submitSwarmPlan({
              sessionId: coord.session_id,
              items: [
                { id: "t1", content: "Edit shared.ts first", file_scope: ["src/shared.ts"] },
                { id: "t2", content: "Edit shared.ts second", file_scope: ["src/shared.ts"] },
                {
                  id: "t3",
                  content: "Write downstream summary",
                  file_scope: ["src/out.ts"],
                  blocked_by: ["t1"],
                },
              ],
            });
            expect(planRes.dispatchableIds).toEqual(["t1"]);
            expect(planRes.conflictDeferredIds).toEqual(["t2"]);

            const w1 = yield* spawnSwarmWorker({
              coordinatorSessionId: coord.session_id,
              taskId: "t1",
              role: "builder",
              driverKind: "claude-oauth",
              projectId: caller.projectId,
              modelId: "claude-sonnet-4-6-20260514",
              accountRef: "anthropic-builder-acct",
              registry: pol03Registry,
              workingDir: workspaceDir,
            });

            // Concurrent t2 (file_scope conflict) and t3 (blocked by t1) both fail without allocating sessions.
            const beforeCount = (yield* engine.listSessions()).length;
            const t2Concurrent = yield* Effect.result(
              spawnSwarmWorker({
                coordinatorSessionId: coord.session_id,
                taskId: "t2",
                role: "builder",
                driverKind: "claude-oauth",
                projectId: caller.projectId,
                modelId: "claude-sonnet-4-6-20260514",
                accountRef: "anthropic-builder-acct",
                registry: pol03Registry,
              }),
            );
            const t3Blocked = yield* Effect.result(
              spawnSwarmWorker({
                coordinatorSessionId: coord.session_id,
                taskId: "t3",
                role: "builder",
                driverKind: "claude-oauth",
                projectId: caller.projectId,
                modelId: "claude-sonnet-4-6-20260514",
                accountRef: "anthropic-builder-acct",
                registry: pol03Registry,
              }),
            );
            expect(t2Concurrent._tag).toBe("Failure");
            expect(t3Blocked._tag).toBe("Failure");
            expect((yield* engine.listSessions()).length).toBe(beforeCount);

            // Real mediated fs_write inside worker t1 goes through DeskGateHost + CoreBridgeService.
            const turn = yield* engine.sendTurn({
              caller,
              sessionId: w1.workerSessionId,
              content: '/tool fs_write {"path":"src/shared.ts","content":"export const wave = 3;"}',
            });
            expect(turn.toolExecutions).toHaveLength(1);
            expect(turn.toolExecutions[0]?.error).toBeUndefined();
            expect(turn.toolExecutions[0]?.receipt?.decision).toBe("ALLOW");
            expect(typeof turn.toolExecutions[0]?.receipt?.grantId).toBe("string");
            expect(NodeFS.readFileSync(NodePath.join(workspaceDir, "src/shared.ts"), "utf8")).toBe(
              "export const wave = 3;",
            );

            const completed = yield* completeSwarmTask({
              coordinatorSessionId: coord.session_id,
              taskId: "t1",
              status: "completed",
              report: "wrote src/shared.ts via DeskGate/Core",
            });
            expect(completed.dispatchableIds).toEqual(["t2", "t3"]);

            const ledgerCheck = yield* coreBridge.verifyLedger;
            expect(ledgerCheck.valid).toBe(true);
          }).pipe(Effect.provide(harness));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "scales 1, 10, 25, 50, and 100 concurrent sessions with < 6 MB marginal RSS per session",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave-j3-rss-"));
        const workspaceDir = NodePath.join(tmpRoot, "workspace");
        const homeDir = NodePath.join(tmpRoot, "home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const logsDir = NodePath.join(tmpRoot, "logs");
        NodeFS.mkdirSync(workspaceDir, { recursive: true });
        NodeFS.mkdirSync(homeDir, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(logsDir, { recursive: true });

        const harness = buildWaveJ3Harness({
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
            const checkpoints = new Map<
              number,
              { readonly workingSetMb: number; readonly privateMb: number }
            >();

            const createdIds: string[] = [];
            for (let count = 1; count <= 100; count++) {
              const s = yield* engine.createSession({
                workingDir: workspaceDir,
                systemPrompt: `isolated-prompt-${count}`,
              });
              createdIds.push(s.session_id);
              yield* engine.getHistory(s.session_id);

              if (count === 1 || count === 10 || count === 25 || count === 50 || count === 100) {
                checkpoints.set(count, readWindowsProcessRssMb(engine.enginePid));
              }
            }

            expect((yield* engine.listSessions()).length).toBe(100);
            expect(createdIds.length).toBe(100);

            const m1 = checkpoints.get(1)!;
            const m10 = checkpoints.get(10)!;
            const m25 = checkpoints.get(25)!;
            const m50 = checkpoints.get(50)!;
            const m100 = checkpoints.get(100)!;
            const marginalWsMb = (m100.workingSetMb - m1.workingSetMb) / 99;
            const marginalPrivMb = (m100.privateMb - m1.privateMb) / 99;

            console.log(
              `WAVE_J3_BENCHMARKS: pid=${engine.enginePid} ws_1_mb=${m1.workingSetMb.toFixed(2)} ws_10_mb=${m10.workingSetMb.toFixed(2)} ws_25_mb=${m25.workingSetMb.toFixed(2)} ws_50_mb=${m50.workingSetMb.toFixed(2)} ws_100_mb=${m100.workingSetMb.toFixed(2)} marginal_ws_mb_per_session=${marginalWsMb.toFixed(4)} priv_1_mb=${m1.privateMb.toFixed(2)} priv_100_mb=${m100.privateMb.toFixed(2)} marginal_priv_mb_per_session=${marginalPrivMb.toFixed(4)}`,
            );

            expect(marginalWsMb).toBeLessThan(6.0);
            expect(marginalPrivMb).toBeLessThan(6.0);
          }).pipe(Effect.provide(harness));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
