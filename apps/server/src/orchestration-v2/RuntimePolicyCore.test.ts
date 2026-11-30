import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  ClaudeSettings,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@thehalfmoon/contracts";
import type { ProviderInstance } from "@thehalfmoon/provider-core/server/driver";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  claudeRuntimeQueryPolicyForRuntimePolicy,
  makeClaudeQueryOptions,
} from "./Adapters/ClaudeAdapterV2.ts";
import { buildCodexTurnStartParams } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const projectId = ProjectId.make("project:s1-core-policy");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

function resolveTestCoreBinary(): string | undefined {
  const candidates = [
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
  ];
  return candidates.find((candidate) => NodeFS.existsSync(candidate));
}

function makeThread(
  now: DateTime.Utc,
  runtimeMode: RuntimeMode,
  instanceId: ProviderInstanceId,
): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:s1-core-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "S1 Core RuntimePolicy",
    providerInstanceId: instanceId,
    modelSelection: {
      instanceId,
      model: instanceId === claudeInstanceId ? "claude-sonnet-4-5" : "gpt-5.4",
    },
    runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: "/tmp/s1-worktree",
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const providerInstanceFor = (_instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
      } as ServerProvider),
    },
  }) as ProviderInstance;

function makePolicyLayer(input: {
  readonly bridgeLayer: Layer.Layer<CoreBridgeService>;
  readonly env?: Record<string, string | undefined>;
  readonly bypass?: RuntimePolicy.S1BypassFlags;
}) {
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, input.env ?? {}),
    Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
    Layer.succeed(HostProcess.HomeDirectory, NodeOS.tmpdir()),
  );
  return RuntimePolicy.makeLayerFromProjectStore(input.bypass).pipe(
    Layer.provide(ServerSettings.layerTest({})),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "S1 Project",
            workspaceRoot: "/tmp/s1-worktree",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-11-30T00:00:00.000Z",
            updatedAt: "2026-11-30T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
    Layer.provideMerge(input.bridgeLayer),
    Layer.provide(hostLayer),
  );
}

it.live(
  "C-07 / POL-02: clamps full-access on unconfigured Core and clamps Claude + Codex downstream parameters",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-07 RuntimePolicyCore test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s1-pol02-"));
      try {
        const hostEnv: Record<string, string | undefined> = {
          ...process.env,
          ZAIN_CORE_PATH: corePath,
          ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
        };
        const bridgeLayer = CoreBridgeService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, hostEnv),
              Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
              Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
            ),
          ),
        );
        const testLayer = makePolicyLayer({ bridgeLayer, env: hostEnv });

        yield* Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;
          const now = yield* DateTime.now;

          const resolved = yield* policy.resolve({
            thread: makeThread(now, "full-access", claudeInstanceId),
            modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" },
          });
          expect(resolved.runtimeMode).toBe("approval-required");
          expect(resolved.coreRuntimeGrant?.mediated).toBe(true);
          expect(resolved.coreRuntimeGrant?.allowBypassPermissions).toBe(false);
          expect(resolved.coreRuntimeGrant?.effectiveMode).toBe("manual");

          // Downstream Claude adapter must refuse bypassPermissions and force callback mediation.
          const claudeQueryPolicy = claudeRuntimeQueryPolicyForRuntimePolicy(resolved);
          expect(claudeQueryPolicy.permissionMode).toBe("default");
          expect(claudeQueryPolicy.installPermissionCallback).toBe(true);

          // Downstream Codex adapter must clamp never/dangerFullAccess into safe defaults.
          const codexParams = yield* buildCodexTurnStartParams({
            nativeThreadId: "native-codex-s1",
            codexInput: [{ type: "text", text: "check policy" }],
            runtimePolicy: {
              ...resolved,
              approvalPolicy: "never",
              sandboxPolicy: { type: "dangerFullAccess" },
            },
            modelSelection: {
              instanceId: codexInstanceId,
              model: "gpt-5.4",
            } satisfies ModelSelection,
          });
          expect(codexParams.approvalPolicy).toBe("untrusted");
          expect(codexParams.sandboxPolicy?.type).toBe("readOnly");
        }).pipe(Effect.provide(testLayer));
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);

it.live(
  "C-07: grants mediated full-access bypass only after explicit Core skip policy and records ledger proof",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-07 skip policy test.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s1-skip-"));
      try {
        const hostEnv: Record<string, string | undefined> = {
          ...process.env,
          ZAIN_CORE_PATH: corePath,
          ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
        };
        const bridgeLayer = CoreBridgeService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, hostEnv),
              Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
              Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
            ),
          ),
        );
        const testLayer = makePolicyLayer({ bridgeLayer, env: hostEnv });

        yield* Effect.gen(function* () {
          const bridge = yield* CoreBridgeService;
          const policy = yield* RuntimePolicy.RuntimePolicyV2;
          const now = yield* DateTime.now;

          yield* bridge.ensureStartupReady;
          yield* bridge.setProjectPolicy({ projectId, mode: "skip" });

          const resolved = yield* policy.resolve({
            thread: makeThread(now, "full-access", claudeInstanceId),
            modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" },
          });
          expect(resolved.runtimeMode).toBe("full-access");
          expect(resolved.coreRuntimeGrant?.mediated).toBe(true);
          expect(resolved.coreRuntimeGrant?.allowBypassPermissions).toBe(true);
          expect(resolved.coreRuntimeGrant?.effectiveMode).toBe("skip");
          expect(typeof resolved.coreRuntimeGrant?.grantId).toBe("string");

          const verify = yield* bridge.verifyLedger;
          expect(verify.valid).toBe(true);
          expect(verify.eventCount).toBeGreaterThanOrEqual(4);
        }).pipe(Effect.provide(testLayer));
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);

