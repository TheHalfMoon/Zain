// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings as ServerSettingsModel,
  ThreadId,
} from "@thehalfmoon/contracts";
import type { DeepPartial } from "@thehalfmoon/contracts";
import { AcpCorePepService } from "@thehalfmoon/provider-acp/server/clientPolicy";
import type { ProviderInstance } from "@thehalfmoon/provider-core/server/driver";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { CoreCallerAuthority, mediateServerEffect } from "../coreBridge/CoreSeamMediation.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import { layer as orchestrationEventStoreLayer } from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { AcpCorePepLive } from "../provider/acp/AcpCorePepLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CorePolicyCompilerBypassService } from "./CorePolicyCompiler.ts";
import {
  buildWorkspaceTreeMutations,
  captureWorkspaceFileHashSnapshot,
  snapshotToCoreTreeEntries,
} from "./EffectMediationTagging.ts";
import {
  completeHumanApprovedProviderTool,
  mediateProviderToolProposal,
  resolveCorePermissionModeForRuntimePolicy,
} from "./ProviderApprovalMediation.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const claudeInstanceId = ProviderInstanceId.make("claude");

function resolveReleaseCoreBinary(): string {
  const found = [
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
  ].find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled zain-core.exe is required for Wave 2C-1 tests.");
  }
  return found;
}

function makeThread(
  now: DateTime.Utc,
  projectId: ProjectId,
  workspaceRoot: string,
  runtimeMode: RuntimeMode,
): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:wave2c1-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Wave 2C-1 Policy & Coverage",
    providerInstanceId: claudeInstanceId,
    modelSelection: {
      instanceId: claudeInstanceId,
      model: "claude-sonnet-4-5",
    } satisfies ModelSelection,
    runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: workspaceRoot,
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

function makeWave2C1Layer(input: {
  readonly tmpRoot: string;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly settingsOverrides?: DeepPartial<ServerSettingsModel> | undefined;
}) {
  const fakeHome = NodePath.join(input.tmpRoot, "fake-home");
  NodeFS.mkdirSync(fakeHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZAIN_CORE_PATH: resolveReleaseCoreBinary(),
    ZAIN_CORE_DATA_ROOT: NodePath.join(input.tmpRoot, "core-data"),
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
  };
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, env),
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.HomeDirectory, fakeHome),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const database = SqlitePersistence.layerMemory;
  const eventStoreLayer = orchestrationEventStoreLayer.pipe(Layer.provide(database));
  const coreLayer = CoreBridgeService.layer.pipe(Layer.provideMerge(hostLayer));
  const processHostLayer = ProcessHost.layer.pipe(Layer.provideMerge(hostLayer));
  const fsGateLayer = FsGate.layer.pipe(
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(hostLayer),
    Layer.provideMerge(
      Layer.succeed(FsGateTestQuotaService, {
        availableBytes: 50_000_000_000,
        totalBytes: 200_000_000_000,
      }),
    ),
  );
  const acpPepLayer = AcpCorePepLive.layer.pipe(
    Layer.provideMerge(coreLayer),
    Layer.provideMerge(fsGateLayer),
    Layer.provideMerge(processHostLayer),
    Layer.provideMerge(eventStoreLayer),
    Layer.provideMerge(hostLayer),
  );
  const configLayer = ServerConfig.ServerConfig.layerTest(input.tmpRoot, {
    prefix: "zain-wave2c1-",
  }).pipe(Layer.provide(hostLayer));
  const settingsLayer = ServerSettings.layerTest(input.settingsOverrides ?? {}).pipe(
    Layer.provideMerge(Layer.mergeAll(hostLayer, configLayer)),
  );
  const providerInstanceLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: () =>
      Effect.succeed({
        snapshot: {
          getSnapshot: Effect.succeed({
            supportedRuntimeModes: [
              "approval-required",
              "auto-accept-edits",
              "auto",
              "full-access",
            ],
          } as ServerProvider),
        },
      } as ProviderInstance),
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  });
  const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () =>
      Effect.succeedSome({
        projectId: input.projectId,
        title: "Wave 2C-1 Project",
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-03T00:00:00.000Z",
        updatedAt: "2026-12-03T00:00:00.000Z",
        deletedAt: null,
      }),
  });
  const runtimePolicyLayer = RuntimePolicy.makeLayerFromProjectStore().pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(providerInstanceLayer),
    Layer.provideMerge(projectStoreLayer),
    Layer.provideMerge(coreLayer),
    Layer.provideMerge(hostLayer),
  );

  return Layer.mergeAll(
    hostLayer,
    database,
    eventStoreLayer,
    coreLayer,
    processHostLayer,
    fsGateLayer,
    acpPepLayer,
    configLayer,
    settingsLayer,
    providerInstanceLayer,
    projectStoreLayer,
    runtimePolicyLayer,
    IdAllocator.layer,
  );
}

