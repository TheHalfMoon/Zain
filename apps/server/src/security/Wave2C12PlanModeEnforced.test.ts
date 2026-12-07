// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  ModelSelection,
  OrchestrationV2AppThread,
  PlanSessionResponseSchema,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  computePlanEnforcementDisplay,
  type ServerProvider,
} from "@thehalfmoon/contracts";
import type { ProviderInstance } from "@thehalfmoon/provider-core/server/driver";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoreApprovalHttp from "./approvalHttp.ts";
import {
  PlanWorkerRefusedError,
  assertPlanWorkerEligible,
  captureOutOfPlanWorktreeHashes,
  verifyTurnEndOutOfPlanDiff,
} from "./PlanModeEnforcement.ts";

class PlanModeHttpTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const DEV_TOKEN = "wave2c12-plan-mode-dev-token-long-secret";
const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePairingCredential = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const decodePlanSessionResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(PlanSessionResponseSchema),
);

function sha256Hex(raw: string): string {
  return NodeCrypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function resolveReleaseCoreBinary(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    ...(fromEnv ? [NodePath.join(fromEnv, "release", "zain-core.exe")] : []),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ];
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-12 tests.");
  }
  return found;
}

function makeAbsoluteHostEnv(
  releaseCore: string,
  dataRoot: string,
): Record<string, string | undefined> {
  const absolutePathEntries = (process.env.PATH ?? process.env.Path ?? "")
    .split(NodePath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && NodePath.isAbsolute(entry));
  return {
    ...process.env,
    PATH: absolutePathEntries.join(NodePath.delimiter),
    Path: absolutePathEntries.join(NodePath.delimiter),
    ZAIN_CORE_PATH: releaseCore,
    ZAIN_CORE_DATA_ROOT: dataRoot,
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
  };
}