it.live(
  "C-07: unavailable Core clamps offline across all modes, prevents launchArgs escalation, and fails closed when ZAIN_REQUIRE_CORE_MEDIATION=1",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const runOfflineResolve = (candidateMode: RuntimeMode) =>
        Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;
          return yield* policy.resolve({
            thread: makeThread(now, candidateMode, claudeInstanceId),
            modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" },
          });
        }).pipe(Effect.provide(makePolicyLayer({ bridgeLayer: CoreBridgeService.layerNoop() })));

      for (const candidateMode of ["full-access", "auto", "auto-accept-edits"] as const) {
        const clampedOffline = yield* runOfflineResolve(candidateMode);
        expect(clampedOffline.runtimeMode).toBe("approval-required");
        expect(clampedOffline.coreRuntimeGrant?.allowBypassPermissions).toBe(false);
        expect(clampedOffline.coreRuntimeGrant?.effectiveMode).toBe("manual");

        const claudePolicy = claudeRuntimeQueryPolicyForRuntimePolicy({
          ...clampedOffline,
          runtimeMode: "auto",
        });
        expect(claudePolicy.permissionMode).toBe("default");
        expect(claudePolicy.installPermissionCallback).toBe(true);

        const codexParams = yield* buildCodexTurnStartParams({
          nativeThreadId: `native-codex-offline-${candidateMode}`,
          codexInput: [{ type: "text", text: "check manual clamp" }],
          runtimePolicy: {
            ...clampedOffline,
            runtimeMode: "auto",
            approvalPolicy: "on-request",
            sandboxPolicy: { type: "workspaceWrite" },
          },
          modelSelection: {
            instanceId: codexInstanceId,
            model: "gpt-5.4",
          } satisfies ModelSelection,
        });
        expect(codexParams.approvalPolicy).toBe("untrusted");
        expect(codexParams.sandboxPolicy?.type).toBe("readOnly");
      }

      const clampedOffline = yield* runOfflineResolve("full-access");
      const claudeSettings = decodeClaudeSettings({
        launchArgs:
          "--dangerously-skip-permissions --allow-dangerously-skip-permissions --permission-mode bypassPermissions",
      });
      const clampedQueryOptions = makeClaudeQueryOptions({
        modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" },
        nativeThreadId: "native-claude-launch-clamp",
        resume: false,
        cwd: "/tmp/s1-worktree",
        settings: claudeSettings,
        permissionMode: "default",
        allowDangerouslySkipPermissions: true,
        coreRuntimeGrant: clampedOffline.coreRuntimeGrant,
      });
      expect(clampedQueryOptions.permissionMode).toBe("default");
      expect(clampedQueryOptions.allowDangerouslySkipPermissions).toBeUndefined();
      expect(clampedQueryOptions.extraArgs?.["allow-dangerously-skip-permissions"]).toBeUndefined();

      const strictExit = yield* Effect.exit(
        Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;
          return yield* policy.resolve({
            thread: makeThread(now, "full-access", claudeInstanceId),
            modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" },
          });
        }).pipe(
          Effect.provide(
            makePolicyLayer({
              bridgeLayer: CoreBridgeService.layerNoop(),
              env: { ZAIN_REQUIRE_CORE_MEDIATION: "1" },
            }),
          ),
        ),
      );
      expect(Exit.isFailure(strictExit)).toBe(true);
    }),
);

it.live(
  "C-07 / POL-02 mutation control: skipCoreRuntimeClamp leaks unclamped full-access on unconfigured Core",
  () =>
    Effect.gen(function* () {
      const corePath = resolveTestCoreBinary();
      if (corePath === undefined) {
        throw new Error("Compiled zain-core.exe is required for C-07 mutation control.");
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-s1-mutant-"));
      try {
        const hostEnv: Record<string, string | undefined> = {
          ...process.env,
          ZAIN_CORE_PATH: corePath,
          ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
        };
        const bridgeLayer = CoreBridgeService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, hostEnv),
              Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
              Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
            ),
          ),
        );
        const mutantLayer = makePolicyLayer({
          bridgeLayer,
          env: hostEnv,
          bypass: { skipCoreRuntimeClamp: true },
        });

        yield* Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;
          const now = yield* DateTime.now;
          const resolved = yield* policy.resolve({
            thread: makeThread(now, "full-access", claudeInstanceId),
            modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" },
          });
          expect(resolved.runtimeMode).toBe("full-access");
          expect(resolved.coreRuntimeGrant).toBeUndefined();
        }).pipe(Effect.provide(mutantLayer));
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }),
);