describe("Wave 2C-1: C-15 Permission Policy & C-23 Coverage / ACE", () => {
  it.live(
    "C-15 / V1-02 / F-07 / V1-17: compiles Skip + multi-surface git_push Ask + WebFetch Blocked to Core and invalidates stale grants on settings change",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-c15-live-"));
        try {
          const workspace = NodePath.join(tmpRoot, "workspace");
          NodeFS.mkdirSync(workspace, { recursive: true });
          const projectId = ProjectId.make("project:wave2c1-c15");

          const baseLayer = makeWave2C1Layer({
            tmpRoot,
            projectId,
            workspaceRoot: workspace,
            settingsOverrides: {
              corePermissionMode: "skip",
              defaultRuntimeMode: "auto",
              permissionToolRules: [
                {
                  id: "builtin:git_push",
                  toolId: "git_push",
                  effectClassPrefix: "git.push",
                  effect: "ask",
                },
                {
                  id: "builtin:web_fetch",
                  toolId: "web_fetch",
                  effectClassPrefix: "net.",
                  effect: "blocked",
                },
              ],
            },
          });

          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            const policy = yield* RuntimePolicy.RuntimePolicyV2;
            const settingsService = yield* ServerSettings.ServerSettingsService;
            const now = yield* DateTime.now;
            yield* coreBridge.ensureStartupReady;

            const thread = makeThread(now, projectId, workspace, "auto");
            const resolved = yield* policy.resolve({
              thread,
              modelSelection: thread.modelSelection,
            });

            // F-07 preserved: mediated Skip never escalates to allowBypassPermissions: true.
            expect(resolved.runtimeMode).toBe("auto");
            expect(resolved.coreRuntimeGrant?.mediated).toBe(true);
            expect(resolved.coreRuntimeGrant?.effectiveMode).toBe("skip");
            expect(resolved.coreRuntimeGrant?.allowBypassPermissions).toBe(false);

            const effectiveMode = resolveCorePermissionModeForRuntimePolicy(resolved);
            expect(effectiveMode).toBe("skip");

            // Routine process.spawn dispatches automatically in mediated Skip mode.
            const routineExec = yield* mediateProviderToolProposal({
              coreBridge,
              projectId,
              provider: "claude",
              sessionOrThreadKey: "sess-c15",
              missionId: String(thread.id),
              operationPrefix: "c15-routine",
              toolUseOrItemId: "tool-npm-test",
              toolKind: "exec",
              toolName: "Bash",
              targetPaths: [],
              commandText: "npm test",
              rawInput: { command: "npm test" },
              workspaceRoot: workspace,
              platform: hostPlatform,
              permissionMode: effectiveMode,
              serverSettings: settingsService,
            });
            expect(routineExec.status).toBe("dispatched");
            if (routineExec.status === "dispatched") {
              yield* coreBridge.reportEffect({
                projectId,
                dispatchId: routineExec.dispatchId,
                outcome: "UNKNOWN",
              });
            }

            // V1-02 Surface A: shell `git push` prompts via compiled Ask rule `builtin:git_push:1`.
            const shellGitPush = yield* mediateProviderToolProposal({
              coreBridge,
              projectId,
              provider: "claude",
              sessionOrThreadKey: "sess-c15",
              missionId: String(thread.id),
              operationPrefix: "c15-git-push-shell",
              toolUseOrItemId: "tool-bash-push",
              toolKind: "exec",
              toolName: "Bash",
              targetPaths: [],
              commandText: "git push origin feat/c15",
              rawInput: { command: "git push origin feat/c15" },
              workspaceRoot: workspace,
              platform: hostPlatform,
              permissionMode: effectiveMode,
              serverSettings: settingsService,
            });
            expect(shellGitPush.status).toBe("require_approval");
            if (shellGitPush.status === "require_approval") {
              expect(shellGitPush.reason).toContain("builtin:git_push:1");

              // Human grants acceptForSession once -> second git push reuses session grant.
              const approved = yield* completeHumanApprovedProviderTool({
                coreBridge,
                projectId,
                logicalOperationId: `${shellGitPush.logicalOperationId}:approved`,
                effectClass: shellGitPush.effectClass,
                exactTarget: shellGitPush.exactTarget,
                inputDigest: shellGitPush.inputDigest,
                principalId: shellGitPush.principalId,
                missionId: String(thread.id),
                scopes: shellGitPush.scopes,
                issueScopedSessionGrant: true,
              });
              expect(approved.approved).toBe(true);
              if (approved.approved) {
                yield* coreBridge.reportEffect({
                  projectId,
                  dispatchId: approved.dispatchId,
                  outcome: "UNKNOWN",
                });
                expect(approved.sessionGrantId).toBeDefined();

                const reusedPush = yield* mediateProviderToolProposal({
                  coreBridge,
                  projectId,
                  provider: "claude",
                  sessionOrThreadKey: "sess-c15",
                  missionId: String(thread.id),
                  operationPrefix: "c15-git-push-shell",
                  toolUseOrItemId: "tool-bash-push-reused",
                  toolKind: "exec",
                  toolName: "Bash",
                  targetPaths: [],
                  commandText: "git push origin feat/c15",
                  rawInput: { command: "git push origin feat/c15" },
                  workspaceRoot: workspace,
                  platform: hostPlatform,
                  permissionMode: effectiveMode,
                  authorizationGrantId: approved.sessionGrantId,
                  serverSettings: settingsService,
                });
                expect(reusedPush.status).toBe("dispatched");
                if (reusedPush.status === "dispatched") {
                  yield* coreBridge.reportEffect({
                    projectId,
                    dispatchId: reusedPush.dispatchId,
                    outcome: "UNKNOWN",
                  });
                }

                // Mid-session settings change bumps policy_epoch and invalidates the old session grant (`V1-17`).
                const currentSettings = yield* settingsService.getSettings;
                yield* settingsService.updateSettings({
                  permissionToolRules: [
                    ...currentSettings.permissionToolRules,
                    {
                      id: "builtin:shell_command",
                      toolId: "shell_command",
                      effectClassPrefix: "process.spawn",
                      effect: "blocked",
                    },
                  ],
                });

                const blockedAfterUpdate = yield* mediateProviderToolProposal({
                  coreBridge,
                  projectId,
                  provider: "claude",
                  sessionOrThreadKey: "sess-c15",
                  missionId: String(thread.id),
                  operationPrefix: "c15-git-push-after-block",
                  toolUseOrItemId: "tool-bash-push-blocked",
                  toolKind: "exec",
                  toolName: "Bash",
                  targetPaths: [],
                  commandText: "git push origin feat/c15",
                  rawInput: { command: "git push origin feat/c15" },
                  workspaceRoot: workspace,
                  platform: hostPlatform,
                  permissionMode: effectiveMode,
                  authorizationGrantId: approved.sessionGrantId,
                  serverSettings: settingsService,
                });
                expect(blockedAfterUpdate.status).toBe("denied");
                if (blockedAfterUpdate.status === "denied") {
                  expect(blockedAfterUpdate.reason).toContain("builtin:shell_command:0");
                }
              }
            }

            // V1-02 Surface B: S7 `git.push` via CoreSeamMediation prompts / fails closed against `builtin:git_push:0`.
            const s7Exit = yield* Effect.exit(
              mediateServerEffect({
                projectId,
                streamId: String(thread.id),
                operationPrefix: "git-vcs-push",
                effectClass: "git.push",
                exactTarget: "origin:refs/heads/feat/c15",
                inputPayload: "origin:refs/heads/feat/c15",
                scopes: [],
                mapMediationError: (reason) => new Error(reason),
                run: () => Effect.die("S7 git.push should not execute when Ask rule is active"),
              }).pipe(
                Effect.provideService(CoreCallerAuthority, {
                  kind: "agent-thread",
                  threadId: String(thread.id),
                  providerInstanceId: String(claudeInstanceId),
                  runtimeMode: "auto",
                  projectId,
                }),
              ),
            );
            expect(Exit.isFailure(s7Exit)).toBe(true);
            if (Exit.isFailure(s7Exit)) {
              expect(String(s7Exit.cause)).toContain("REQUIRE_APPROVAL");
              expect(String(s7Exit.cause)).toContain("builtin:git_push:0");
            }

            // WebFetch Blocked rule denies even in Skip mode (`builtin:web_fetch:0`).
            const blockedWebFetch = yield* mediateProviderToolProposal({
              coreBridge,
              projectId,
              provider: "claude",
              sessionOrThreadKey: "sess-c15",
              missionId: String(thread.id),
              operationPrefix: "c15-webfetch",
              toolUseOrItemId: "tool-webfetch",
              toolKind: "exec",
              toolName: "WebFetch",
              targetPaths: [],
              rawInput: { url: "https://example.com" },
              workspaceRoot: workspace,
              platform: hostPlatform,
              permissionMode: effectiveMode,
              serverSettings: settingsService,
            });
            expect(blockedWebFetch.status).toBe("denied");
            if (blockedWebFetch.status === "denied") {
              expect(blockedWebFetch.reason).toContain("builtin:web_fetch:0");
            }

            // P1 #1: S7 `pull_request`, `git_destructive`, and `fs.delete` compile to Core rules and enforce on CoreSeamMediation.
            const rulesBeforeS7 = (yield* settingsService.getSettings).permissionToolRules;
            yield* settingsService.updateSettings({
              permissionToolRules: [
                ...rulesBeforeS7,
                {
                  id: "builtin:pull_request",
                  toolId: "pull_request",
                  effectClassPrefix: "git.pr.",
                  effect: "blocked",
                },
                {
                  id: "builtin:git_destructive",
                  toolId: "git_destructive",
                  effectClassPrefix: "git.reset",
                  effect: "ask",
                },
                {
                  id: "builtin:file_write",
                  toolId: "file_write",
                  effectClassPrefix: "fs.write",
                  effect: "blocked",
                },
              ],
            });

            const s7PrExit = yield* Effect.exit(
              mediateServerEffect({
                projectId,
                streamId: String(thread.id),
                operationPrefix: "git-vcs-pr-create",
                effectClass: "git.pr.create",
                exactTarget: "github:TheHalfMoon/Zain#pr",
                inputPayload: "github:TheHalfMoon/Zain#pr",
                scopes: [],
                mapMediationError: (reason) => new Error(reason),
                run: () =>
                  Effect.die("S7 git.pr.create should not execute when pull_request is blocked"),
              }).pipe(
                Effect.provideService(CoreCallerAuthority, {
                  kind: "agent-thread",
                  threadId: String(thread.id),
                  providerInstanceId: String(claudeInstanceId),
                  runtimeMode: "auto",
                  projectId,
                }),
              ),
            );
            expect(Exit.isFailure(s7PrExit)).toBe(true);
            if (Exit.isFailure(s7PrExit)) {
              expect(String(s7PrExit.cause)).toContain("builtin:pull_request:0");
            }

            const s7ResetExit = yield* Effect.exit(
              mediateServerEffect({
                projectId,
                streamId: String(thread.id),
                operationPrefix: "git-vcs-reset",
                effectClass: "git.reset",
                exactTarget: `${workspace}:HEAD~1`,
                inputPayload: `${workspace}:HEAD~1`,
                scopes: [],
                mapMediationError: (reason) => new Error(reason),
                run: () =>
                  Effect.die("S7 git.reset should not execute when git_destructive is Ask"),
              }).pipe(
                Effect.provideService(CoreCallerAuthority, {
                  kind: "agent-thread",
                  threadId: String(thread.id),
                  providerInstanceId: String(claudeInstanceId),
                  runtimeMode: "auto",
                  projectId,
                }),
              ),
            );
            expect(Exit.isFailure(s7ResetExit)).toBe(true);
            if (Exit.isFailure(s7ResetExit)) {
              expect(String(s7ResetExit.cause)).toContain("REQUIRE_APPROVAL");
              expect(String(s7ResetExit.cause)).toContain("builtin:git_destructive:0");
            }

            const s7DeleteExit = yield* Effect.exit(
              mediateServerEffect({
                projectId,
                streamId: String(thread.id),
                operationPrefix: "fs-delete-check",
                effectClass: "fs.delete",
                exactTarget: NodePath.join(workspace, "obsolete.ts"),
                inputPayload: NodePath.join(workspace, "obsolete.ts"),
                scopes: [],
                mapMediationError: (reason) => new Error(reason),
                run: () => Effect.die("fs.delete should not execute when file_write is blocked"),
              }).pipe(
                Effect.provideService(CoreCallerAuthority, {
                  kind: "agent-thread",
                  threadId: String(thread.id),
                  providerInstanceId: String(claudeInstanceId),
                  runtimeMode: "auto",
                  projectId,
                }),
              ),
            );
            expect(Exit.isFailure(s7DeleteExit)).toBe(true);
            if (Exit.isFailure(s7DeleteExit)) {
              expect(String(s7DeleteExit.cause)).toContain("builtin:file_write:2");
            }

            // P1 #2: switching ProjectDefaultsSettings defaultRuntimeMode -> approval-required resets corePermissionMode -> manual.
            yield* settingsService.updateSettings({
              defaultRuntimeMode: "approval-required",
              permissionToolRules: [],
            });
            const clampedSettings = yield* settingsService.getSettings;
            expect(clampedSettings.corePermissionMode).toBe("manual");

            const clampedPolicy = yield* policy.resolve({
              thread,
              modelSelection: thread.modelSelection,
            });
            expect(clampedPolicy.coreRuntimeGrant?.effectiveMode).toBe("manual");
            expect(clampedPolicy.coreRuntimeGrant?.allowBypassPermissions).toBe(false);

            const manualPromptAfterClamp = yield* mediateProviderToolProposal({
              coreBridge,
              projectId,
              provider: "claude",
              sessionOrThreadKey: "sess-c15",
              missionId: String(thread.id),
              operationPrefix: "c15-after-clamp",
              toolUseOrItemId: "tool-bash-after-clamp",
              toolKind: "exec",
              toolName: "Bash",
              targetPaths: [],
              commandText: "npm test",
              rawInput: { command: "npm test" },
              workspaceRoot: workspace,
              platform: hostPlatform,
              permissionMode: resolveCorePermissionModeForRuntimePolicy(clampedPolicy),
              serverSettings: settingsService,
            });
            expect(manualPromptAfterClamp.status).toBe("require_approval");
          }).pipe(Effect.provide(baseLayer));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "C-15 mutation control: CorePolicyCompilerBypassService leaves Core unconfigured so UI rules do not take effect",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-c15-mutant-"));
        try {
          const workspace = NodePath.join(tmpRoot, "workspace");
          NodeFS.mkdirSync(workspace, { recursive: true });
          const projectId = ProjectId.make("project:wave2c1-c15-mutant");

          const mutantLayer = makeWave2C1Layer({
            tmpRoot,
            projectId,
            workspaceRoot: workspace,
            settingsOverrides: {
              corePermissionMode: "skip",
              defaultRuntimeMode: "auto",
              permissionToolRules: [
                {
                  id: "builtin:web_fetch",
                  toolId: "web_fetch",
                  effectClassPrefix: "net.",
                  effect: "blocked",
                },
              ],
            },
          }).pipe(
            Layer.provideMerge(
              Layer.succeed(CorePolicyCompilerBypassService, { skipCorePolicySync: true }),
            ),
          );

          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            const policy = yield* RuntimePolicy.RuntimePolicyV2;
            const settingsService = yield* ServerSettings.ServerSettingsService;
            const now = yield* DateTime.now;
            yield* coreBridge.ensureStartupReady;

            const thread = makeThread(now, projectId, workspace, "auto");
            const resolved = yield* policy.resolve({
              thread,
              modelSelection: thread.modelSelection,
            });
            expect(resolved.coreRuntimeGrant?.effectiveMode).toBe("manual");

            const webFetchUnconfigured = yield* mediateProviderToolProposal({
              coreBridge,
              projectId,
              provider: "claude",
              sessionOrThreadKey: "sess-c15-mutant",
              missionId: String(thread.id),
              operationPrefix: "c15-mutant-webfetch",
              toolUseOrItemId: "tool-webfetch-mutant",
              toolKind: "exec",
              toolName: "WebFetch",
              targetPaths: [],
              rawInput: { url: "https://example.com" },
              workspaceRoot: workspace,
              platform: hostPlatform,
              permissionMode: resolveCorePermissionModeForRuntimePolicy(resolved),
              serverSettings: settingsService,
            });
            expect(webFetchUnconfigured.status).toBe("require_approval");
          }).pipe(Effect.provide(mutantLayer));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "C-23: AcpCorePepLive treeMutations prove ACE replay and COV-08 separates ACE from causal UNKNOWN provenance",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-c23-live-"));
        try {
          const workspace = NodePath.join(tmpRoot, "workspace");
          NodeFS.mkdirSync(workspace, { recursive: true });
          const seedFile = NodePath.join(workspace, "README.md");
          NodeFS.writeFileSync(seedFile, "initial\n", "utf8");
          const targetFile = NodePath.join(workspace, "src/feature.ts");
          const projectId = ProjectId.make("project:wave2c1-c23");

          const baseLayer = makeWave2C1Layer({
            tmpRoot,
            projectId,
            workspaceRoot: workspace,
            settingsOverrides: {
              corePermissionMode: "auto",
              defaultRuntimeMode: "auto",
            },
          });

          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            const pep = yield* AcpCorePepService;
            yield* coreBridge.ensureStartupReady;

            const missionId = "acp-session-c23";
            const baseTree = snapshotToCoreTreeEntries(
              captureWorkspaceFileHashSnapshot(workspace, hostPlatform),
            );

            // Register qualified FS-only ACP context (`declaresNoNetwork: true`) under AcpCorePepLive's `acp:session:<threadId>` key.
            const acpCtx = yield* coreBridge.recordExecutionContext({
              projectId,
              missionId,
              contextId: `acp:session:${missionId}`,
              contextKind: "acp_qualified_fs_only",
              declaresNoNetwork: true,
            });
            expect(acpCtx.context.fs).toBe("COVERED");
            expect(acpCtx.context.net).toBe("COVERED");
            expect(acpCtx.context.proc).toBe("COVERED");

            // Execute mediated ACP write -> emits `treeMutations` + `contextId: "acp:session:<missionId>"`.
            yield* pep.mediateWriteTextFile({
              sessionId: missionId,
              threadId: missionId,
              runtimePolicy: {
                runtimeMode: "auto",
                cwd: workspace,
                coreRuntimeGrant: {
                  mediated: true,
                  grantId: "acp-grant-c23",
                  projectId,
                  effectiveMode: "auto",
                  allowBypassPermissions: false,
                },
              },
              request: {
                sessionId: missionId,
                path: targetFile,
                content: "export const c23 = true;\n",
              },
            });

            const afterWriteTree = snapshotToCoreTreeEntries(
              captureWorkspaceFileHashSnapshot(workspace, hostPlatform),
            );
            const builtMutations = buildWorkspaceTreeMutations({
              workspaceRoot: workspace,
              targetPaths: [targetFile],
            });
            expect(builtMutations).toHaveLength(1);
            expect(builtMutations[0]?.relativePath).toBe("src/feature.ts");

            const verifiedCoverage = yield* coreBridge.evaluateExecutionCoverage({
              projectId,
              missionId,
              baseTree,
              candidateTree: afterWriteTree,
              evaluatorPassed: true,
            });
            expect(verifiedCoverage.aceEquivalent).toBe(true);
            expect(verifiedCoverage.divergentPaths).toEqual([]);
            expect(verifiedCoverage.causalProvenanceVerified).toBe(true);
            expect(verifiedCoverage.completionCeiling).toBe("COMPLETED_TRUSTED");
            expect(verifiedCoverage.r1CompletionClaimActive).toBe(false);

            // Unmediated disk tampering breaks ACE even with evaluatorPassed: true.
            NodeFS.writeFileSync(targetFile, "export const c23 = false; // tampered\n", "utf8");
            const tamperedTree = snapshotToCoreTreeEntries(
              captureWorkspaceFileHashSnapshot(workspace, hostPlatform),
            );
            const tamperedEval = yield* coreBridge.evaluateExecutionCoverage({
              projectId,
              missionId,
              baseTree,
              candidateTree: tamperedTree,
              evaluatorPassed: true,
            });
            expect(tamperedEval.aceEquivalent).toBe(false);
            expect(tamperedEval.divergentPaths).toEqual(["src/feature.ts"]);
            expect(tamperedEval.causalProvenanceVerified).toBe(false);
            expect(tamperedEval.completionCeiling).toBe("COMPLETED_WITH_UNMEDIATED_LIMITATION");

            // Restore authorized content, then attach an opaque `pty` context whose UNKNOWN cannot upgrade.
            NodeFS.writeFileSync(targetFile, "export const c23 = true;\n", "utf8");
            const ptyCtx = yield* coreBridge.recordExecutionContext({
              projectId,
              missionId,
              contextId: "host-pty-c23",
              contextKind: "pty",
              event: "terminal_exec",
            });
            expect(ptyCtx.context.fs).toBe("UNKNOWN");
            expect(ptyCtx.context.net).toBe("UNKNOWN");
            expect(ptyCtx.context.proc).toBe("UNKNOWN");

            const cov08Eval = yield* coreBridge.evaluateExecutionCoverage({
              projectId,
              missionId,
              baseTree,
              candidateTree: afterWriteTree,
              evaluatorPassed: true,
            });
            expect(cov08Eval.aceEquivalent).toBe(true);
            expect(cov08Eval.causalProvenanceVerified).toBe(false);
            expect(cov08Eval.unknownContexts).toContain("host-pty-c23");
            expect(cov08Eval.completionCeiling).toBe("COMPLETED_CONTENT_EQUIVALENT");
            expect(cov08Eval.r1CompletionClaimActive).toBe(false);

            // P1 #4: ACP S2 permission requests and S3 file writes unify missionId/contextId on threadId even when sessionId differs.
            const unifiedThreadId = "thread-acp-unified";
            const nativeAcpSessionId = "native-acp-99";
            const baseTreeBeforeUnified = snapshotToCoreTreeEntries(
              captureWorkspaceFileHashSnapshot(workspace, hostPlatform),
            );
            yield* coreBridge.recordExecutionContext({
              projectId,
              missionId: unifiedThreadId,
              contextId: `acp:session:${unifiedThreadId}`,
              contextKind: "acp_qualified_fs_only",
              declaresNoNetwork: true,
            });

            const unifiedPerm = yield* pep.mediatePermissionRequest!({
              threadId: unifiedThreadId,
              cwd: workspace,
              projectId,
              permissionMode: "auto",
              mediated: true,
              toolKind: "read",
              params: {
                sessionId: nativeAcpSessionId,
                toolCall: {
                  toolCallId: "tc-unified-read",
                  title: "Read README",
                  kind: "read",
                  locations: [{ path: seedFile }],
                },
                options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
              },
            });
            expect(unifiedPerm.allowed).toBe(true);
            if (unifiedPerm.allowed && unifiedPerm.dispatchId !== undefined) {
              yield* pep.reportPermissionOutcome!({
                projectId,
                dispatchId: unifiedPerm.dispatchId,
                ...(unifiedPerm.effectClass === undefined
                  ? {}
                  : { effectClass: unifiedPerm.effectClass }),
                outcome: "APPLIED",
              });
            }

            const unifiedFile = NodePath.join(workspace, "src/unified.ts");
            yield* pep.mediateWriteTextFile({
              sessionId: nativeAcpSessionId,
              threadId: unifiedThreadId,
              runtimePolicy: {
                runtimeMode: "auto",
                cwd: workspace,
                coreRuntimeGrant: {
                  mediated: true,
                  grantId: "acp-grant-unified",
                  projectId,
                  effectiveMode: "auto",
                  allowBypassPermissions: false,
                },
              },
              request: {
                sessionId: nativeAcpSessionId,
                path: unifiedFile,
                content: "export const unified = true;\n",
              },
            });

            const afterUnifiedTree = snapshotToCoreTreeEntries(
              captureWorkspaceFileHashSnapshot(workspace, hostPlatform),
            );
            const unifiedCoverage = yield* coreBridge.evaluateExecutionCoverage({
              projectId,
              missionId: unifiedThreadId,
              baseTree: baseTreeBeforeUnified,
              candidateTree: afterUnifiedTree,
              evaluatorPassed: true,
            });
            expect(unifiedCoverage.aceEquivalent).toBe(true);
            expect(unifiedCoverage.divergentPaths).toEqual([]);
            expect(unifiedCoverage.causalProvenanceVerified).toBe(true);
            expect(unifiedCoverage.unknownContexts).toEqual([]);
            expect(unifiedCoverage.completionCeiling).toBe("COMPLETED_TRUSTED");
            expect(unifiedCoverage.r1CompletionClaimActive).toBe(false);
          }).pipe(Effect.provide(baseLayer));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );
});