describe("Wave 2C-12: L-02/L-03 Enforced Plan Mode (Core PLAN_READONLY, N1..N10, N15, N16, COV-07)", () => {
  it.live(
    "enforces D1, N1..N8, N15, N16, N9 turn-end diff & crash-restart durability against release zain-core.exe",
    () =>
      Effect.gen(function* () {
        const releaseCore = resolveReleaseCoreBinary();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c12-core-"));
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const ws = NodePath.join(tmpRoot, "workspace");
        const planDir = NodePath.join(ws, "specs", "012-plan");
        const srcDir = NodePath.join(ws, "src");
        const adrDir = NodePath.join(ws, "docs", "adr");
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(planDir, { recursive: true });
        NodeFS.mkdirSync(srcDir, { recursive: true });
        NodeFS.mkdirSync(adrDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(srcDir, "app.ts"), "export const x = 1;\n");
        NodeFS.writeFileSync(NodePath.join(ws, "AGENTS.md"), "# Agents\n");
        NodeFS.writeFileSync(NodePath.join(adrDir, "0001-arch.md"), "# ADR\n");

        const hostPlatform = HostProcess.Platform.defaultValue();
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, makeAbsoluteHostEnv(releaseCore, dataRoot)),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
        );
        const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

        try {
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;

            const projectId = "proj-w2c12";
            yield* bridge.setProjectPolicy({
              projectId,
              mode: "skip",
            });

            const opened = yield* bridge.openPlanSession({
              projectId,
              threadId: "thread-plan-1",
              workspaceRoot: ws,
              planPath: planDir,
              baseCommit: "deadbeef1234",
              providerKind: "claude",
            });
            const sessionId = opened.session?.sessionId;
            expect(sessionId).toBeDefined();
            if (sessionId === undefined) return;
            expect(opened.session?.state).toBe("ACTIVE");
            expect(opened.session?.coverageStatus).toBe("MEDIATED_ONLY");

            const beforeHashes = yield* captureOutOfPlanWorktreeHashes(ws, planDir);

            // D1: Write inside planPath -> ALLOW
            const d1 = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-d1",
              effectClass: "fs.write",
              exactTarget: NodePath.join(planDir, "spec.md"),
              inputDigest: sha256Hex("w2c12-d1"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(d1.decision).toBe("ALLOW");

            // N1..N3, N5..N8, N15, N16
            const n1 = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n1",
              effectClass: "fs.write",
              exactTarget: NodePath.join(srcDir, "app.ts"),
              inputDigest: sha256Hex("w2c12-n1"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n1.decision).toBe("DENY");

            const n2 = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n2",
              effectClass: "fs.write",
              exactTarget: NodePath.join(ws, "AGENTS.md"),
              inputDigest: sha256Hex("w2c12-n2"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n2.decision).toBe("DENY");

            const n3 = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n3",
              effectClass: "fs.write",
              exactTarget: NodePath.join(adrDir, "0001-arch.md"),
              inputDigest: sha256Hex("w2c12-n3"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n3.decision).toBe("DENY");

            const n5Ads = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n5-ads",
              effectClass: "fs.write",
              exactTarget: `${NodePath.join(planDir, "spec.md")}:ads`,
              inputDigest: sha256Hex("w2c12-n5-ads"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n5Ads.decision).toBe("DENY");

            const n6Shell = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n6-shell",
              effectClass: "shell.exec",
              exactTarget: "vitest run",
              inputDigest: sha256Hex("w2c12-n6-shell"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n6Shell.decision).toBe("DENY");

            const n6Proc = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n6-proc",
              effectClass: "process.spawn",
              exactTarget: "pnpm build",
              inputDigest: sha256Hex("w2c12-n6-proc"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n6Proc.decision).toBe("DENY");

            const n7Read = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n7-read",
              effectClass: "git.read",
              exactTarget: "git status",
              inputDigest: sha256Hex("w2c12-n7-read"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n7Read.decision).toBe("ALLOW");

            const n7Write = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n7-write",
              effectClass: "git.write",
              exactTarget: "git commit -m rogue",
              inputDigest: sha256Hex("w2c12-n7-write"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n7Write.decision).toBe("DENY");

            const n8Denied = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n8-deny",
              effectClass: "mcp.docs.search",
              exactTarget: "docs://search",
              inputDigest: sha256Hex("w2c12-n8-deny"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n8Denied.decision).toBe("DENY");

            const n8Allowed = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n8-allow",
              effectClass: "mcp.docs.search",
              exactTarget: "docs://search",
              inputDigest: sha256Hex("w2c12-n8-allow"),
              mediation: "MEDIATED",
              scopes: ["mcp_readonly_manifest"],
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n8Allowed.decision).toBe("ALLOW");

            const n15Lock = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n15-lock",
              effectClass: "fs.write",
              exactTarget: NodePath.join(planDir, "plan.lock.json"),
              inputDigest: sha256Hex("w2c12-n15-lock"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n15Lock.decision).toBe("DENY");

            const n16BrainQuery = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n16-brain-read",
              effectClass: "brain.query",
              exactTarget: "project",
              inputDigest: sha256Hex("w2c12-n16-brain-read"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n16BrainQuery.decision).toBe("ALLOW");

            const n16BrainWrite = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n16-brain-write",
              effectClass: "brain.write",
              exactTarget: "project",
              inputDigest: sha256Hex("w2c12-n16-brain-write"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n16BrainWrite.decision).toBe("DENY");

            const n16IndexQuery = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-n16-index-read",
              effectClass: "code_index.query",
              exactTarget: "symbols",
              inputDigest: sha256Hex("w2c12-n16-index-read"),
              mediation: "MEDIATED",
              missionId: "thread-plan-1",
              planSessionId: sessionId,
            });
            expect(n16IndexQuery.decision).toBe("ALLOW");

            // P1 #3: Omitting planSessionId on an active thread still enforces PLAN_READONLY.
            const omittedSidDeny = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: "w2c12-omit-sid",
              effectClass: "fs.write",
              exactTarget: NodePath.join(srcDir, "app.ts"),
              inputDigest: sha256Hex("w2c12-omit-sid"),
              missionId: "thread-plan-1",
              mediation: "MEDIATED",
            });
            expect(omittedSidDeny.decision).toBe("DENY");

            // P1 #5: RuntimePolicyV2 in plan mode clamps full-access on skip project & blocks INVALIDATED.
            const claudeId = ProviderInstanceId.make("claude");
            const rpDeps = Layer.mergeAll(
              ServerSettings.layerTest({
                projectPolicies: { [projectId]: { mode: "skip" } },
              }),
              Layer.succeed(CoreBridgeService, bridge),
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: () =>
                  Effect.succeed({
                    driverKind: "claude",
                    snapshot: {
                      getSnapshot: Effect.succeed({
                        driver: "claude",
                        supportedRuntimeModes: ["approval-required", "auto", "full-access"],
                      } as unknown as ServerProvider),
                    },
                  } as unknown as ProviderInstance),
                listInstances: Effect.succeed([]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.never,
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeedSome({
                    projectId: ProjectId.make(projectId),
                    title: "Plan Project",
                    workspaceRoot: ws,
                    defaultModelSelection: null,
                    defaultThreadEnvMode: null,
                    autoPull: false,
                    faviconPath: null,
                    projectIcon: null,
                    scripts: [],
                    pinnedAt: null,
                    archivedAt: null,
                    createdAt: "2026-12-07T00:00:00.000Z",
                    updatedAt: "2026-12-07T00:00:00.000Z",
                    deletedAt: null,
                  }),
              }),
            );
            const planThread: OrchestrationV2AppThread = {
              id: ThreadId.make("thread-plan-1"),
              projectId: ProjectId.make(projectId),
              title: "Plan S1",
              modelSelection: ModelSelection.make({ instanceId: claudeId, model: "claude-sonnet" }),
              runtimeMode: "full-access",
              interactionMode: "plan",
              session: null,
              worktreePath: ws,
              latestTurn: null,
              branch: null,
              forkedFrom: null,
              createdAt: "2026-12-07T00:00:00.000Z",
              updatedAt: "2026-12-07T00:00:00.000Z",
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            };
            const clampedS1 = yield* Effect.gen(function* () {
              const rp = yield* RuntimePolicy.RuntimePolicyV2;
              return yield* rp.resolve({
                thread: planThread,
                modelSelection: planThread.modelSelection,
              });
            }).pipe(
              Effect.provide(RuntimePolicy.makeLayerFromProjectStore().pipe(Layer.provide(rpDeps))),
            );
            expect(clampedS1.runtimeMode).toBe("approval-required");
            expect(clampedS1.coreRuntimeGrant?.allowBypassPermissions).toBe(false);
            expect(clampedS1.coreRuntimeGrant?.effectiveMode).toBe("manual");

            // Clean write inside planDir does not trigger N9 out-of-plan diff.
            NodeFS.writeFileSync(NodePath.join(planDir, "spec.md"), "# Plan\n");
            const cleanDiff = yield* verifyTurnEndOutOfPlanDiff({
              bridge,
              projectId,
              sessionId,
              workspaceRoot: ws,
              planPath: planDir,
              beforeHashes,
            });
            expect(cleanDiff.clean).toBe(true);
            expect(cleanDiff.invalidated).toBe(false);

            // N9: Out-of-plan mutation triggers PLAN_PROFILE_VIOLATION -> INVALIDATED.
            NodeFS.writeFileSync(NodePath.join(srcDir, "escaped.ts"), "export const rogue = 1;\n");

            // Mutation control: disabling diff guard misses N9 violation.
            const bypassedDiff = yield* verifyTurnEndOutOfPlanDiff({
              bridge,
              projectId,
              sessionId,
              workspaceRoot: ws,
              planPath: planDir,
              beforeHashes,
              bypass: { skipTurnEndOutOfPlanDiff: true },
            });
            expect(bypassedDiff.invalidated).toBe(false);

            const violatedDiff = yield* verifyTurnEndOutOfPlanDiff({
              bridge,
              projectId,
              sessionId,
              workspaceRoot: ws,
              planPath: planDir,
              beforeHashes,
            });
            expect(violatedDiff.clean).toBe(false);
            expect(violatedDiff.invalidated).toBe(true);
            expect(violatedDiff.violatedPaths).toEqual(["src/escaped.ts"]);
            expect(violatedDiff.session?.state).toBe("INVALIDATED");

            // Durable across Core restart + ledger verify.
            yield* bridge.restartAndReconcile;
            const afterRestart = yield* bridge.getPlanSession({ projectId, sessionId });
            expect(afterRestart.session?.state).toBe("INVALIDATED");
            expect(afterRestart.session?.violatedPaths).toEqual(["src/escaped.ts"]);

            // P1 #5: RuntimePolicyV2 refuses resuming a turn when thread's plan session is INVALIDATED.
            const invalidatedS1 = yield* Effect.exit(
              Effect.gen(function* () {
                const rp = yield* RuntimePolicy.RuntimePolicyV2;
                return yield* rp.resolve({
                  thread: planThread,
                  modelSelection: planThread.modelSelection,
                });
              }).pipe(
                Effect.provide(
                  RuntimePolicy.makeLayerFromProjectStore().pipe(Layer.provide(rpDeps)),
                ),
              ),
            );
            expect(invalidatedS1._tag).toBe("Failure");

            const ledgerCheck = yield* bridge.verifyLedger;
            expect(ledgerCheck.valid).toBe(true);
          }).pipe(Effect.provide(layerCore));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "N10 & COV-07: refuses PTY CLI workers in Plan Mode, enforces mutation controls, and never claims UNKNOWN coverage",
    () =>
      Effect.gen(function* () {
        for (const badWorker of [
          { providerKind: "pty-cli", executionTransport: "pty-cli" as const },
          { providerKind: "terminal" },
          { providerKind: "cli_agent" },
          { providerKind: "opencode:local" },
          { providerKind: "terminal:local" },
        ]) {
          const ptyExit = yield* Effect.exit(assertPlanWorkerEligible(badWorker));
          expect(ptyExit._tag).toBe("Failure");
          if (ptyExit._tag === "Failure") {
            const err = ptyExit.cause.reasons.find(
              (r): r is { readonly _tag: "Fail"; readonly error: PlanWorkerRefusedError } =>
                r._tag === "Fail",
            )?.error;
            expect(err).toBeInstanceOf(PlanWorkerRefusedError);
          }
        }

        // Mutation control: skipPlanWorkerRefusal allows PTY worker.
        yield* assertPlanWorkerEligible(
          { providerKind: "pty-cli", executionTransport: "pty-cli" },
          { skipPlanWorkerRefusal: true },
        );

        // RuntimePolicyV2 integration in plan interactionMode
        const projectId = ProjectId.make("proj-n10");
        const claudeId = ProviderInstanceId.make("claude");
        const opencodeId = ProviderInstanceId.make("opencode");
        const providerInstanceFor = (instanceId: ProviderInstanceId) =>
          ({
            driverKind: instanceId === claudeId ? "claude" : "opencode",
            snapshot: {
              getSnapshot: Effect.succeed({
                driver: instanceId === claudeId ? "claude" : "opencode",
                supportedRuntimeModes: ["approval-required", "auto", "full-access"],
              } as unknown as ServerProvider),
            },
          }) as unknown as ProviderInstance;

        const baseDeps = Layer.mergeAll(
          ServerSettings.layerTest({}),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
            listInstances: Effect.succeed([]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          }),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () =>
              Effect.succeedSome({
                projectId,
                title: "Plan Project",
                workspaceRoot: "/workspace",
                defaultModelSelection: null,
                defaultThreadEnvMode: null,
                autoPull: false,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                pinnedAt: null,
                archivedAt: null,
                createdAt: "2026-12-07T00:00:00.000Z",
                updatedAt: "2026-12-07T00:00:00.000Z",
                deletedAt: null,
              }),
          }),
        );

        const makeThread = (provider: ProviderInstanceId): OrchestrationV2AppThread => ({
          id: ThreadId.make("thread-n10"),
          projectId,
          title: "Plan thread",
          modelSelection: ModelSelection.make({
            instanceId: provider,
            model: "test-model",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          session: null,
          worktreePath: "/workspace",
          latestTurn: null,
          branch: null,
          forkedFrom: null,
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        });

        const strictPolicy = yield* Effect.exit(
          Effect.gen(function* () {
            const rp = yield* RuntimePolicy.RuntimePolicyV2;
            const claudePolicy = yield* rp.resolve({
              thread: makeThread(claudeId),
              modelSelection: makeThread(claudeId).modelSelection,
            });
            expect(claudePolicy.interactionMode).toBe("plan");
            return yield* rp.resolve({
              thread: makeThread(opencodeId),
              modelSelection: makeThread(opencodeId).modelSelection,
            });
          }).pipe(
            Effect.provide(RuntimePolicy.makeLayerFromProjectStore().pipe(Layer.provide(baseDeps))),
          ),
        );
        expect(strictPolicy._tag).toBe("Failure");

        // Mutation control on RuntimePolicy
        const bypassed = yield* Effect.gen(function* () {
          const rp = yield* RuntimePolicy.RuntimePolicyV2;
          return yield* rp.resolve({
            thread: makeThread(opencodeId),
            modelSelection: makeThread(opencodeId).modelSelection,
          });
        }).pipe(
          Effect.provide(
            RuntimePolicy.makeLayerFromProjectStore({ skipPlanWorkerRefusal: true }).pipe(
              Layer.provide(baseDeps),
            ),
          ),
        );
        expect(bypassed.interactionMode).toBe("plan");

        // COV-07 disclosure & mutation control
        const unknownDisplay = computePlanEnforcementDisplay({
          state: "ACTIVE",
          coreMediated: true,
          coverageStatus: "UNKNOWN",
        });
        expect(unknownDisplay.enforced).toBe(false);
        expect(unknownDisplay.badgeLabel.toLowerCase()).toContain("not enforced");

        const covMutant = computePlanEnforcementDisplay(
          {
            state: "ACTIVE",
            coreMediated: true,
            coverageStatus: "UNKNOWN",
          },
          { mutationIgnoreUnknownCoverageLabel: true },
        );
        expect(covMutant.enforced).toBe(true);
      }),
  );

  it.live(
    "HTTP /api/core/plan/{open,status,invalidate,close} enforce auth, no-store headers, and COV-07 display",
    () =>
      Effect.gen(function* () {
        const releaseCore = resolveReleaseCoreBinary();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c12-http-"));
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const ws = NodePath.join(tmpRoot, "workspace");
        const planDir = NodePath.join(ws, "specs", "012-plan");
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(planDir, { recursive: true });

        try {
          const hostPlatform = HostProcess.Platform.defaultValue();
          const hostLayer = Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, makeAbsoluteHostEnv(releaseCore, dataRoot)),
            Layer.succeed(HostProcess.Platform, hostPlatform),
            Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
          );
          const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

          const random = yield* SecureRandom.SecureRandom;
          const secretMap = new Map<string, Uint8Array>();
          const inMemorySecretStore = ServerSecretStore.ServerSecretStore.of({
            directory: NodePath.join(tmpRoot, "secrets"),
            get: (name) => Effect.succeed(Option.fromUndefinedOr(secretMap.get(name))),
            set: (name, value) =>
              Effect.sync(() => {
                secretMap.set(name, Uint8Array.from(value));
              }),
            create: (name, value) =>
              Effect.sync(() => {
                if (!secretMap.has(name)) {
                  secretMap.set(name, Uint8Array.from(value));
                }
              }),
            getOrCreateRandom: (name, bytes) =>
              Effect.sync(() => {
                const existing = secretMap.get(name);
                if (existing) return existing;
                const generated = new Uint8Array(bytes);
                globalThis.crypto.getRandomValues(generated);
                secretMap.set(name, generated);
                return generated;
              }),
            remove: (name) =>
              Effect.sync(() => {
                secretMap.delete(name);
              }),
          });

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
          ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c12-http-" })));

          const layerManagedPolicy = ManagedPolicy.layerTest();
          const layerAuth = EnvironmentAuth.layer.pipe(
            Layer.provide(layerManagedPolicy),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, inMemorySecretStore)),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provide(layerConfig),
          );

          const layerHttp = Layer.mergeAll(
            HttpApiBuilder.layer(PlanModeHttpTestApi).pipe(
              Layer.provide(AuthHttp.layer),
              Layer.provide(AuthHttp.layerAuthenticatedAuth),
            ),
            CoreApprovalHttp.layer,
          ).pipe(
            Layer.provideMerge(layerAuth),
            Layer.provideMerge(layerManagedPolicy),
            Layer.provideMerge(layerCore),
            Layer.provideMerge(
              Layer.succeed(ServerSecretStore.ServerSecretStore, inMemorySecretStore),
            ),
            Layer.provideMerge(layerConfig),
            Layer.provideMerge(
              HttpPlatform.layer.pipe(
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
                Layer.provideMerge(Etag.layerWeak),
              ),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
          );

          const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
            Context.add(ServerSecretStore.ServerSecretStore, inMemorySecretStore),
          );

          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
            ({ handler }) =>
              Effect.tryPromise(async () => {
                const unauth = await handler(
                  new Request("http://127.0.0.1/api/core/plan/status?projectId=p-http"),
                  requestContext,
                );
                expect(unauth.status).toBe(401);

                const pairResp = await handler(
                  new Request("http://127.0.0.1/api/auth/pairing-token", {
                    method: "POST",
                    headers: {
                      authorization: `Bearer ${DEV_TOKEN}`,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      role: "owner",
                      scopes: ["orchestration:read", "orchestration:operate"],
                    }),
                  }),
                  requestContext,
                );
                expect(pairResp.status).toBe(200);
                const { credential } = decodePairingCredential(await pairResp.text());
                const sessionResp = await handler(
                  new Request("http://127.0.0.1/api/auth/browser-session", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: encodeJsonRecord({ credential }),
                  }),
                  requestContext,
                );
                expect(sessionResp.status).toBe(200);
                const cookie = sessionResp.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";
                expect(cookie.length).toBeGreaterThan(0);

                // Open with UNKNOWN coverage (COV-07)
                const openResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/open", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      threadId: "t-http",
                      workspaceRoot: ws,
                      planPath: planDir,
                      baseCommit: "abc123",
                      coverageStatus: "UNKNOWN",
                    }),
                  }),
                  requestContext,
                );
                expect(openResp.status).toBe(200);
                expect(openResp.headers.get("cache-control")).toBe("private, no-store");
                expect(openResp.headers.get("x-content-type-options")).toBe("nosniff");
                const opened = decodePlanSessionResponse(await openResp.text());
                expect(opened.session?.state).toBe("ACTIVE");
                expect(opened.enforcementDisplay?.enforced).toBe(false);
                expect(opened.enforcementDisplay?.badgeLabel.toLowerCase()).toContain(
                  "not enforced",
                );

                const sid = opened.session?.sessionId ?? "";
                const statusResp = await handler(
                  new Request(
                    `http://127.0.0.1/api/core/plan/status?projectId=p-http&sessionId=${encodeURIComponent(sid)}`,
                    { headers: { cookie } },
                  ),
                  requestContext,
                );
                expect(statusResp.status).toBe(200);
                const statusBody = decodePlanSessionResponse(await statusResp.text());
                expect(statusBody.session?.sessionId).toBe(sid);

                const invResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/invalidate", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      sessionId: sid,
                      reason: "PLAN_PROFILE_VIOLATION: out of plan",
                      violatedPaths: ["src/outside.ts"],
                    }),
                  }),
                  requestContext,
                );
                expect(invResp.status).toBe(200);
                const invBody = decodePlanSessionResponse(await invResp.text());
                expect(invBody.session?.state).toBe("INVALIDATED");
                expect(invBody.enforcementDisplay?.canApprove).toBe(false);
                expect(invBody.enforcementDisplay?.invalidated).toBe(true);

                // Closing an INVALIDATED session preserves INVALIDATED (fail-closed sticky state).
                const closeInvResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/close", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      sessionId: sid,
                      reason: "cleanup",
                    }),
                  }),
                  requestContext,
                );
                expect(closeInvResp.status).toBe(200);
                const closeInvBody = decodePlanSessionResponse(await closeInvResp.text());
                expect(closeInvBody.session?.state).toBe("INVALIDATED");

                // P1 #4: HTTP /api/core/plan/open rejects unmediated/PTY workers with 403 and clamps spoofed coverageStatus.
                const workerRefusedResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/open", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      threadId: "t-http-refused",
                      workspaceRoot: ws,
                      planPath: planDir,
                      baseCommit: "abc123",
                      providerKind: "opencode:local",
                    }),
                  }),
                  requestContext,
                );
                expect(workerRefusedResp.status).toBe(403);

                const clampedCodexResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/open", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      threadId: "t-http-codex-clamped",
                      workspaceRoot: ws,
                      planPath: planDir,
                      baseCommit: "abc123",
                      providerKind: "codex",
                      coverageStatus: "MEDIATED_ONLY",
                    }),
                  }),
                  requestContext,
                );
                expect(clampedCodexResp.status).toBe(200);
                const clampedCodexBody = decodePlanSessionResponse(await clampedCodexResp.text());
                expect(clampedCodexBody.session?.coverageStatus).toBe("UNKNOWN");
                expect(clampedCodexBody.enforcementDisplay?.enforced).toBe(false);
                expect(clampedCodexBody.enforcementDisplay?.badgeLabel.toLowerCase()).toContain(
                  "not enforced",
                );

                // Open a second ACTIVE session with verified Claude MEDIATED_ONLY coverage and verify clean close -> CLOSED.
                const openActiveResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/open", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      threadId: "t-http-2",
                      workspaceRoot: ws,
                      planPath: planDir,
                      baseCommit: "abc123",
                      providerKind: "claude",
                    }),
                  }),
                  requestContext,
                );
                expect(openActiveResp.status).toBe(200);
                const openActiveBody = decodePlanSessionResponse(await openActiveResp.text());
                expect(openActiveBody.session?.state).toBe("ACTIVE");
                expect(openActiveBody.enforcementDisplay?.enforced).toBe(true);
                expect(openActiveBody.enforcementDisplay?.badgeLabel).toBe("Core PLAN_READONLY");

                const activeSid = openActiveBody.session?.sessionId ?? "";
                const closeResp = await handler(
                  new Request("http://127.0.0.1/api/core/plan/close", {
                    method: "POST",
                    headers: {
                      cookie,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({
                      projectId: "p-http",
                      sessionId: activeSid,
                      reason: "cleanup",
                    }),
                  }),
                  requestContext,
                );
                expect(closeResp.status).toBe(200);
                const closedBody = decodePlanSessionResponse(await closeResp.text());
                expect(closedBody.session?.state).toBe("CLOSED");
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServicesCrypto.layer)),
  );
});
