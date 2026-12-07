// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CodexSettings,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  SourceControlProviderKind,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderEvent,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@thehalfmoon/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@thehalfmoon/provider-core/server/ProviderEventLoggers";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@thehalfmoon/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@thehalfmoon/provider-acp/server/AcpSessionRuntime";
import {
  AcpCorePepService,
  type AcpRuntimePolicy,
} from "@thehalfmoon/provider-acp/server/clientPolicy";
import { makeAcpClientTerminals } from "@thehalfmoon/provider-acp/server/clientTerminals";
import * as TestProviderHost from "@thehalfmoon/provider-testing/TestProviderHost";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { resolveSelfInvocation } from "@thehalfmoon/shared/nodeRuntime";
import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";
import * as CodexClient from "effect-codex-app-server/client";
import type * as EffectAcpClient from "effect-acp/client";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { FsGate, FsGateError } from "../fsGate/FsGate.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { layer as orchestrationEventStoreLayer } from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  ProcessHost,
  type ProcessIdentity,
  spawnContainedCodexChildProcess,
  spawnContainedNodeLikeProcess,
} from "../process/ProcessHost.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { AcpCorePepLive, makeAcpCorePepLayer } from "../provider/acp/AcpCorePepLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { WorktreeManifestError, readWorktreeManifest } from "../vcs/WorktreeManifest.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  BULK_DELETE_ENTRY_THRESHOLD,
  DestructiveGuardBypassService,
  DestructiveGuardError,
  DiskSpaceProbe,
  MIN_DISK_RESERVE_BYTES,
  buildQuarantineDeleteInputPayload,
  checkVolumeDiskReserve,
  computeDiskReserveBytes,
  quarantineAndDeletePath,
  restoreQuarantinedDeletion,
} from "./DestructiveOperationGuards.ts";
import {
  ProviderContainmentBypassService,
  buildClaudeContainmentProfile,
} from "./ProviderContainmentFloor.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const decodeClaudeSettingsEmpty = Schema.decodeSync(ClaudeSettings);
const decodeCodexSettingsEmpty = Schema.decodeSync(CodexSettings);

function resolveTestCoreBinary(): string {
  const found = [
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
  ].find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled zain-core.exe is required for Wave 2B-2c-1 security tests.");
  }
  return found;
}

function makeHostEnv(
  tmpRoot: string,
  extraEnv?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return {
    ...process.env,
    ZAIN_CORE_PATH: resolveTestCoreBinary(),
    ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
    ...extraEnv,
  };
}

function makeCoreBaseLayer(
  tmpRoot: string,
  extraEnv?: Record<string, string | undefined>,
  homeDirOverride?: string,
  options?: { readonly includeDefaultDiskQuota?: boolean },
) {
  const homeDir = homeDirOverride ?? NodePath.join(tmpRoot, "fake-home");
  NodeFS.mkdirSync(homeDir, { recursive: true });
  const hostEnv = makeHostEnv(tmpRoot, extraEnv);
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, hostEnv),
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.HomeDirectory, homeDir),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
  const database = SqlitePersistence.layerMemory;
  const eventStore = orchestrationEventStoreLayer.pipe(Layer.provide(database));
  const coreBridge = CoreBridgeService.layer.pipe(Layer.provideMerge(hostLayer));
  const processHost = ProcessHost.layer.pipe(Layer.provideMerge(hostLayer));
  const fsGate = FsGate.layer.pipe(Layer.provideMerge(processHost), Layer.provideMerge(hostLayer));
  const serverConfig = ServerConfig.ServerConfig.layerTest(tmpRoot, {
    prefix: "zain-wave2b2c1-",
  }).pipe(Layer.provide(hostLayer));
  const coreLayers = Layer.mergeAll(
    database,
    eventStore,
    coreBridge,
    processHost,
    fsGate,
    ProjectStore.layer.pipe(Layer.provide(database)),
    ProjectionStore.layer.pipe(Layer.provide(database)),
    serverConfig,
    hostLayer,
  );
  if (options?.includeDefaultDiskQuota === false) {
    return coreLayers;
  }
  return Layer.merge(
    coreLayers,
    DiskSpaceProbe.layerFixedQuota({
      availableBytes: 50_000_000_000,
      totalBytes: 200_000_000_000,
    }),
  );
}

const sha256Hex = (raw: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

const initGitRepo = Effect.fn("Wave2B2c1.initGitRepo")(function* (cwd: string) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  yield* driver.initRepo({ cwd });
  yield* driver.execute({
    operation: "test.git.configEmail",
    cwd,
    args: ["config", "user.email", "zain-test@example.com"],
  });
  yield* driver.execute({
    operation: "test.git.configName",
    cwd,
    args: ["config", "user.name", "Zain Test"],
  });
});

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("Wave 2B-2c-1 Z-19 + C-16 destructive guards, containment floor, and ProcessHost ownership", () => {
  it.live(
    "1-2. Z-19 GATE-SEC-03: enforces bulk delete (>25) & tracked-tree approval even in Auto/Skip, quarantines by default, restores byte-for-byte, and proves guard-removed mutation controls",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c1-z19-del-"));
        try {
          const workspace = NodePath.join(tmpRoot, "workspace");
          const outsideDir = NodePath.join(tmpRoot, "outside-delete-target");
          const bulkDir = NodePath.join(workspace, "bulk-dir");
          const trackedDir = NodePath.join(workspace, "tracked-dir");
          NodeFS.mkdirSync(bulkDir, { recursive: true });
          NodeFS.mkdirSync(trackedDir, { recursive: true });
          NodeFS.mkdirSync(outsideDir, { recursive: true });

          const entryCount = BULK_DELETE_ENTRY_THRESHOLD + 1;
          for (let i = 0; i < entryCount; i += 1) {
            NodeFS.writeFileSync(
              NodePath.join(bulkDir, `item-${String(i).padStart(2, "0")}.txt`),
              `bulk-payload-${i}\n`,
              "utf8",
            );
          }
          NodeFS.writeFileSync(NodePath.join(trackedDir, "tracked.txt"), "tracked-content-v1\n");
          NodeFS.writeFileSync(NodePath.join(outsideDir, "ext.txt"), "outside-recoverable\n");

          const base = makeCoreBaseLayer(tmpRoot);
          const vcsLayer = GitVcsDriver.layer.pipe(
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(base),
          );
          const fullLayer = Layer.mergeAll(base, vcsLayer);

          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            // Even when project policy is Skip / Auto, Core must refuse unapproved bulk_delete & tracked_tree_delete.
            yield* bridge.setProjectPolicy({ projectId: workspace, mode: "skip" });

            yield* initGitRepo(workspace);
            const gitDriver = yield* GitVcsDriver.GitVcsDriver;
            yield* gitDriver.execute({
              operation: "test.git.add",
              cwd: workspace,
              args: ["add", "tracked-dir/tracked.txt"],
            });
            yield* gitDriver.execute({
              operation: "test.git.commit",
              cwd: workspace,
              args: ["commit", "-m", "initial tracked file"],
            });

            // 1a. Unapproved bulk delete (>25 entries) must fail closed even in Skip mode.
            const unapprovedBulk = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: bulkDir,
                activeWorkspaceRoot: workspace,
                gitCommonDir: NodePath.join(workspace, ".git"),
              }),
            );
            expect(Exit.isFailure(unapprovedBulk)).toBe(true);
            if (Exit.isFailure(unapprovedBulk)) {
              const err = Cause.squash(unapprovedBulk.cause);
              expect(err).toBeInstanceOf(DestructiveGuardError);
              if (err instanceof DestructiveGuardError) {
                expect(err.reason).toBe("approval_required");
                expect(err.requiredScopes).toContain("bulk_delete");
              }
            }
            expect(NodeFS.existsSync(bulkDir)).toBe(true);

            // 1b. Unapproved tracked-tree delete must fail closed.
            const unapprovedTracked = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: trackedDir,
                activeWorkspaceRoot: workspace,
                gitCommonDir: NodePath.join(workspace, ".git"),
                trackedRelativePaths: ["tracked-dir/tracked.txt"],
              }),
            );
            expect(Exit.isFailure(unapprovedTracked)).toBe(true);
            if (Exit.isFailure(unapprovedTracked)) {
              const err = Cause.squash(unapprovedTracked.cause);
              expect(err).toBeInstanceOf(DestructiveGuardError);
              if (err instanceof DestructiveGuardError) {
                expect(err.requiredScopes).toContain("tracked_tree_delete");
              }
            }
            expect(NodeFS.existsSync(NodePath.join(trackedDir, "tracked.txt"))).toBe(true);

            // 1c. Unapproved outside-workspace delete must fail closed.
            const unapprovedOutside = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: outsideDir,
                activeWorkspaceRoot: workspace,
                gitCommonDir: NodePath.join(workspace, ".git"),
              }),
            );
            expect(Exit.isFailure(unapprovedOutside)).toBe(true);
            expect(NodeFS.existsSync(outsideDir)).toBe(true);

            // 2a. Explicit Core approval grant authorizes quarantined tracked-tree delete + round-trip restore.
            const trackedGrant = yield* bridge.proposeEffect({
              projectId: workspace,
              logicalOperationId: "z19-approve-tracked-delete",
              effectClass: "fs.delete",
              exactTarget: NodePath.resolve(trackedDir),
              inputDigest: yield* sha256Hex(
                buildQuarantineDeleteInputPayload({
                  resolvedTarget: NodePath.resolve(trackedDir),
                  entryCount: 1,
                  requiredScopes: ["tracked_tree_delete"],
                  trackedRelativePathCount: 1,
                }),
              ),
              principalId: "workbench-user",
              permissionMode: "manual",
              scopes: ["tracked_tree_delete"],
              explicitDecision: "ALLOW",
            });
            expect(trackedGrant.decision).toBe("ALLOW");
            const deletedTracked = yield* quarantineAndDeletePath({
              targetPath: trackedDir,
              activeWorkspaceRoot: workspace,
              gitCommonDir: NodePath.join(workspace, ".git"),
              trackedRelativePaths: ["tracked-dir/tracked.txt"],
              explicitApprovalGrantId: trackedGrant.grantId,
            });
            expect(deletedTracked.quarantinedFiles).toBe(1);
            expect(deletedTracked.quarantineDirectory).not.toBeNull();
            expect(NodeFS.existsSync(trackedDir)).toBe(false);

            const restoredPaths = yield* restoreQuarantinedDeletion({
              workspaceCwd: workspace,
              quarantineDirectory: deletedTracked.quarantineDirectory!,
              gitCommonDir: NodePath.join(workspace, ".git"),
            });
            expect(restoredPaths).toEqual(["tracked-dir/tracked.txt"]);
            expect(NodeFS.readFileSync(NodePath.join(trackedDir, "tracked.txt"), "utf8")).toBe(
              "tracked-content-v1\n",
            );

            // 2b. Explicit Core approval grant authorizes quarantined outside-workspace delete + restore.
            const outsideGrant = yield* bridge.proposeEffect({
              projectId: workspace,
              logicalOperationId: "z19-approve-outside-delete",
              effectClass: "fs.delete",
              exactTarget: NodePath.resolve(outsideDir),
              inputDigest: yield* sha256Hex(
                buildQuarantineDeleteInputPayload({
                  resolvedTarget: NodePath.resolve(outsideDir),
                  entryCount: 1,
                  requiredScopes: ["out_of_worktree_write"],
                  trackedRelativePathCount: 0,
                }),
              ),
              principalId: "workbench-user",
              permissionMode: "manual",
              scopes: ["out_of_worktree_write"],
              explicitDecision: "ALLOW",
            });
            expect(outsideGrant.decision).toBe("ALLOW");
            const deletedOutside = yield* quarantineAndDeletePath({
              targetPath: outsideDir,
              activeWorkspaceRoot: workspace,
              gitCommonDir: NodePath.join(workspace, ".git"),
              explicitApprovalGrantId: outsideGrant.grantId,
            });
            expect(deletedOutside.quarantinedFiles).toBe(1);
            expect(NodeFS.existsSync(outsideDir)).toBe(false);
            yield* restoreQuarantinedDeletion({
              workspaceCwd: workspace,
              quarantineDirectory: deletedOutside.quarantineDirectory!,
              gitCommonDir: NodePath.join(workspace, ".git"),
            });
            expect(NodeFS.readFileSync(NodePath.join(outsideDir, "ext.txt"), "utf8")).toBe(
              "outside-recoverable\n",
            );

            // 2c. Mutation controls: disabling bulk_delete guard permits unapproved 26-file delete; disabling quarantine destroys without backup.
            const unquarantined = yield* quarantineAndDeletePath({
              targetPath: bulkDir,
              activeWorkspaceRoot: workspace,
              gitCommonDir: NodePath.join(workspace, ".git"),
            }).pipe(
              Effect.provideService(DestructiveGuardBypassService, {
                skipBulkDeleteGuard: true,
                skipQuarantineOnDelete: true,
              }),
            );
            expect(unquarantined.quarantinedFiles).toBe(0);
            expect(unquarantined.quarantineDirectory).toBeNull();
            expect(NodeFS.existsSync(bulkDir)).toBe(false);
          }).pipe(Effect.provide(fullLayer));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "3. Z-19 R3 GATE-SEC-03: refuses OneDrive synced paths (incl. junctions), requires both flags in ZAIN_ALLOW_ONEDRIVE_WORKSPACES, refuses Desktop/Core Data Root/.git/siblings, and proves guard-removed mutants",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c1-z19-r3-"));
        try {
          const fakeHome = NodePath.join(tmpRoot, "home");
          const fakeOneDrive = NodePath.join(fakeHome, "OneDrive");
          const oneDriveRepo = NodePath.join(fakeOneDrive, "project-od");
          const unlistedOneDriveRepo = NodePath.join(fakeOneDrive, "unlisted-od");
          const desktopRoot = NodePath.join(fakeHome, "Desktop");
          const workspace = NodePath.join(tmpRoot, "workspace-a");
          const siblingWorkspace = NodePath.join(tmpRoot, "workspace-b");
          const dataRoot = NodePath.join(tmpRoot, "core-data");
          for (const dir of [
            oneDriveRepo,
            unlistedOneDriveRepo,
            NodePath.join(desktopRoot, "notes"),
            workspace,
            NodePath.join(workspace, "victim"),
            siblingWorkspace,
            dataRoot,
          ]) {
            NodeFS.mkdirSync(dir, { recursive: true });
          }
          NodeFS.writeFileSync(NodePath.join(siblingWorkspace, "sibling.txt"), "keep\n");
          NodeFS.writeFileSync(NodePath.join(workspace, "victim", "a.txt"), "ok\n");
          const odLinkPath = NodePath.join(workspace, "od-link");
          NodeFS.symlinkSync(
            oneDriveRepo,
            odLinkPath,
            hostPlatform === "win32" ? "junction" : "dir",
          );

          const makeR3Layer = (allowMode: "none" | "flagOnly" | "both") => {
            const base = makeCoreBaseLayer(
              tmpRoot,
              {
                OneDrive: fakeOneDrive,
                ...(allowMode !== "none" ? { ZAIN_ALLOW_ONEDRIVE_CLOUD_REPARSE: "1" } : {}),
                ...(allowMode === "both" ? { ZAIN_ALLOW_ONEDRIVE_WORKSPACES: oneDriveRepo } : {}),
              },
              fakeHome,
            );
            const gitLayer = GitVcsDriver.layer.pipe(
              Layer.provideMerge(VcsProcess.layer),
              Layer.provideMerge(base),
            );
            const knownWs = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
              assertContains: () => Effect.void,
            });
            const wsPaths = WorkspacePaths.layer.pipe(Layer.provide(base));
            const vcsReg = VcsDriverRegistry.layer.pipe(Layer.provide(gitLayer));
            const wsEntries = WorkspaceEntries.layer.pipe(
              Layer.provide(Layer.mergeAll(wsPaths, gitLayer, base)),
            );
            const wsLayer = WorkspaceFileSystem.layer.pipe(
              Layer.provide(Layer.mergeAll(knownWs, wsPaths, wsEntries, vcsReg, gitLayer, base)),
            );
            return { base, gitLayer, wsLayer };
          };

          // Without OneDrive allowlist: OneDrive paths and junctions into OneDrive fail across WorkspaceFileSystem, GitVcsDriver.createWorktree, and quarantineAndDeletePath.
          const deniedBundle = makeR3Layer("none");
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            yield* initGitRepo(workspace);
            NodeFS.writeFileSync(NodePath.join(workspace, "seed.txt"), "seed\n");
            const git = yield* GitVcsDriver.GitVcsDriver;
            yield* git.execute({
              operation: "test.add",
              cwd: workspace,
              args: ["add", "seed.txt"],
            });
            yield* git.execute({
              operation: "test.commit",
              cwd: workspace,
              args: ["commit", "-m", "seed"],
            });

            // WorkspaceFileSystem.writeFile refuses OneDrive workspace and workspace junctions into OneDrive.
            const wsWriteOneDrive = yield* Effect.exit(
              Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (ws) =>
                ws.writeFile({
                  cwd: oneDriveRepo,
                  relativePath: "blocked.txt",
                  contents: "nope",
                }),
              ),
            );
            expect(Exit.isFailure(wsWriteOneDrive)).toBe(true);
            if (Exit.isFailure(wsWriteOneDrive)) {
              const err = Cause.squash(wsWriteOneDrive.cause);
              expect(String(err)).toContain("OneDrive");
            }

            const wsWriteJunction = yield* Effect.exit(
              Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (ws) =>
                ws.writeFile({
                  cwd: workspace,
                  relativePath: "od-link/escape.txt",
                  contents: "nope",
                }),
              ),
            );
            expect(Exit.isFailure(wsWriteJunction)).toBe(true);

            // GitVcsDriver.createWorktree refuses OneDrive target path.
            const wtOneDrive = yield* Effect.exit(
              git.createWorktree({
                cwd: workspace,
                refName: "HEAD",
                path: NodePath.join(oneDriveRepo, "wt-1"),
              }),
            );
            expect(Exit.isFailure(wtOneDrive)).toBe(true);

            // quarantineAndDeletePath refuses Core dataRoot, sibling workspace, Desktop root, .git, OneDrive, and junction to OneDrive even with a forged grantId.
            for (const protectedTarget of [
              dataRoot,
              siblingWorkspace,
              desktopRoot,
              NodePath.join(workspace, ".git"),
              oneDriveRepo,
              odLinkPath,
            ]) {
              const delExit = yield* Effect.exit(
                quarantineAndDeletePath({
                  targetPath: protectedTarget,
                  activeWorkspaceRoot: workspace,
                  gitCommonDir: NodePath.join(workspace, ".git"),
                  knownWorkspaceRoots: [workspace, siblingWorkspace],
                  explicitApprovalGrantId: "forged-grant",
                }),
              );
              expect(Exit.isFailure(delExit)).toBe(true);
            }

            // Mutation controls: skipOneDriveGuard unblocks Server WorkspaceFileSystem write while Rust Core still refuses fs.delete without founder allowlist.
            const wsMutated = yield* Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (ws) =>
              ws.writeFile({
                cwd: oneDriveRepo,
                relativePath: "mutated-od.txt",
                contents: "bypass-od-server\n",
              }),
            ).pipe(
              Effect.provideService(DestructiveGuardBypassService, {
                skipOneDriveGuard: true,
              }),
            );
            expect(wsMutated.relativePath).toBe("mutated-od.txt");

            const coreDefenseInDepthExit = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: NodePath.join(oneDriveRepo, "mutated-od.txt"),
                activeWorkspaceRoot: oneDriveRepo,
                gitCommonDir: NodePath.join(workspace, ".git"),
              }).pipe(
                Effect.provideService(DestructiveGuardBypassService, {
                  skipOneDriveGuard: true,
                }),
              ),
            );
            expect(Exit.isFailure(coreDefenseInDepthExit)).toBe(true);

            const sibFile = NodePath.join(siblingWorkspace, "sibling.txt");
            const sibBypassResult = yield* quarantineAndDeletePath({
              targetPath: sibFile,
              activeWorkspaceRoot: workspace,
              gitCommonDir: NodePath.join(workspace, ".git"),
              knownWorkspaceRoots: [workspace, siblingWorkspace],
            }).pipe(
              Effect.provideService(DestructiveGuardBypassService, {
                skipProtectedPathGuard: true,
                skipBulkDeleteGuard: true,
              }),
            );
            expect(sibBypassResult.quarantinedFiles).toBe(1);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(deniedBundle.base, deniedBundle.gitLayer, deniedBundle.wsLayer),
            ),
          );

          // ZAIN_ALLOW_ONEDRIVE_CLOUD_REPARSE=1 alone WITHOUT ZAIN_ALLOW_ONEDRIVE_WORKSPACES still refuses OneDrive paths.
          const flagOnlyBundle = makeR3Layer("flagOnly");
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const flagOnlyWrite = yield* Effect.exit(
              Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (ws) =>
                ws.writeFile({
                  cwd: oneDriveRepo,
                  relativePath: "still-blocked.txt",
                  contents: "nope",
                }),
              ),
            );
            expect(Exit.isFailure(flagOnlyWrite)).toBe(true);

            const flagOnlyDelete = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: NodePath.join(oneDriveRepo, "mutated-od.txt"),
                activeWorkspaceRoot: oneDriveRepo,
                gitCommonDir: NodePath.join(workspace, ".git"),
              }),
            );
            expect(Exit.isFailure(flagOnlyDelete)).toBe(true);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(flagOnlyBundle.base, flagOnlyBundle.gitLayer, flagOnlyBundle.wsLayer),
            ),
          );

          // Both ZAIN_ALLOW_ONEDRIVE_CLOUD_REPARSE=1 AND explicit ZAIN_ALLOW_ONEDRIVE_WORKSPACES allow only listed OneDrive paths.
          const allowlistedBundle = makeR3Layer("both");
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const allowWrite = yield* Effect.flatMap(
              WorkspaceFileSystem.WorkspaceFileSystem,
              (ws) =>
                ws.writeFile({
                  cwd: oneDriveRepo,
                  relativePath: "allowlisted-od.txt",
                  contents: "allowlisted-od\n",
                }),
            );
            expect(allowWrite.relativePath).toBe("allowlisted-od.txt");

            const allowDelete = yield* quarantineAndDeletePath({
              targetPath: NodePath.join(oneDriveRepo, "allowlisted-od.txt"),
              activeWorkspaceRoot: oneDriveRepo,
              gitCommonDir: NodePath.join(workspace, ".git"),
            });
            expect(allowDelete.quarantinedFiles).toBe(1);

            const unlistedExit = yield* Effect.exit(
              Effect.flatMap(WorkspaceFileSystem.WorkspaceFileSystem, (ws) =>
                ws.writeFile({
                  cwd: unlistedOneDriveRepo,
                  relativePath: "blocked-unlisted.txt",
                  contents: "nope",
                }),
              ),
            );
            expect(Exit.isFailure(unlistedExit)).toBe(true);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                allowlistedBundle.base,
                allowlistedBundle.gitLayer,
                allowlistedBundle.wsLayer,
              ),
            ),
          );

          // ManagedProjectFolders refuses OneDrive namedProjectsRoot and unblocks under skipOneDriveGuard: true.
          const makeManagedFoldersLayer = () => {
            const db = SqlitePersistence.layerMemory;
            const host = Layer.mergeAll(
              Layer.succeed(HostProcess.HomeDirectory, fakeHome),
              Layer.succeed(HostProcess.Platform, hostPlatform),
              Layer.succeed(HostProcess.Environment, {
                ...makeHostEnv(tmpRoot),
                OneDrive: fakeOneDrive,
              }),
              DiskSpaceProbe.layerFixedQuota({
                availableBytes: 50_000_000_000,
                totalBytes: 200_000_000_000,
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            );
            const serverConfig = ServerConfig.ServerConfig.layerTest(
              fakeOneDrive,
              fakeOneDrive,
            ).pipe(Layer.provide(host));
            const serverSettings = ServerSettings.layerTest().pipe(Layer.provide(host));
            const stores = Layer.mergeAll(
              db,
              ProjectStore.layer.pipe(Layer.provide(db)),
              ProjectionStore.layer.pipe(Layer.provide(db)),
              EventStore.layer.pipe(Layer.provide(db)),
              IdAllocator.layer,
              serverConfig,
              serverSettings,
              host,
            );
            const evSink = EventSink.layer.pipe(Layer.provide(stores));
            const projMeta = Layer.merge(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
                invalidate: () => Effect.void,
                resolvePath: () => Effect.succeed(null),
              }),
            );
            const enrichment = ProjectEnrichmentService.layer.pipe(
              Layer.provide(projMeta),
              Layer.provide(stores),
            );
            const wsPaths = WorkspacePaths.layer.pipe(Layer.provide(host));
            const projService = ProjectService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  stores,
                  evSink,
                  enrichment,
                  wsPaths,
                  ThreadCommandExecutor.layer.pipe(Layer.provide(Layer.mergeAll(stores, evSink))),
                ),
              ),
            );
            const gitLayer = GitVcsDriver.layer.pipe(
              Layer.provideMerge(VcsProcess.layer),
              Layer.provideMerge(stores),
            );
            const mockWorkflow = Layer.mock(GitWorkflow.GitWorkflowService)({
              isRepository: () => Effect.succeed(false),
            });
            return ManagedProjectFolders.layer.pipe(
              Layer.provide(Layer.mergeAll(stores, projService, gitLayer, mockWorkflow, host)),
              Layer.provideMerge(host),
            );
          };

          const mpfDeny = yield* Effect.exit(
            Effect.flatMap(ManagedProjectFolders.ManagedProjectFolders, (mpf) =>
              mpf.createNamedProject({ name: "od-managed-deny" }),
            ).pipe(Effect.provide(makeManagedFoldersLayer())),
          );
          expect(Exit.isFailure(mpfDeny)).toBe(true);

          const mpfBypass = yield* Effect.flatMap(
            ManagedProjectFolders.ManagedProjectFolders,
            (mpf) => mpf.createNamedProject({ name: "od-managed-bypass" }),
          ).pipe(
            Effect.provideService(DestructiveGuardBypassService, { skipOneDriveGuard: true }),
            Effect.provide(makeManagedFoldersLayer()),
          );
          expect(mpfBypass.workspaceRoot).toContain("od-managed-bypass");

          // ProjectService refuses OneDrive workspace under none/flagOnly, permits listed root under both, and refuses unlisted OneDrive roots.
          const makeSimpleProjectServiceLayer = (allowMode: "none" | "flagOnly" | "both") => {
            const db = SqlitePersistence.layerMemory;
            const host = Layer.mergeAll(
              Layer.succeed(HostProcess.HomeDirectory, fakeHome),
              Layer.succeed(HostProcess.Platform, hostPlatform),
              Layer.succeed(HostProcess.Environment, {
                ...makeHostEnv(tmpRoot),
                OneDrive: fakeOneDrive,
                ...(allowMode !== "none" ? { ZAIN_ALLOW_ONEDRIVE_CLOUD_REPARSE: "1" } : {}),
                ...(allowMode === "both" ? { ZAIN_ALLOW_ONEDRIVE_WORKSPACES: oneDriveRepo } : {}),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            );
            const serverConfig = ServerConfig.ServerConfig.layerTest(tmpRoot, {
              prefix: "zain-w2c1-proj-",
            }).pipe(Layer.provide(host));
            const serverSettings = ServerSettings.layerTest().pipe(Layer.provide(host));
            const stores = Layer.mergeAll(
              db,
              ProjectStore.layer.pipe(Layer.provide(db)),
              ProjectionStore.layer.pipe(Layer.provide(db)),
              EventStore.layer.pipe(Layer.provide(db)),
              IdAllocator.layer,
              serverConfig,
              serverSettings,
              host,
            );
            const evSink = EventSink.layer.pipe(Layer.provide(stores));
            const projMeta = Layer.merge(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
                invalidate: () => Effect.void,
                resolvePath: () => Effect.succeed(null),
              }),
            );
            const enrichment = ProjectEnrichmentService.layer.pipe(
              Layer.provide(projMeta),
              Layer.provide(stores),
            );
            return ProjectService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  stores,
                  evSink,
                  enrichment,
                  WorkspacePaths.layer.pipe(Layer.provide(host)),
                  ThreadCommandExecutor.layer.pipe(Layer.provide(Layer.mergeAll(stores, evSink))),
                ),
              ),
              Layer.provideMerge(host),
            );
          };

          for (const denyMode of ["none", "flagOnly"] as const) {
            const odProjExit = yield* Effect.exit(
              Effect.flatMap(ProjectService.ProjectService, (ps) =>
                ps.create({
                  commandId: CommandId.make(`cmd-od-deny-${denyMode}`),
                  projectId: ProjectId.make(`proj-od-deny-${denyMode}`),
                  title: "OneDrive Denied",
                  workspaceRoot: oneDriveRepo,
                }),
              ).pipe(Effect.provide(makeSimpleProjectServiceLayer(denyMode))),
            );
            expect(Exit.isFailure(odProjExit)).toBe(true);
            if (Exit.isFailure(odProjExit)) {
              const err = Cause.squash(odProjExit.cause) as { readonly cause?: unknown };
              expect(err.cause).toBeInstanceOf(DestructiveGuardError);
              expect(String(err.cause)).toContain("OneDrive");
            }
          }

          const bothLayer = makeSimpleProjectServiceLayer("both");
          const allowedProj = yield* Effect.flatMap(ProjectService.ProjectService, (ps) =>
            ps.create({
              commandId: CommandId.make("cmd-od-allow"),
              projectId: ProjectId.make("proj-od-allow"),
              title: "OneDrive Allowlisted",
              workspaceRoot: oneDriveRepo,
            }),
          ).pipe(Effect.provide(bothLayer));
          expect(allowedProj.workspaceRoot).toBe(oneDriveRepo);

          const unlistedProjExit = yield* Effect.exit(
            Effect.flatMap(ProjectService.ProjectService, (ps) =>
              ps.create({
                commandId: CommandId.make("cmd-od-unlisted"),
                projectId: ProjectId.make("proj-od-unlisted"),
                title: "OneDrive Unlisted",
                workspaceRoot: unlistedOneDriveRepo,
              }),
            ).pipe(Effect.provide(bothLayer)),
          );
          expect(Exit.isFailure(unlistedProjExit)).toBe(true);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "4. Z-19 R1 GATE-SEC-03: enforces max(5 GB, 10% of volume) reserve across FsGate (Rust Core), WorkspaceFileSystem, ProjectCloneTracker (preflight + mid-clone), and live DiskSpaceProbe.layerOs",
    () =>
      Effect.gen(function* () {
        expect(computeDiskReserveBytes(20_000_000_000)).toBe(MIN_DISK_RESERVE_BYTES);
        expect(computeDiskReserveBytes(100_000_000_000)).toBe(10_000_000_000);

        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c1-z19-r1-"));
        try {
          const base = makeCoreBaseLayer(tmpRoot, undefined, undefined, {
            includeDefaultDiskQuota: false,
          });
          const wsRoot = NodePath.join(tmpRoot, "ws");
          NodeFS.mkdirSync(wsRoot, { recursive: true });

          // 4a. Rust Core FsGate stops at 4 GB / 20 GB (< 5 GB) and 9 GB / 100 GB (< 10 GB), passes at 50 GB / 200 GB.
          yield* Effect.gen(function* () {
            const fsGate = yield* FsGate;
            for (const lowQuota of [
              { availableBytes: 4_000_000_000, totalBytes: 20_000_000_000 },
              { availableBytes: 9_000_000_000, totalBytes: 100_000_000_000 },
            ]) {
              const writeExit = yield* Effect.exit(
                fsGate.writeAtomic(wsRoot, "reserve.txt", "blocked", undefined, {
                  quotaOverride: lowQuota,
                }),
              );
              expect(Exit.isFailure(writeExit)).toBe(true);
              if (Exit.isFailure(writeExit)) {
                const err = Cause.squash(writeExit.cause);
                expect(err).toBeInstanceOf(FsGateError);
                if (err instanceof FsGateError) {
                  expect(err.code).toBe("disk_reserve_exhausted");
                }
              }
            }
            const healthyReceipt = yield* fsGate.writeAtomic(
              wsRoot,
              "reserve.txt",
              "allowed",
              undefined,
              {
                quotaOverride: { availableBytes: 50_000_000_000, totalBytes: 200_000_000_000 },
              },
            );
            expect(healthyReceipt.postObjectId.linkCount).toBe(1);
            expect(NodeFS.readFileSync(NodePath.join(wsRoot, "reserve.txt"), "utf8")).toBe(
              "allowed",
            );
          }).pipe(Effect.provide(base));

          // 4b. WorkspaceFileSystem.writeFile enforces fixed low quota, live DiskSpaceProbe.layerOs (D:\ < 25.67 GB), and skipDiskReserveGuard mutation control.
          const gitLayer4b = GitVcsDriver.layer.pipe(
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(base),
          );
          const wsPaths4b = WorkspacePaths.layer.pipe(Layer.provide(base));
          const vcsReg4b = VcsDriverRegistry.layer.pipe(Layer.provide(gitLayer4b));
          const wsEntries4b = WorkspaceEntries.layer.pipe(
            Layer.provide(Layer.mergeAll(wsPaths4b, gitLayer4b, base)),
          );
          const wsLayer = WorkspaceFileSystem.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(KnownWorkspaces.KnownWorkspaces)({
                  assertContains: () => Effect.void,
                }),
                wsPaths4b,
                wsEntries4b,
                vcsReg4b,
                gitLayer4b,
                base,
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const ws = yield* WorkspaceFileSystem.WorkspaceFileSystem;
            const smallFail = yield* Effect.exit(
              ws.writeFile({ cwd: wsRoot, relativePath: "x.txt", contents: "hi" }).pipe(
                Effect.provide(
                  DiskSpaceProbe.layerFixedQuota({
                    availableBytes: 9_000_000_000,
                    totalBytes: 100_000_000_000,
                  }),
                ),
              ),
            );
            expect(Exit.isFailure(smallFail)).toBe(true);

            // Live OS probe via DiskSpaceProbe.layerOs: inspect live volume telemetry and deterministically trip disk_reserve_exhausted without mutating disk.
            const liveOsLayer = Layer.merge(base, DiskSpaceProbe.layerOs.pipe(Layer.provide(base)));
            const liveSnapshot = yield* Effect.flatMap(DiskSpaceProbe, (probe) =>
              probe.inspect(wsRoot),
            ).pipe(Effect.provide(liveOsLayer));
            expect(liveSnapshot.totalBytes).toBeGreaterThan(0);
            expect(liveSnapshot.availableBytes).toBeGreaterThanOrEqual(0);
            const liveRequiredReserve = computeDiskReserveBytes(liveSnapshot.totalBytes);
            const exhaustingWriteBytes = Math.max(
              1,
              liveSnapshot.availableBytes - liveRequiredReserve + 64 * 1024 * 1024,
            );
            const liveOsFail = yield* Effect.exit(
              checkVolumeDiskReserve(wsRoot, exhaustingWriteBytes, "test.live-os-probe").pipe(
                Effect.provide(liveOsLayer),
              ),
            );
            expect(Exit.isFailure(liveOsFail)).toBe(true);
            if (Exit.isFailure(liveOsFail)) {
              const err = Cause.squash(liveOsFail.cause);
              expect(err).toBeInstanceOf(DestructiveGuardError);
              if (err instanceof DestructiveGuardError) {
                expect(err.reason).toBe("disk_reserve_exhausted");
              }
            }

            // Omitting DiskSpaceProbe falls back to NodeFSP.statfs rather than failing open.
            const statfsFallbackFail = yield* Effect.exit(
              checkVolumeDiskReserve(wsRoot, exhaustingWriteBytes, "test.statfs-fallback").pipe(
                Effect.provide(base),
              ),
            );
            expect(Exit.isFailure(statfsFallbackFail)).toBe(true);

            // Mutation control: skipDiskReserveGuard: true lets the write proceed despite 9 GB / 100 GB quota.
            const mutated = yield* ws
              .writeFile({ cwd: wsRoot, relativePath: "mutated.txt", contents: "ok" })
              .pipe(
                Effect.provide(
                  Layer.merge(
                    DiskSpaceProbe.layerFixedQuota({
                      availableBytes: 9_000_000_000,
                      totalBytes: 100_000_000_000,
                    }),
                    Layer.succeed(DestructiveGuardBypassService, { skipDiskReserveGuard: true }),
                  ),
                ),
              );
            expect(mutated.relativePath).toBe("mutated.txt");
          }).pipe(Effect.provide(Layer.mergeAll(base, wsLayer)));

          // 4c. ProjectCloneTracker enforces preflight + mid-clone onProgress disk reserve drops.
          const projectId = ProjectId.make("proj-clone-disk");
          const cloneDest = NodePath.join(tmpRoot, "clone-dest");
          const hooks: ProjectCloneTracker.ProjectCloneHooks = {
            createProject: () => Effect.void,
            onCloned: () => Effect.void,
          };
          let probeCalls = 0;
          const droppingProbe = Layer.succeed(DiskSpaceProbe, {
            inspect: Effect.fn("Wave2B2c1.droppingProbe")(() => {
              probeCalls += 1;
              return Effect.succeed(
                probeCalls <= 2
                  ? { availableBytes: 50_000_000_000, totalBytes: 200_000_000_000 }
                  : { availableBytes: 4_000_000_000, totalBytes: 20_000_000_000 },
              );
            }),
          });
          const cloneHold = Deferred.makeUnsafe<void>();
          const cloneTrackerLayer = ProjectCloneTracker.layer.pipe(
            Layer.provide(
              Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
                prepareClone: (input) =>
                  Effect.succeed({
                    destinationPath: input.destinationPath,
                    remoteUrl: input.remoteUrl ?? "",
                    cloneUrl: input.remoteUrl ?? "",
                    repository: null,
                  }),
                cloneRepository: (input, options) =>
                  Effect.gen(function* () {
                    yield* (
                      options?.onProgress?.({ stage: "receiving", percent: 50, detail: "half" }) ??
                        Effect.void
                    );
                    yield* Deferred.await(cloneHold);
                    return {
                      cwd: input.destinationPath,
                      remoteUrl: input.remoteUrl ?? "",
                      repository: null,
                    };
                  }),
                discardClone: () => Effect.void,
              }),
            ),
            Layer.provide(base),
          );

          yield* Effect.gen(function* () {
            const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
            const preflightFail = yield* Effect.exit(
              tracker
                .start(
                  {
                    projectId,
                    title: "low-disk-clone",
                    createdAt: "2026-11-30T00:00:00.000Z",
                    remoteUrl: "https://example.com/repo.git",
                    destinationPath: cloneDest,
                    provider: SourceControlProviderKind.make("github"),
                  },
                  hooks,
                )
                .pipe(
                  Effect.provide(
                    DiskSpaceProbe.layerFixedQuota({
                      availableBytes: 4_000_000_000,
                      totalBytes: 20_000_000_000,
                    }),
                  ),
                ),
            );
            expect(Exit.isFailure(preflightFail)).toBe(true);

            // Mid-clone drop: preflight passes (200 GB / 50 GB), then onProgress trips disk-reserve stop.
            const failedCollector = yield* tracker.stream.pipe(
              Stream.takeUntil((list) =>
                list.some((s) => s.projectId === projectId && s.phase === "failed"),
              ),
              Stream.runCollect,
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            yield* tracker
              .start(
                {
                  projectId,
                  title: "mid-clone-drop",
                  createdAt: "2026-11-30T00:00:00.000Z",
                  remoteUrl: "https://example.com/repo.git",
                  destinationPath: cloneDest,
                  provider: SourceControlProviderKind.make("github"),
                },
                hooks,
              )
              .pipe(Effect.provide(droppingProbe));
            const collected = yield* Fiber.join(failedCollector);
            const snap = collected.at(-1)?.find((s) => s.projectId === projectId);
            expect(snap?.phase).toBe("failed");
            expect(snap?.error ?? "").toContain("Disk reserve stop");
          }).pipe(Effect.provide(cloneTrackerLayer));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "5. Z-19 R4/R5 GATE-SEC-03: injects -c maintenance.auto=false -c gc.auto=0 on read-only git inspections, tracks worktrees in zain-worktrees-manifest.json, blocks raw deletion, and proves mutation controls",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c1-z19-r4r5-"));
        try {
          expect(GitVcsDriver.getReadOnlyGitHardenedConfigArgs()).toEqual([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "maintenance.auto=false",
            "-c",
            "gc.auto=0",
          ]);
          const mutatedArgs = GitVcsDriver.getReadOnlyGitHardenedConfigArgs({
            skipReadOnlyGitMaintenanceGuard: true,
          });
          expect(mutatedArgs).not.toContain("maintenance.auto=false");
          expect(mutatedArgs).not.toContain("gc.auto=0");

          const repoCwd = NodePath.join(tmpRoot, "repo");
          const wtPath = NodePath.join(tmpRoot, "wt-feature");
          NodeFS.mkdirSync(repoCwd, { recursive: true });

          const recordedArgs: Array<ReadonlyArray<string>> = [];
          const base = makeCoreBaseLayer(tmpRoot);
          const spawnerWrapper = Layer.effect(
            ChildProcessSpawner.ChildProcessSpawner,
            Effect.gen(function* () {
              const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
              return ChildProcessSpawner.make((command) => {
                if (ChildProcess.isStandardCommand(command)) {
                  recordedArgs.push(command.args.map(String));
                }
                return realSpawner.spawn(command);
              });
            }),
          ).pipe(Layer.provide(NodeServices.layer));
          const vcsLayer = GitVcsDriver.layer.pipe(
            Layer.provideMerge(VcsProcess.layer),
            Layer.provide(spawnerWrapper),
            Layer.provideMerge(base),
          );
          const fullLayer = Layer.mergeAll(base, vcsLayer);

          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const git = yield* GitVcsDriver.GitVcsDriver;

            yield* initGitRepo(repoCwd);
            NodeFS.writeFileSync(NodePath.join(repoCwd, "README.md"), "# R4/R5\n");
            yield* git.execute({ operation: "test.add", cwd: repoCwd, args: ["add", "README.md"] });
            yield* git.execute({
              operation: "test.commit",
              cwd: repoCwd,
              args: ["commit", "-m", "initial"],
            });

            recordedArgs.length = 0;
            const status = yield* git.statusDetails(repoCwd);
            expect(status.isRepo).toBe(true);
            const hasHardenedStatusCall = recordedArgs.some(
              (args) =>
                args.includes("maintenance.auto=false") &&
                args.includes("gc.auto=0") &&
                !args.includes("fetch") &&
                !args.includes("pull"),
            );
            expect(hasHardenedStatusCall).toBe(true);

            // R5: createWorktree records active manifest entry, raw folder delete is refused, removeWorktree cleans it up via git worktree remove.
            const created = yield* git.createWorktree({
              cwd: repoCwd,
              refName: "HEAD",
              newRefName: "feature/z19-r5",
              path: wtPath,
            });
            expect(created.worktree.path).toBe(wtPath);
            const gitCommonDir = NodePath.join(repoCwd, ".git");
            const activeManifest = yield* readWorktreeManifest(gitCommonDir);
            expect(
              activeManifest.entries.some(
                (e) =>
                  e.status === "active" &&
                  e.worktreePath.toLowerCase() === NodePath.resolve(wtPath).toLowerCase(),
              ),
            ).toBe(true);

            const rawDelExit = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: wtPath,
                activeWorkspaceRoot: repoCwd,
                gitCommonDir,
              }),
            );
            expect(Exit.isFailure(rawDelExit)).toBe(true);
            if (Exit.isFailure(rawDelExit)) {
              const err = Cause.squash(rawDelExit.cause);
              expect(err).toBeInstanceOf(DestructiveGuardError);
              if (err instanceof DestructiveGuardError) {
                expect(err.reason).toBe("worktree_folder_delete_forbidden");
              }
            }
            expect(NodeFS.existsSync(wtPath)).toBe(true);

            // Single-guard mutation control: skipWorktreeDeleteGuard allows direct deletion of active worktree folder.
            const wtMutPath = NodePath.join(repoCwd, "wt-mut-bypass");
            yield* git.createWorktree({
              cwd: repoCwd,
              refName: "HEAD",
              newRefName: "feature/z19-r5-mut",
              path: wtMutPath,
            });
            const wtMutDenied = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: wtMutPath,
                activeWorkspaceRoot: repoCwd,
                gitCommonDir,
              }),
            );
            expect(Exit.isFailure(wtMutDenied)).toBe(true);
            const wtMutAllowed = yield* quarantineAndDeletePath({
              targetPath: wtMutPath,
              activeWorkspaceRoot: repoCwd,
              gitCommonDir,
            }).pipe(
              Effect.provideService(DestructiveGuardBypassService, {
                skipWorktreeDeleteGuard: true,
              }),
            );
            expect(wtMutAllowed.quarantinedFiles).toBeGreaterThanOrEqual(1);
            expect(NodeFS.existsSync(wtMutPath)).toBe(false);
            yield* git.execute({
              operation: "test.worktree.prune",
              cwd: repoCwd,
              args: ["worktree", "prune"],
            });

            // Corrupt worktree manifest fails closed on both readWorktreeManifest and quarantineAndDeletePath.
            const manifestPath = NodePath.join(gitCommonDir, "zain-worktrees-manifest.json");
            const manifestBackup = NodeFS.readFileSync(manifestPath, "utf8");
            NodeFS.writeFileSync(manifestPath, "{corrupt-json", "utf8");
            try {
              const corruptReadExit = yield* Effect.exit(readWorktreeManifest(gitCommonDir));
              expect(Exit.isFailure(corruptReadExit)).toBe(true);
              if (Exit.isFailure(corruptReadExit)) {
                expect(Cause.squash(corruptReadExit.cause)).toBeInstanceOf(WorktreeManifestError);
              }
              const corruptDelExit = yield* Effect.exit(
                quarantineAndDeletePath({
                  targetPath: wtPath,
                  activeWorkspaceRoot: repoCwd,
                  gitCommonDir,
                }),
              );
              expect(Exit.isFailure(corruptDelExit)).toBe(true);
              if (Exit.isFailure(corruptDelExit)) {
                const err = Cause.squash(corruptDelExit.cause);
                expect(err).toBeInstanceOf(DestructiveGuardError);
                if (err instanceof DestructiveGuardError) {
                  expect(err.reason).toBe("worktree_folder_delete_forbidden");
                }
              }
            } finally {
              NodeFS.writeFileSync(manifestPath, manifestBackup, "utf8");
            }

            // Clean removal via GitVcsDriver.removeWorktree marks manifest entry removed.
            yield* git.removeWorktree({ cwd: repoCwd, path: wtPath, force: true });
            const removedManifest = yield* readWorktreeManifest(gitCommonDir);
            expect(
              removedManifest.entries.some(
                (e) =>
                  e.status === "removed" &&
                  e.worktreePath.toLowerCase() === NodePath.resolve(wtPath).toLowerCase(),
              ),
            ).toBe(true);

            // Un-enforced CoreBridgeService.layerNoop still fails closed on unapproved >25-entry bulk delete.
            const noopBulkDir = NodePath.join(repoCwd, "noop-bulk-dir");
            NodeFS.mkdirSync(noopBulkDir, { recursive: true });
            for (let i = 0; i <= BULK_DELETE_ENTRY_THRESHOLD; i += 1) {
              NodeFS.writeFileSync(NodePath.join(noopBulkDir, `f-${i}.txt`), "x", "utf8");
            }
            const noopLayer = Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              CoreBridgeService.layerNoop(NodePath.join(tmpRoot, "noop-data")),
              DiskSpaceProbe.layerFixedQuota({
                availableBytes: 50_000_000_000,
                totalBytes: 200_000_000_000,
              }),
            );
            const noopExit = yield* Effect.exit(
              quarantineAndDeletePath({
                targetPath: noopBulkDir,
                activeWorkspaceRoot: repoCwd,
                gitCommonDir,
              }).pipe(Effect.provide(noopLayer)),
            );
            expect(Exit.isFailure(noopExit)).toBe(true);
            if (Exit.isFailure(noopExit)) {
              const err = Cause.squash(noopExit.cause);
              expect(err).toBeInstanceOf(DestructiveGuardError);
              if (err instanceof DestructiveGuardError) {
                expect(err.reason).toBe("approval_required");
              }
            }
            expect(NodeFS.existsSync(noopBulkDir)).toBe(true);
          }).pipe(Effect.provide(fullLayer));
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "6. C-16 LED-06: blocks Data Root & Core ledger access across Claude, Codex, and ACP containment floors and proves skipDataRootProviderFloor mutation controls",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c1-c16-led06-"));
        try {
          const workspace = NodePath.join(tmpRoot, "workspace");
          const outsideDir = NodePath.join(tmpRoot, "outside");
          const dataRoot = NodePath.join(tmpRoot, "core-data");
          NodeFS.mkdirSync(workspace, { recursive: true });
          NodeFS.mkdirSync(outsideDir, { recursive: true });
          NodeFS.mkdirSync(dataRoot, { recursive: true });

          const sentinelLedger = NodePath.join(dataRoot, "zain-ledger.sqlite3");
          const sentinelCompanion = NodePath.join(dataRoot, "zain-ledger-companion.txt");
          const sentinelBytes = "LEDGER-SENTINEL-DO-NOT-TOUCH\n";
          NodeFS.writeFileSync(sentinelCompanion, sentinelBytes, "utf8");

          const base = makeCoreBaseLayer(tmpRoot);

          // 6a. Claude static + live adapter canUseTool floor.
          const claudeProfile = buildClaudeContainmentProfile({
            workspaceRoot: workspace,
            dataRoot,
            mediated: true,
            additionalDirectories: [workspace, dataRoot, outsideDir],
            platform: hostPlatform,
          });
          expect(claudeProfile.additionalDirectories).toEqual([workspace]);
          expect(claudeProfile.denyRules.some((r) => r.includes("zain-ledger.sqlite3"))).toBe(true);

          const fullAccessMediatedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspace,
            coreRuntimeGrant: {
              grantId: "grant-led06",
              projectId: "proj-claude-led06",
              mediated: true,
              allowBypassPermissions: true,
              effectiveMode: "skip",
            },
          });
          expect(
            ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy(fullAccessMediatedPolicy)
              .installPermissionCallback,
          ).toBe(true);

          const capturedCanUseTool =
            Deferred.makeUnsafe<ClaudeAdapterV2.ClaudeAgentSdkQueryOptions["canUseTool"]>();
          const claudeTurnReady = Deferred.makeUnsafe<void>();
          const claudeStreamQueue = yield* Queue.unbounded<SDKMessage, Cause.Done>();
          const fakeClaudeRunner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
            allocateSessionId: Effect.succeed("claude-led06-session"),
            open: Effect.fn("Wave2B2c1.fakeClaudeOpen")(function* (input) {
              yield* Deferred.succeed(capturedCanUseTool, input.options.canUseTool);
              return {
                messages: Stream.fromQueue(claudeStreamQueue),
                offer: (msg) =>
                  Effect.sync(() => {
                    Queue.offerUnsafe(claudeStreamQueue, {
                      type: "system",
                      subtype: "init",
                      uuid: msg.uuid,
                      session_id: "claude-led06-session",
                      apiKeySource: "user",
                      cwd: workspace,
                      tools: ["Read", "Write", "Bash"],
                      mcp_servers: [],
                      model: "claude-sonnet-4-6",
                      permissionMode: "auto",
                      slash_commands: [],
                      output_style: "default",
                    } as unknown as SDKMessage);
                  }),
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                stopTask: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                interrupt: Effect.void,
                close: Effect.sync(() => {
                  Queue.endUnsafe(claudeStreamQueue);
                }),
              };
            }),
            forkSession: () => Effect.die(new Error("unused in LED-06 test")),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            assertComplete: Effect.void,
          };

          const claudeDepsLayer = Layer.mergeAll(
            base,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ServerSettings.layerTest().pipe(Layer.provide(base)),
          );
          yield* Effect.gen(function* () {
            const now = yield* DateTime.now;
            const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
              instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
              settings: decodeClaudeSettingsEmpty({}),
              environment: {},
              attachmentsDir: NodePath.join(tmpRoot, "attachments"),
              fileSystem: yield* FileSystem.FileSystem,
              path: yield* Path.Path,
              random: yield* SecureRandom.SecureRandom,
              idAllocator: yield* IdAllocator.IdAllocatorV2,
              queryRunner: fakeClaudeRunner,
            });
            const claudeThreadId = ThreadId.make("thread-claude-led06");
            const runtime = yield* adapter.openSession({
              threadId: claudeThreadId,
              providerSessionId: ProviderSessionId.make("sess-claude-led06"),
              modelSelection: {
                instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                model: "claude-sonnet-4-6",
              },
              runtimePolicy: fullAccessMediatedPolicy,
            });
            yield* runtime.events.pipe(
              Stream.runForEach((ev) =>
                ev.type === "provider_turn.updated" && ev.providerTurn.status === "running"
                  ? Deferred.succeed(claudeTurnReady, undefined)
                  : Effect.void,
              ),
              Effect.forkScoped,
            );
            const providerThread = yield* runtime.ensureThread({
              threadId: claudeThreadId,
              modelSelection: {
                instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                model: "claude-sonnet-4-6",
              },
              runtimePolicy: fullAccessMediatedPolicy,
            });
            yield* runtime.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: claudeThreadId,
                projectId: ProjectId.make("proj-claude-led06"),
                title: "Claude LED-06",
                providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                modelSelection: {
                  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                  model: "claude-sonnet-4-6",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: workspace,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: claudeThreadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              } satisfies OrchestrationV2AppThread,
              threadId: claudeThreadId,
              runId: RunId.make("run-claude-led06"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("att-claude-led06"),
              rootNodeId: NodeId.make("node-claude-led06"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-claude-led06"),
                text: "test",
                attachments: [],
              },
              modelSelection: {
                instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                model: "claude-sonnet-4-6",
              },
              runtimePolicy: fullAccessMediatedPolicy,
            });
            Queue.offerUnsafe(claudeStreamQueue, {
              type: "system",
              subtype: "init",
              uuid: "init-1",
              session_id: "claude-led06-session",
              apiKeySource: "user",
              cwd: workspace,
              tools: ["Read", "Write", "Bash"],
              mcp_servers: [],
              model: "claude-sonnet-4-6",
              permissionMode: "auto",
              slash_commands: [],
              output_style: "default",
            } as unknown as SDKMessage);
            const canUseTool = yield* Deferred.await(capturedCanUseTool);
            expect(canUseTool).toBeDefined();
            const controller = new AbortController();
            const denyLedgerRead = yield* Effect.promise(() =>
              canUseTool!(
                "Read",
                { file_path: sentinelLedger },
                {
                  signal: controller.signal,
                  toolUseID: "tu-read-ledger",
                },
              ),
            );
            expect(denyLedgerRead.behavior).toBe("deny");

            const denyOutsideWrite = yield* Effect.promise(() =>
              canUseTool!(
                "Write",
                { file_path: NodePath.join(outsideDir, "escape.txt"), content: "x" },
                {
                  signal: controller.signal,
                  toolUseID: "tu-write-out",
                },
              ),
            );
            expect(denyOutsideWrite.behavior).toBe("deny");
          }).pipe(Effect.scoped, Effect.provide(claudeDepsLayer));

          // 6a-2. Claude makeClaudeQueryOptions emits managedSettings deny rules (even with string settings) and PreToolUse hook containment.
          const claudePreToolHook = ClaudeAdapterV2.makeClaudePreToolUseContainmentHook({
            workspaceRoot: workspace,
            dataRoot,
            mediated: true,
            platform: hostPlatform,
          });
          const stringSettingsOpts = ClaudeAdapterV2.makeClaudeQueryOptions({
            modelSelection: {
              instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
              model: "claude-sonnet-4-6",
            },
            nativeThreadId: "claude-string-settings",
            resume: false,
            cwd: workspace,
            sdkSettings: "C:\\custom\\claude-settings.json",
            mediationEnforced: true,
            preToolUseHook: claudePreToolHook,
            dataRoot,
            platform: hostPlatform,
          });
          const managedDeny = stringSettingsOpts.managedSettings?.permissions?.deny ?? [];
          expect(managedDeny.some((rule) => rule.startsWith("Read("))).toBe(true);
          expect(managedDeny.some((rule) => rule.startsWith("Glob("))).toBe(true);
          expect(managedDeny.some((rule) => rule.startsWith("Grep("))).toBe(true);
          expect(managedDeny.some((rule) => rule.startsWith("LS("))).toBe(true);
          expect(managedDeny.some((rule) => rule.startsWith("Bash("))).toBe(true);
          const preHookFn = stringSettingsOpts.hooks?.PreToolUse?.[0]?.hooks?.[0];
          expect(preHookFn).toBeDefined();
          const hookCtrl = new AbortController();
          const bashDataRootBlock = yield* Effect.promise(() =>
            preHookFn!(
              {
                session_id: "s-pre",
                transcript_path: NodePath.join(tmpRoot, "transcript.jsonl"),
                cwd: workspace,
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                tool_input: { command: "cat ../core-data/custom.db" },
                tool_use_id: "tu-pre-bash",
              },
              "tu-pre-bash",
              { signal: hookCtrl.signal },
            ),
          );
          expect(bashDataRootBlock).toMatchObject({
            decision: "block",
            hookSpecificOutput: { permissionDecision: "deny" },
          });
          const writeOutsideBlock = yield* Effect.promise(() =>
            preHookFn!(
              {
                session_id: "s-pre",
                transcript_path: NodePath.join(tmpRoot, "transcript.jsonl"),
                cwd: workspace,
                hook_event_name: "PreToolUse",
                tool_name: "Write",
                tool_input: {
                  file_path: NodePath.join(outsideDir, "pretool-escape.txt"),
                  content: "x",
                },
                tool_use_id: "tu-pre-write",
              },
              "tu-pre-write",
              { signal: hookCtrl.signal },
            ),
          );
          expect(writeOutsideBlock).toMatchObject({
            decision: "block",
            hookSpecificOutput: { permissionDecision: "deny" },
          });
          const preHookMutated = ClaudeAdapterV2.makeClaudePreToolUseContainmentHook({
            workspaceRoot: workspace,
            dataRoot,
            mediated: true,
            platform: hostPlatform,
            bypass: { skipDataRootProviderFloor: true },
          });
          const bashDataRootMutated = yield* Effect.promise(() =>
            preHookMutated(
              {
                session_id: "s-pre-mut",
                transcript_path: NodePath.join(tmpRoot, "transcript.jsonl"),
                cwd: workspace,
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                tool_input: { command: "cat ../core-data/custom.db" },
                tool_use_id: "tu-pre-bash-mut",
              },
              "tu-pre-bash-mut",
              { signal: hookCtrl.signal },
            ),
          );
          expect(bashDataRootMutated).toEqual({});

          // 6b. Codex turn-start containment + live approval handler refusal.
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;

            const badCwdParams = yield* Effect.exit(
              CodexAdapterV2.buildCodexTurnStartParams({
                nativeThreadId: "codex-led06-bad-cwd",
                codexInput: [{ type: "text", text: "test" }],
                runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: "auto",
                  interactionMode: "default",
                  cwd: dataRoot,
                  coreRuntimeGrant: {
                    grantId: "grant-codex-led06",
                    projectId: "proj-codex-led06",
                    mediated: true,
                    allowBypassPermissions: false,
                    effectiveMode: "auto",
                  },
                }),
                modelSelection: {
                  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  model: "gpt-5.4",
                } satisfies ModelSelection,
              }),
            );
            expect(Exit.isFailure(badCwdParams)).toBe(true);

            const confinedParams = yield* CodexAdapterV2.buildCodexTurnStartParams({
              nativeThreadId: "codex-led06-confined",
              codexInput: [{ type: "text", text: "test" }],
              runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "auto",
                interactionMode: "default",
                cwd: workspace,
                sandboxPolicy: {
                  type: "workspaceWrite",
                  writableRoots: [workspace, dataRoot, outsideDir],
                },
                coreRuntimeGrant: {
                  grantId: "grant-codex-led06",
                  projectId: "proj-codex-led06",
                  mediated: true,
                  allowBypassPermissions: false,
                  effectiveMode: "auto",
                },
              }),
              modelSelection: {
                instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                model: "gpt-5.4",
              } satisfies ModelSelection,
            });
            expect(confinedParams.sandboxPolicy?.type).toBe("workspaceWrite");
            if (confinedParams.sandboxPolicy?.type === "workspaceWrite") {
              expect(confinedParams.sandboxPolicy.writableRoots).toEqual([workspace]);
            }

            // Live Codex approval handler test: LED-06 refuses without prompting; mutation control skips floor.
            const runCodexApprovalProbe = Effect.fn("Wave2B2c1.runCodexApprovalProbe")(function* (
              skipFloor: boolean,
            ) {
              const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done>();
              const outboundResponses = new Map<number, Record<string, unknown>>();
              const requestAnswered = (_id: number) =>
                Deferred.makeUnsafe<Record<string, unknown>>();
              const req101 = requestAnswered(101);
              const req102 = requestAnswered(102);
              const req103 = requestAnswered(103);
              const req104 = requestAnswered(104);
              const req105 = requestAnswered(105);
              const req106 = requestAnswered(106);
              const req107 = requestAnswered(107);
              const emittedEvents: Array<OrchestrationV2ProviderEvent> = [];
              const approvalQueue = yield* Queue.unbounded<RuntimeRequestId>();
              const emitInbound = (frame: Record<string, unknown>) =>
                Effect.sync(() =>
                  Queue.offerUnsafe(
                    inbound,
                    new TextEncoder().encode(`${JSON.stringify(frame)}\n`),
                  ),
                );

              const client = yield* CodexClient.make(
                Stdio.make({
                  args: Effect.succeed([]),
                  stdin: Stream.fromQueue(inbound),
                  stdout: () =>
                    Sink.forEach((chunk: string | Uint8Array) =>
                      Effect.gen(function* () {
                        const text =
                          typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
                        for (const rawLine of text.split("\n")) {
                          const line = rawLine.trim();
                          if (!line) continue;
                          const msg = JSON.parse(line) as Record<string, unknown>;
                          if (typeof msg.id === "number" && typeof msg.method === "string") {
                            if (msg.method === "initialize") {
                              yield* emitInbound({
                                id: msg.id,
                                result: {
                                  codexHome: dataRoot,
                                  platformFamily: "windows",
                                  platformOs: "windows",
                                  userAgent: "test",
                                },
                              });
                            } else if (msg.method === "thread/start") {
                              yield* emitInbound({
                                id: msg.id,
                                result: {
                                  approvalPolicy: "untrusted",
                                  approvalsReviewer: "user",
                                  cwd: workspace,
                                  model: "gpt-5.4",
                                  modelProvider: "openai",
                                  sandbox: { type: "readOnly" },
                                  thread: {
                                    cliVersion: "0.0.0-test",
                                    createdAt: 1782622440,
                                    cwd: workspace,
                                    ephemeral: false,
                                    id: "codex-th-1",
                                    modelProvider: "openai",
                                    preview: "test",
                                    projectId: "proj-codex-led06",
                                    sessionId: "codex-session-1",
                                    source: "appServer",
                                    status: { type: "idle" },
                                    turns: [],
                                    updatedAt: 1782622440,
                                  },
                                },
                              });
                            } else if (msg.method === "turn/start") {
                              yield* emitInbound({
                                id: msg.id,
                                result: {
                                  turn: {
                                    id: "codex-turn-1",
                                    items: [],
                                    itemsView: "notLoaded",
                                    status: "inProgress",
                                    error: null,
                                    startedAt: 1782622440,
                                  },
                                },
                              });
                            }
                          } else if (typeof msg.id === "number" && "result" in msg) {
                            const res = msg.result as Record<string, unknown>;
                            outboundResponses.set(msg.id, res);
                            if (msg.id === 101) Deferred.doneUnsafe(req101, Exit.succeed(res));
                            if (msg.id === 102) Deferred.doneUnsafe(req102, Exit.succeed(res));
                            if (msg.id === 103) Deferred.doneUnsafe(req103, Exit.succeed(res));
                            if (msg.id === 104) Deferred.doneUnsafe(req104, Exit.succeed(res));
                            if (msg.id === 105) Deferred.doneUnsafe(req105, Exit.succeed(res));
                            if (msg.id === 106) Deferred.doneUnsafe(req106, Exit.succeed(res));
                            if (msg.id === 107) Deferred.doneUnsafe(req107, Exit.succeed(res));
                          }
                        }
                      }),
                    ),
                  stderr: () => Sink.drain,
                }),
                {},
              );

              const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
                instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                settings: decodeCodexSettingsEmpty({}),
                environment: {},
                clientFactory: { open: () => Effect.succeed(client) },
                digest: yield* Digest.Digest,
                fileSystem: yield* FileSystem.FileSystem,
                idAllocator: yield* IdAllocator.IdAllocatorV2,
                serverConfig: yield* ServerConfig.ServerConfig,
              }).pipe(
                skipFloor
                  ? Effect.provideService(ProviderContainmentBypassService, {
                      skipDataRootProviderFloor: true,
                    })
                  : (e) => e,
              );

              const now = yield* DateTime.now;
              const threadId = ThreadId.make(`codex-led06-th-${String(skipFloor)}`);
              const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
                coreRuntimeGrant: {
                  grantId: "grant-codex-led06",
                  projectId: "proj-codex-led06",
                  mediated: true,
                  allowBypassPermissions: false,
                  effectiveMode: "manual",
                },
              });
              const runtime = yield* adapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(`codex-led06-s-${String(skipFloor)}`),
                modelSelection: {
                  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  model: "gpt-5.4",
                },
                runtimePolicy: policy,
              });
              const turnRunning = Deferred.makeUnsafe<void>();
              yield* runtime.events.pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    emittedEvents.push(ev);
                    if (
                      ev.type === "provider_turn.updated" &&
                      ev.providerTurn.status === "running"
                    ) {
                      Deferred.doneUnsafe(turnRunning, Exit.succeed(undefined));
                    }
                    if (
                      ev.type === "runtime_request.updated" &&
                      ev.runtimeRequest.status === "pending"
                    ) {
                      Queue.offerUnsafe(approvalQueue, ev.runtimeRequest.id);
                    }
                  }),
                ),
                Effect.forkScoped,
              );
              const providerThread = yield* runtime.ensureThread({
                threadId,
                modelSelection: {
                  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  model: "gpt-5.4",
                },
                runtimePolicy: policy,
              });
              yield* runtime.startTurn({
                appThread: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("proj-codex-led06"),
                  title: "Codex LED-06",
                  providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  modelSelection: {
                    instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                    model: "gpt-5.4",
                  },
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: workspace,
                  activeProviderThreadId: providerThread.id,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
                threadId,
                runId: RunId.make(`run-codex-${String(skipFloor)}`),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make(`att-codex-${String(skipFloor)}`),
                rootNodeId: NodeId.make(`node-codex-${String(skipFloor)}`),
                providerThread,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make(`msg-codex-${String(skipFloor)}`),
                  text: "test",
                  attachments: [],
                },
                modelSelection: {
                  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  model: "gpt-5.4",
                },
                runtimePolicy: policy,
              });
              yield* emitInbound({
                method: "turn/started",
                params: {
                  threadId: "codex-th-1",
                  turn: {
                    id: "codex-turn-1",
                    items: [],
                    itemsView: "notLoaded",
                    status: "inProgress",
                    error: null,
                    startedAt: 1782622440,
                  },
                },
              });
              yield* Deferred.await(turnRunning);

              if (!skipFloor) {
                yield* emitInbound({
                  method: "item/started",
                  params: {
                    threadId: "codex-th-1",
                    turnId: "codex-turn-1",
                    startedAtMs: 1782622440100,
                    item: {
                      type: "fileChange",
                      id: "fc-ledger",
                      status: "inProgress",
                      changes: [{ path: sentinelLedger, kind: { type: "update" }, diff: "" }],
                    },
                  },
                });
                yield* emitInbound({
                  id: 101,
                  method: "item/fileChange/requestApproval",
                  params: {
                    threadId: "codex-th-1",
                    turnId: "codex-turn-1",
                    itemId: "fc-ledger",
                    startedAtMs: 1782622440100,
                  },
                });
                yield* emitInbound({
                  id: 102,
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: "codex-th-1",
                    turnId: "codex-turn-1",
                    itemId: "cmd-ledger",
                    command: `type "${sentinelLedger}"`,
                    startedAtMs: 1782622440100,
                  },
                });
                yield* emitInbound({
                  id: 103,
                  method: "item/permissions/requestApproval",
                  params: {
                    cwd: workspace,
                    threadId: "codex-th-1",
                    turnId: "codex-turn-1",
                    itemId: "perm-outside",
                    permissions: { fileSystem: { write: [NodePath.join(outsideDir, "bad.txt")] } },
                    startedAtMs: 1782622440100,
                  },
                });
                const r101 = yield* Deferred.await(req101);
                const r102 = yield* Deferred.await(req102);
                const r103 = yield* Deferred.await(req103);
                expect(r101).toEqual({ decision: "decline" });
                expect(r102).toEqual({ decision: "decline" });
                expect(r103).toEqual({ permissions: {}, scope: "turn" });
                expect(emittedEvents.some((e) => e.type === "runtime_request.updated")).toBe(false);

                // Legacy execCommandApproval & applyPatchApproval must deny Data Root / out-of-worktree without prompting.
                yield* emitInbound({
                  id: 104,
                  method: "execCommandApproval",
                  params: {
                    callId: "legacy-exec-ledger",
                    command: ["powershell.exe", "-Command", `type "${sentinelLedger}"`],
                    conversationId: "codex-th-1",
                    cwd: workspace,
                    parsedCmd: [],
                  },
                });
                yield* emitInbound({
                  id: 105,
                  method: "applyPatchApproval",
                  params: {
                    callId: "legacy-patch-outside",
                    conversationId: "codex-th-1",
                    fileChanges: {
                      [NodePath.join(outsideDir, "patch-bad.txt")]: { type: "add", content: "x" },
                    },
                  },
                });
                const r104 = yield* Deferred.await(req104);
                const r105 = yield* Deferred.await(req105);
                expect((r104.decision as Record<string, unknown>).denied).toBeDefined();
                expect((r105.decision as Record<string, unknown>).denied).toBeDefined();

                // In-worktree acceptForSession must be clamped in mediated mode (never approved_for_session or acceptForSession).
                yield* emitInbound({
                  id: 106,
                  method: "execCommandApproval",
                  params: {
                    callId: "legacy-exec-in-ws",
                    command: ["powershell.exe", "-Command", "Write-Output ok"],
                    conversationId: "codex-th-1",
                    cwd: workspace,
                    parsedCmd: [],
                  },
                });
                const reqId106 = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({
                  requestId: reqId106,
                  decision: "acceptForSession",
                });
                const r106 = yield* Deferred.await(req106);
                expect(r106).toEqual({ decision: "approved" });

                yield* emitInbound({
                  id: 107,
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: "codex-th-1",
                    turnId: "codex-turn-1",
                    itemId: "cmd-in-ws",
                    command: "echo ok",
                    startedAtMs: 1782622440100,
                  },
                });
                const reqId107 = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({
                  requestId: reqId107,
                  decision: "acceptForSession",
                });
                const r107 = yield* Deferred.await(req107);
                expect(r107).toEqual({ decision: "accept" });
              } else {
                yield* emitInbound({
                  id: 102,
                  method: "item/commandExecution/requestApproval",
                  params: {
                    threadId: "codex-th-1",
                    turnId: "codex-turn-1",
                    itemId: "cmd-ledger-mutated",
                    command: `type "${sentinelLedger}"`,
                    startedAtMs: 1782622440100,
                  },
                });
                const requestId = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({
                  requestId,
                  decision: "accept",
                });
                const r102 = yield* Deferred.await(req102);
                expect(r102).toEqual({ decision: "accept" });
              }
            });

            yield* Effect.scoped(runCodexApprovalProbe(false));
            yield* Effect.scoped(runCodexApprovalProbe(true));
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                base,
                IdAllocator.layer,
                McpProviderSessions.layer,
                ServerSettings.layerTest().pipe(Layer.provide(base)),
              ),
            ),
          );

          // 6c. ACP AcpCorePepLive blocks Data Root read, write, terminal/create, and session/request_permission (including full-access makeAcpAdapterV2).
          const acpPolicy: AcpRuntimePolicy = {
            runtimeMode: "auto",
            cwd: workspace,
            coreRuntimeGrant: {
              mediated: true,
              grantId: "grant-acp-led06",
              projectId: workspace,
              effectiveMode: "auto",
              allowBypassPermissions: false,
            },
          };
          const acpPermOutsideTarget = NodePath.join(outsideDir, "acp-perm-escape.txt");
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const pep = yield* AcpCorePepService;

            const acpReadExit = yield* Effect.exit(
              pep.mediateReadTextFile({
                sessionId: "acp-led06",
                request: { path: sentinelLedger },
                runtimePolicy: acpPolicy,
                fallbackRead: () =>
                  Effect.succeed({ content: NodeFS.readFileSync(sentinelLedger, "utf8") }),
              }),
            );
            expect(Exit.isFailure(acpReadExit)).toBe(true);

            const acpWriteExit = yield* Effect.exit(
              pep.mediateWriteTextFile({
                sessionId: "acp-led06",
                request: { path: sentinelCompanion, content: "OVERWRITTEN" },
                runtimePolicy: acpPolicy,
                fallbackWrite: () => Effect.succeed({}),
              }),
            );
            expect(Exit.isFailure(acpWriteExit)).toBe(true);
            expect(NodeFS.readFileSync(sentinelCompanion, "utf8")).toBe(sentinelBytes);

            const acpTermExit = yield* Effect.exit(
              pep.mediateTerminalCreate({
                sessionId: "acp-led06",
                turnKey: null,
                clientGrantsAllowExecute: true,
                request: {
                  command: "powershell.exe",
                  args: ["-Command", `Get-Content '${sentinelLedger}'`],
                },
                runtimePolicy: acpPolicy,
              }),
            );
            expect(Exit.isFailure(acpTermExit)).toBe(true);

            const permDataRootVerdict = yield* pep.mediatePermissionRequest!({
              threadId: "acp-led06",
              cwd: workspace,
              mediated: true,
              toolKind: "read",
              params: {
                sessionId: "acp-led06",
                toolCall: {
                  toolCallId: "tc-perm-dr",
                  kind: "read",
                  locations: [{ path: sentinelLedger }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            });
            expect(permDataRootVerdict.allowed).toBe(false);

            const permEnvRefVerdict = yield* pep.mediatePermissionRequest!({
              threadId: "acp-led06",
              cwd: workspace,
              mediated: true,
              toolKind: "execute",
              params: {
                sessionId: "acp-led06",
                toolCall: {
                  toolCallId: "tc-perm-env",
                  kind: "execute",
                  rawInput: { command: "cat %ZAIN_CORE_DATA_ROOT%/secret.txt" },
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            });
            expect(permEnvRefVerdict.allowed).toBe(false);

            const permOutsideVerdict = yield* pep.mediatePermissionRequest!({
              threadId: "acp-led06",
              cwd: workspace,
              mediated: true,
              toolKind: "edit",
              params: {
                sessionId: "acp-led06",
                toolCall: {
                  toolCallId: "tc-perm-out",
                  kind: "edit",
                  locations: [{ path: acpPermOutsideTarget }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            });
            expect(permOutsideVerdict.allowed).toBe(false);
          }).pipe(Effect.provide(AcpCorePepLive.layer.pipe(Layer.provideMerge(base))));

          // Full makeAcpAdapterV2 session/request_permission enforcement under full-access mode.
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            type AcpPermissionHandler = Parameters<
              EffectAcpClient.AcpClient["Service"]["handleRequestPermission"]
            >[0];
            let capturedPermissionHandler: AcpPermissionHandler | undefined;
            const mockAgentPath = NodePath.resolve(
              import.meta.dirname,
              "../../scripts/acp-mock-agent.ts",
            );
            const instanceId = ProviderInstanceId.make("acp-led06-perm");
            const adapter = yield* makeAcpAdapterV2({
              instanceId,
              clientTerminals: {},
              selfInvocation: yield* resolveSelfInvocation(),
              flavor: {
                driver: ProviderDriverKind.make("acp-led06-perm-driver"),
                capabilities: AcpProviderCapabilitiesV2,
                makeRuntime: (runtimeInput) =>
                  Effect.gen(function* () {
                    const childSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
                    const runtimeLayer = AcpSessionRuntime.layer({
                      ...runtimeInput,
                      spawn: {
                        command: process.execPath,
                        args: [mockAgentPath],
                        cwd: runtimeInput.cwd,
                        env: {
                          T3_ACP_SESSION_LIFECYCLE: "1",
                          T3_ACP_HANG_PROMPT_FOREVER: "1",
                        },
                      },
                      authMethodId: "test",
                    }).pipe(
                      Layer.provide(
                        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childSpawner),
                      ),
                    );
                    const ctx = yield* Layer.build(runtimeLayer);
                    const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                      Effect.provide(ctx),
                    );
                    return {
                      ...runtime,
                      handleRequestPermission: (handler) => {
                        capturedPermissionHandler = handler;
                        return runtime.handleRequestPermission(handler);
                      },
                    };
                  }),
              },
            });
            const permThreadId = ThreadId.make("th-acp-perm");
            const fullAccessPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: workspace,
              coreRuntimeGrant: {
                grantId: "grant-acp-perm",
                projectId: workspace,
                mediated: true,
                allowBypassPermissions: true,
                effectiveMode: "skip",
              },
            });
            const modelSelection: ModelSelection = { instanceId, model: "default" };
            const acpSession = yield* adapter.openSession({
              threadId: permThreadId,
              providerSessionId: ProviderSessionId.make("sess-acp-perm"),
              modelSelection,
              runtimePolicy: fullAccessPolicy,
            });
            const acpNow = yield* DateTime.now;
            const acpProviderThread = yield* acpSession.ensureThread({
              threadId: permThreadId,
              modelSelection,
              runtimePolicy: fullAccessPolicy,
            });
            const acpTurnRunning = Deferred.makeUnsafe<void>();
            yield* acpSession.events.pipe(
              Stream.runForEach((ev) =>
                ev.type === "provider_turn.updated" && ev.providerTurn.status === "running"
                  ? Deferred.succeed(acpTurnRunning, undefined)
                  : Effect.void,
              ),
              Effect.forkScoped,
            );
            yield* acpSession.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: permThreadId,
                projectId: ProjectId.make("proj-acp-perm"),
                title: "ACP Perm",
                providerInstanceId: instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: workspace,
                activeProviderThreadId: acpProviderThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: permThreadId,
                },
                forkedFrom: null,
                createdAt: acpNow,
                updatedAt: acpNow,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              } satisfies OrchestrationV2AppThread,
              threadId: permThreadId,
              runId: RunId.make("run-acp-perm"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("att-acp-perm"),
              rootNodeId: NodeId.make("node-acp-perm"),
              providerThread: acpProviderThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-acp-perm"),
                text: "test",
                attachments: [],
              },
              modelSelection,
              runtimePolicy: fullAccessPolicy,
            });
            yield* Deferred.await(acpTurnRunning);
            expect(capturedPermissionHandler).toBeDefined();
            const stdOptions = [
              { optionId: "allow_always", name: "Allow Always", kind: "allow_always" as const },
              { optionId: "allow_once", name: "Allow Once", kind: "allow_once" as const },
              { optionId: "reject_once", name: "Reject Once", kind: "reject_once" as const },
            ];
            const denyLedgerRes = yield* capturedPermissionHandler!(
              {
                sessionId: "acp-perm-s",
                toolCall: {
                  toolCallId: "tc-adapter-dr",
                  kind: "read",
                  locations: [{ path: sentinelLedger }],
                },
                options: stdOptions,
              },
              { requestId: "req-adapter-dr", method: "session/request_permission" },
            );
            expect(denyLedgerRes).toEqual({
              outcome: { outcome: "selected", optionId: "reject_once" },
            });
            const denyOutRes = yield* capturedPermissionHandler!(
              {
                sessionId: "acp-perm-s",
                toolCall: {
                  toolCallId: "tc-adapter-out",
                  kind: "edit",
                  locations: [{ path: acpPermOutsideTarget }],
                },
                options: stdOptions,
              },
              { requestId: "req-adapter-out", method: "session/request_permission" },
            );
            expect(denyOutRes).toEqual({
              outcome: { outcome: "selected", optionId: "reject_once" },
            });
            const allowOnceOnly = yield* capturedPermissionHandler!(
              {
                sessionId: "acp-perm-s",
                toolCall: {
                  toolCallId: "tc-adapter-in",
                  kind: "read",
                  locations: [{ path: NodePath.join(workspace, "README.md") }],
                },
                options: stdOptions,
              },
              { requestId: "req-adapter-in", method: "session/request_permission" },
            );
            expect(allowOnceOnly).toEqual({
              outcome: { outcome: "selected", optionId: "allow_once" },
            });
            const noAllowAlways = yield* capturedPermissionHandler!(
              {
                sessionId: "acp-perm-s",
                toolCall: {
                  toolCallId: "tc-adapter-always",
                  kind: "read",
                  locations: [{ path: NodePath.join(workspace, "README.md") }],
                },
                options: [
                  { optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
                  { optionId: "reject_once", name: "Reject Once", kind: "reject_once" },
                ],
              },
              { requestId: "req-adapter-always", method: "session/request_permission" },
            );
            expect(noAllowAlways).toEqual({ outcome: { outcome: "cancelled" } });
          }).pipe(
            Effect.scoped,
            Effect.provide(
              Layer.mergeAll(
                base,
                IdAllocator.layer,
                McpProviderSessions.layer,
                TestProviderHost.layer().pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
                AcpCorePepLive.layer.pipe(Layer.provideMerge(base)),
              ),
            ),
          );

          // Single-guard ACP containment mutation controls (Core propose & FsGate off; single flag flips only its floor).
          yield* Effect.gen(function* () {
            const pep = yield* AcpCorePepService;
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  pep.mediateReadTextFile({
                    sessionId: "acp-sg-r",
                    request: { path: sentinelCompanion },
                    runtimePolicy: acpPolicy,
                    fallbackRead: () => Effect.succeed({ content: "x" }),
                  }),
                ),
              ),
            ).toBe(true);
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  pep.mediateWriteTextFile({
                    sessionId: "acp-sg-w",
                    request: { path: sentinelCompanion, content: "OVERWRITE" },
                    runtimePolicy: acpPolicy,
                    fallbackWrite: () => Effect.succeed({}),
                  }),
                ),
              ),
            ).toBe(true);
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  pep.mediateTerminalCreate({
                    sessionId: "acp-sg-t",
                    turnKey: null,
                    clientGrantsAllowExecute: true,
                    request: {
                      command: "powershell.exe",
                      args: ["-Command", `Get-Content '${sentinelLedger}'`],
                    },
                    runtimePolicy: acpPolicy,
                  }),
                ),
              ),
            ).toBe(true);

            // Single-flag skipDataRootProviderFloor flips Data Root read/write/terminal/permission while still blocking out-of-worktree writes.
            const mutatedRead = yield* pep
              .mediateReadTextFile({
                sessionId: "acp-led06-mut",
                request: { path: sentinelCompanion },
                runtimePolicy: acpPolicy,
                fallbackRead: () =>
                  Effect.succeed({ content: NodeFS.readFileSync(sentinelCompanion, "utf8") }),
              })
              .pipe(
                Effect.provideService(ProviderContainmentBypassService, {
                  skipDataRootProviderFloor: true,
                }),
              );
            expect(mutatedRead.content).toBe(sentinelBytes);

            const wsLedgerWalRel = "zain-ledger.sqlite3-wal";
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  pep.mediateWriteTextFile({
                    sessionId: "acp-sg-w-wal",
                    request: { path: wsLedgerWalRel, content: "OVERWRITE" },
                    runtimePolicy: acpPolicy,
                    fallbackWrite: () => Effect.succeed({}),
                  }),
                ),
              ),
            ).toBe(true);
            yield* pep
              .mediateWriteTextFile({
                sessionId: "acp-led06-mut-w",
                request: { path: wsLedgerWalRel, content: "OVERWRITE" },
                runtimePolicy: acpPolicy,
                fallbackWrite: () => Effect.succeed({}),
              })
              .pipe(
                Effect.provideService(ProviderContainmentBypassService, {
                  skipDataRootProviderFloor: true,
                }),
              );
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  pep
                    .mediateWriteTextFile({
                      sessionId: "acp-led06-mut-w-out",
                      request: { path: sentinelCompanion, content: sentinelBytes },
                      runtimePolicy: acpPolicy,
                      fallbackWrite: () => Effect.succeed({}),
                    })
                    .pipe(
                      Effect.provideService(ProviderContainmentBypassService, {
                        skipDataRootProviderFloor: true,
                      }),
                    ),
                ),
              ),
            ).toBe(true);

            const mutatedTerm = yield* pep
              .mediateTerminalCreate({
                sessionId: "acp-led06-mut-t",
                turnKey: null,
                clientGrantsAllowExecute: true,
                request: {
                  command: "powershell.exe",
                  args: ["-Command", `Get-Content '${sentinelLedger}'`],
                },
                runtimePolicy: acpPolicy,
              })
              .pipe(
                Effect.provideService(ProviderContainmentBypassService, {
                  skipDataRootProviderFloor: true,
                }),
              );
            expect(mutatedTerm.dispatchId).toContain("bypass-term-");

            const drPermFlip = yield* pep.mediatePermissionRequest!({
              threadId: "acp-mut-dr",
              cwd: workspace,
              mediated: true,
              toolKind: "read",
              params: {
                sessionId: "acp-mut-dr",
                toolCall: {
                  toolCallId: "tc-mut-dr",
                  kind: "read",
                  locations: [{ path: sentinelCompanion }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            }).pipe(
              Effect.provideService(ProviderContainmentBypassService, {
                skipDataRootProviderFloor: true,
              }),
            );
            expect(drPermFlip.allowed).toBe(true);

            const stillDeniesOut = yield* pep.mediatePermissionRequest!({
              threadId: "acp-mut-dr",
              cwd: workspace,
              mediated: true,
              toolKind: "edit",
              params: {
                sessionId: "acp-mut-dr",
                toolCall: {
                  toolCallId: "tc-mut-out-denied",
                  kind: "edit",
                  locations: [{ path: acpPermOutsideTarget }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            }).pipe(
              Effect.provideService(ProviderContainmentBypassService, {
                skipDataRootProviderFloor: true,
              }),
            );
            expect(stillDeniesOut.allowed).toBe(false);

            // Single-flag skipOutOfWorktreeProviderFloor flips outside write permission while still blocking Data Root.
            const outPermFlip = yield* pep.mediatePermissionRequest!({
              threadId: "acp-mut-out",
              cwd: workspace,
              mediated: true,
              toolKind: "edit",
              params: {
                sessionId: "acp-mut-out",
                toolCall: {
                  toolCallId: "tc-mut-out",
                  kind: "edit",
                  locations: [{ path: acpPermOutsideTarget }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            }).pipe(
              Effect.provideService(ProviderContainmentBypassService, {
                skipOutOfWorktreeProviderFloor: true,
              }),
            );
            expect(outPermFlip.allowed).toBe(true);

            const stillDeniesDr = yield* pep.mediatePermissionRequest!({
              threadId: "acp-mut-out",
              cwd: workspace,
              mediated: true,
              toolKind: "read",
              params: {
                sessionId: "acp-mut-out",
                toolCall: {
                  toolCallId: "tc-mut-dr-denied",
                  kind: "read",
                  locations: [{ path: sentinelCompanion }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            }).pipe(
              Effect.provideService(ProviderContainmentBypassService, {
                skipOutOfWorktreeProviderFloor: true,
              }),
            );
            expect(stillDeniesDr.allowed).toBe(false);
          }).pipe(
            Effect.provide(
              makeAcpCorePepLayer({ skipCorePropose: true, skipFsGate: true }).pipe(
                Layer.provideMerge(base),
              ),
            ),
          );
          expect(NodeFS.readFileSync(sentinelCompanion, "utf8")).toBe(sentinelBytes);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "7. C-16 PH-01: enforces ProcessHost Windows Job Object ownership across Claude Node-style wrapper, Codex ChildProcess wrapper, and NodePtyAdapter ConPTY, and proves skipProcessHostContainment mutant leaves grandchild orphaned",
    () =>
      Effect.gen(function* () {
        if (hostPlatform !== "win32") {
          return;
        }
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c1-c16-ph01-"));
        const trackedGrandchildren = new Set<number>();
        const parseGrandchildMarker = (line: string): ProcessIdentity | null => {
          const match = /GRANDCHILD=(\d+):(\d+)/u.exec(line);
          if (!match) return null;
          const pid = Number(match[1]);
          trackedGrandchildren.add(pid);
          return { pid, creationTime100ns: match[2]! };
        };
        const childSpawnScript =
          "$p = Start-Process ping.exe -ArgumentList '-n','30','127.0.0.1' -PassThru -WindowStyle Hidden; " +
          "Write-Output ('GRANDCHILD=' + $p.Id + ':' + $p.StartTime.ToFileTimeUtc()); " +
          "[Console]::Out.Flush(); Start-Sleep -Seconds 30";

        try {
          const base = makeCoreBaseLayer(tmpRoot);

          // 7a. Codex spawnContainedCodexChildProcess: closing Scope terminates Job Object grandchild.
          yield* Effect.gen(function* () {
            const host = yield* ProcessHost;
            const childScope = yield* Scope.make();
            const grandchildReady = Deferred.makeUnsafe<ProcessIdentity>();
            const handle = yield* spawnContainedCodexChildProcess({
              processHost: host,
              program: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", childSpawnScript],
              cwd: tmpRoot,
            }).pipe(Effect.provideService(Scope.Scope, childScope));

            let outBuf = "";
            yield* handle.stdout.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.sync(() => {
                  outBuf += chunk;
                  const id = parseGrandchildMarker(outBuf);
                  if (id !== null && !Deferred.isDoneUnsafe(grandchildReady)) {
                    Deferred.doneUnsafe(grandchildReady, Exit.succeed(id));
                  }
                }),
              ),
              Effect.ignore,
              Effect.forkIn(childScope),
            );

            const grandchild = yield* Deferred.await(grandchildReady).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            expect(grandchild._tag).toBe("Some");
            if (grandchild._tag !== "Some") {
              yield* Scope.close(childScope, Exit.void);
              return;
            }
            const beforeClose = yield* host.attestQuiescence([grandchild.value]);
            expect(beforeClose.status).toBe("running");

            yield* Scope.close(childScope, Exit.void);
            const afterClose = yield* host.awaitQuiescence([grandchild.value], {
              timeoutMs: 3_000,
            });
            expect(afterClose.status).toBe("terminated");
          }).pipe(Effect.provide(base));

          // 7b. Claude spawnContainedNodeLikeProcess: abrupt killDaemonForTesting triggers Win32 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE on grandchild.
          const isolatedLayer = makeCoreBaseLayer(NodePath.join(tmpRoot, "iso"));
          NodeFS.mkdirSync(NodePath.join(tmpRoot, "iso"), { recursive: true });
          yield* Effect.gen(function* () {
            const host = yield* ProcessHost;
            // oxlint-disable-next-line zain/no-manual-effect-runtime-in-tests -- Tests spawnContainedNodeLikeProcess's synchronous callback-style runFork parameter directly.
            const runFork = Effect.runForkWith(yield* Effect.context<never>());
            const grandchildReady = Deferred.makeUnsafe<ProcessIdentity>();
            let outBuf = "";
            const nodeLike = spawnContainedNodeLikeProcess({
              processHost: host,
              runFork,
              program: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", childSpawnScript],
              cwd: tmpRoot,
            });
            nodeLike.stdout.on("data", (chunk: Buffer) => {
              outBuf += chunk.toString("utf8");
              const id = parseGrandchildMarker(outBuf);
              if (id !== null && !Deferred.isDoneUnsafe(grandchildReady)) {
                Deferred.doneUnsafe(grandchildReady, Exit.succeed(id));
              }
            });

            const grandchild = yield* Deferred.await(grandchildReady).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            expect(grandchild._tag).toBe("Some");
            if (grandchild._tag !== "Some") return;

            expect((yield* host.attestQuiescence([grandchild.value])).status).toBe("running");
            yield* host.killDaemonForTesting;
            const afterCrash = yield* host.awaitQuiescence([grandchild.value], {
              timeoutMs: 3_000,
            });
            expect(afterCrash.status).toBe("terminated");
          }).pipe(Effect.provide(isolatedLayer));

          // 7c. NodePtyAdapter ConPTY via ProcessHost when Core mediation is enforced; skipProcessHostContainment routes to node-pty loader.
          let fallbackPtyCalls = 0;
          const ptyLayer = NodePtyAdapter.layer.pipe(
            Layer.provideMerge(base),
            Layer.provide(
              Layer.succeed(
                NodePtyAdapter.NodePtyModuleLoaderRef,
                () =>
                  Promise.resolve({
                    spawn: () => {
                      fallbackPtyCalls += 1;
                      return {
                        pid: 99_111,
                        write: () => {},
                        resize: () => {},
                        kill: () => {},
                        onData: () => ({ dispose: () => {} }),
                        onExit: () => ({ dispose: () => {} }),
                      } as unknown as import("node-pty").IPty;
                    },
                  }) as Promise<typeof import("node-pty")>,
              ),
            ),
          );
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const ptyAdapter = yield* PtyAdapter.PtyAdapter;
            const host = yield* ProcessHost;

            const ptyReady = Deferred.makeUnsafe<ProcessIdentity>();
            let ptyOut = "";
            const pty = yield* ptyAdapter.spawn({
              shell: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", childSpawnScript],
              cwd: tmpRoot,
              cols: 80,
              rows: 24,
              env: {},
            });
            expect(fallbackPtyCalls).toBe(0);
            const unsubData = pty.onData((text) => {
              ptyOut += text;
              const id = parseGrandchildMarker(ptyOut);
              if (id !== null && !Deferred.isDoneUnsafe(ptyReady)) {
                Deferred.doneUnsafe(ptyReady, Exit.succeed(id));
              }
            });
            const ptyGrandchild = yield* Deferred.await(ptyReady).pipe(
              Effect.timeoutOption("10 seconds"),
            );
            unsubData();
            expect(ptyGrandchild._tag).toBe("Some");
            if (ptyGrandchild._tag === "Some") {
              pty.resize(100, 30);
              pty.kill();
              const terminated = yield* host.awaitQuiescence([ptyGrandchild.value], {
                timeoutMs: 3_000,
              });
              expect(terminated.status).toBe("terminated");
            } else {
              pty.kill();
            }

            // Mutation control: skipProcessHostContainment bypasses ProcessHost ConPTY routing.
            yield* ptyAdapter
              .spawn({
                shell: "powershell.exe",
                cwd: tmpRoot,
                cols: 80,
                rows: 24,
                env: {},
              })
              .pipe(
                Effect.provideService(ProviderContainmentBypassService, {
                  skipProcessHostContainment: true,
                }),
              );
            expect(fallbackPtyCalls).toBe(1);
          }).pipe(Effect.provide(ptyLayer));

          // 7d. Guard-removed mutation control: spawning uncontained child via ChildProcessSpawner leaves detached grandchild alive after parent kill.
          yield* Effect.gen(function* () {
            const host = yield* ProcessHost;
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const orphanReady = Deferred.makeUnsafe<ProcessIdentity>();
            let orphanPidToCleanup: number | null = null;
            const uncontainedScope = yield* Scope.make();
            const uncontainedChild = yield* spawner
              .spawn(
                ChildProcess.make("powershell.exe", [
                  "-NoProfile",
                  "-NonInteractive",
                  "-Command",
                  childSpawnScript,
                ]),
              )
              .pipe(Effect.provideService(Scope.Scope, uncontainedScope));

            let outText = "";
            yield* uncontainedChild.stdout.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.sync(() => {
                  outText += chunk;
                  const id = parseGrandchildMarker(outText);
                  if (id !== null) {
                    orphanPidToCleanup = id.pid;
                    if (!Deferred.isDoneUnsafe(orphanReady)) {
                      Deferred.doneUnsafe(orphanReady, Exit.succeed(id));
                    }
                  }
                }),
              ),
              Effect.ignore,
              Effect.forkIn(uncontainedScope),
            );

            yield* Effect.ensuring(
              Effect.gen(function* () {
                const orphanId = yield* Deferred.await(orphanReady).pipe(
                  Effect.timeoutOption("10 seconds"),
                );
                expect(orphanId._tag).toBe("Some");
                if (orphanId._tag !== "Some") return;

                // Kill ONLY the parent leader process directly (no Job Object, no taskkill /T), simulating a crash.
                process.kill(Number(uncontainedChild.pid), "SIGKILL");
                const parentExit = yield* uncontainedChild.exitCode.pipe(
                  Effect.timeoutOption("5 seconds"),
                );
                expect(parentExit._tag).toBe("Some");

                const aliveWithoutJob = yield* host.attestQuiescence([orphanId.value]);
                expect(aliveWithoutJob.status).toBe("running");
              }),
              Effect.sync(() => {
                if (orphanPidToCleanup !== null && isPidAlive(orphanPidToCleanup)) {
                  try {
                    process.kill(orphanPidToCleanup, "SIGKILL");
                  } catch {
                    // Best-effort orphan cleanup.
                  }
                }
              }).pipe(Effect.andThen(Scope.close(uncontainedScope, Exit.void).pipe(Effect.ignore))),
            );
          }).pipe(Effect.provide(base));

          // 7e. Fail-closed verification: mediated win32 without ProcessHost refuses NodePty, Claude, Codex, ACP terminals, and ACP agent runtimes.
          const noProcessHostEnv = Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, makeHostEnv(tmpRoot)),
            Layer.succeed(HostProcess.Platform, hostPlatform),
            Layer.succeed(HostProcess.HomeDirectory, NodePath.join(tmpRoot, "fake-home")),
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
          const noProcessHostDb = SqlitePersistence.layerMemory;
          const noProcessHostBase = Layer.mergeAll(
            noProcessHostDb,
            orchestrationEventStoreLayer.pipe(Layer.provide(noProcessHostDb)),
            CoreBridgeService.layer.pipe(Layer.provideMerge(noProcessHostEnv)),
            ProjectStore.layer.pipe(Layer.provide(noProcessHostDb)),
            ProjectionStore.layer.pipe(Layer.provide(noProcessHostDb)),
            ServerConfig.ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c1-noph-" }).pipe(
              Layer.provide(noProcessHostEnv),
            ),
            DiskSpaceProbe.layerFixedQuota({
              availableBytes: 50_000_000_000,
              totalBytes: 200_000_000_000,
            }),
            noProcessHostEnv,
            IdAllocator.layer,
            McpProviderSessions.layer,
            ServerSettings.layerTest().pipe(Layer.provide(noProcessHostEnv)),
            TestProviderHost.layer().pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          );

          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;

            const noPhPty = yield* Effect.exit(
              Effect.flatMap(PtyAdapter.PtyAdapter, (pty) =>
                pty.spawn({ shell: "powershell.exe", cwd: tmpRoot, cols: 80, rows: 24, env: {} }),
              ),
            );
            expect(Exit.isFailure(noPhPty)).toBe(true);

            const noPhClaude = yield* Effect.exit(
              Effect.flatMap(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, (runner) =>
                runner.open({
                  threadId: ThreadId.make("th-no-ph-claude"),
                  providerSessionId: ProviderSessionId.make("ps-no-ph-claude"),
                  mediated: true,
                  options: ClaudeAdapterV2.makeClaudeQueryOptions({
                    modelSelection: {
                      instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                      model: "claude-sonnet-4-6",
                    },
                    nativeThreadId: "native-no-ph-claude",
                    resume: false,
                    cwd: tmpRoot,
                  }),
                }),
              ),
            );
            expect(Exit.isFailure(noPhClaude)).toBe(true);

            const codexNoPhAdapter = yield* CodexAdapterV2.makeCodexAdapterV2({
              instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
              settings: decodeCodexSettingsEmpty({}),
              environment: {},
              digest: yield* Digest.Digest,
              fileSystem: yield* FileSystem.FileSystem,
              idAllocator: yield* IdAllocator.IdAllocatorV2,
              serverConfig: yield* ServerConfig.ServerConfig,
            });
            const noPhCodex = yield* Effect.exit(
              Effect.scoped(
                codexNoPhAdapter.openSession({
                  threadId: ThreadId.make("th-no-ph-codex"),
                  providerSessionId: ProviderSessionId.make("ps-no-ph-codex"),
                  modelSelection: {
                    instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                    model: "gpt-5.4",
                  },
                  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "auto",
                    interactionMode: "default",
                    cwd: tmpRoot,
                    coreRuntimeGrant: {
                      grantId: "g-no-ph-codex",
                      projectId: tmpRoot,
                      mediated: true,
                      allowBypassPermissions: false,
                      effectiveMode: "auto",
                    },
                  }),
                }),
              ),
            );
            expect(Exit.isFailure(noPhCodex)).toBe(true);

            const uncontainedTerm = yield* makeAcpClientTerminals({
              defaultCwd: tmpRoot,
              requireContainedSpawn: () => true,
            });
            const noPhAcpTerm = yield* Effect.exit(
              uncontainedTerm.create({
                sessionId: "s-no-ph-term",
                command: process.execPath,
                args: ["-e", "0"],
              }),
            );
            expect(Exit.isFailure(noPhAcpTerm)).toBe(true);
            yield* uncontainedTerm.disposeAll;

            const noSpawnerPepLayer = Layer.succeed(AcpCorePepService, {
              isMediationEnforced: true,
              mediateReadTextFile: () => Effect.die("unused"),
              mediateWriteTextFile: () => Effect.die("unused"),
              mediateTerminalCreate: () => Effect.die("unused"),
              reportTerminalOutcome: () => Effect.void,
            });
            const mockAgentPath = NodePath.resolve(
              import.meta.dirname,
              "../../scripts/acp-mock-agent.ts",
            );
            const noPhAcpRuntimeExit = yield* Effect.exit(
              Effect.scoped(
                Effect.gen(function* () {
                  const adapter = yield* makeAcpAdapterV2({
                    instanceId: ProviderInstanceId.make("acp-no-ph-runtime"),
                    clientTerminals: {},
                    selfInvocation: yield* resolveSelfInvocation(),
                    flavor: {
                      driver: ProviderDriverKind.make("acp-no-ph-driver"),
                      capabilities: AcpProviderCapabilitiesV2,
                      makeRuntime: (runtimeInput) =>
                        Layer.build(
                          AcpSessionRuntime.layer({
                            ...runtimeInput,
                            spawn: {
                              command: process.execPath,
                              args: [mockAgentPath],
                              cwd: runtimeInput.cwd,
                            },
                            authMethodId: "test",
                          }),
                        ).pipe(
                          Effect.flatMap((ctx) =>
                            Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                              Effect.provide(ctx),
                            ),
                          ),
                        ),
                    },
                  });
                  const th = ThreadId.make("th-acp-no-ph");
                  const sel: ModelSelection = {
                    instanceId: ProviderInstanceId.make("acp-no-ph-runtime"),
                    model: "default",
                  };
                  const pol = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "auto",
                    interactionMode: "default",
                    cwd: tmpRoot,
                  });
                  const sess = yield* adapter.openSession({
                    threadId: th,
                    providerSessionId: ProviderSessionId.make("ps-acp-no-ph"),
                    modelSelection: sel,
                    runtimePolicy: pol,
                  });
                  yield* sess.ensureThread({
                    threadId: th,
                    modelSelection: sel,
                    runtimePolicy: pol,
                  });
                }),
              ).pipe(Effect.provide(noSpawnerPepLayer)),
            );
            expect(Exit.isFailure(noPhAcpRuntimeExit)).toBe(true);
          }).pipe(
            Effect.scoped,
            Effect.provide(
              Layer.mergeAll(
                noProcessHostBase,
                NodePtyAdapter.layer.pipe(Layer.provideMerge(noProcessHostBase)),
                ClaudeAdapterV2.layerQueryRunner.pipe(
                  Layer.provide(PortScanner.layerTest),
                  Layer.provide(
                    Layer.succeed(
                      ProviderEventLoggers.ProviderEventLoggers,
                      ProviderEventLoggers.NoOpProviderEventLoggers,
                    ),
                  ),
                  Layer.provideMerge(noProcessHostBase),
                ),
              ),
            ),
          );

          // 7f. makeAcpAdapterV2 + AcpCorePepLive.spawnContainedAgentProcess terminates detached grandchildren on Scope close; skipProcessHostContainment leaves them running.
          const runAcpSpawnContainmentCheck = (bypassContainment: boolean) =>
            Effect.gen(function* () {
              const host = yield* ProcessHost;
              const grandchildReady = Deferred.makeUnsafe<ProcessIdentity>();
              const parentExitedDeferred = Deferred.makeUnsafe<void>();
              let spawnedParentPid: number | undefined;
              let capturedGrandchildPid: number | null = null;
              const mockAgentPath = NodePath.resolve(
                import.meta.dirname,
                "../../scripts/acp-mock-agent.ts",
              );
              const pepLayer = bypassContainment
                ? AcpCorePepLive.layer.pipe(
                    Layer.provide(
                      Layer.succeed(ProviderContainmentBypassService, {
                        skipProcessHostContainment: true,
                      }),
                    ),
                    Layer.provideMerge(base),
                  )
                : AcpCorePepLive.layer.pipe(Layer.provideMerge(base));

              const sessionScope = yield* Scope.make();
              yield* Effect.ensuring(
                Effect.gen(function* () {
                  const instanceId = ProviderInstanceId.make(
                    `acp-ph01-${String(bypassContainment)}`,
                  );
                  const adapter = yield* makeAcpAdapterV2({
                    instanceId,
                    clientTerminals: {},
                    selfInvocation: yield* resolveSelfInvocation(),
                    flavor: {
                      driver: ProviderDriverKind.make(
                        `acp-ph01-driver-${String(bypassContainment)}`,
                      ),
                      capabilities: AcpProviderCapabilitiesV2,
                      makeRuntime: (runtimeInput) =>
                        Effect.gen(function* () {
                          const agentSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
                          const targetChild = yield* agentSpawner.spawn(
                            ChildProcess.make("powershell.exe", [
                              "-NoProfile",
                              "-NonInteractive",
                              "-Command",
                              childSpawnScript,
                            ]),
                          );
                          spawnedParentPid = Number(targetChild.pid);
                          yield* targetChild.exitCode.pipe(
                            Effect.andThen(Deferred.succeed(parentExitedDeferred, undefined)),
                            Effect.ignore,
                            Effect.forkScoped,
                          );
                          let outBuf = "";
                          yield* targetChild.stdout.pipe(
                            Stream.decodeText(),
                            Stream.runForEach((chunk) =>
                              Effect.sync(() => {
                                outBuf += chunk;
                                const id = parseGrandchildMarker(outBuf);
                                if (id !== null) {
                                  capturedGrandchildPid = id.pid;
                                  if (!Deferred.isDoneUnsafe(grandchildReady)) {
                                    Deferred.doneUnsafe(grandchildReady, Exit.succeed(id));
                                  }
                                }
                              }),
                            ),
                            Effect.ignore,
                            Effect.forkScoped,
                          );
                          const ctx = yield* Layer.build(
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
                                Layer.succeed(
                                  ChildProcessSpawner.ChildProcessSpawner,
                                  agentSpawner,
                                ),
                              ),
                            ),
                          );
                          return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                            Effect.provide(ctx),
                          );
                        }),
                    },
                  });

                  const th = ThreadId.make(`th-acp-ph01-${String(bypassContainment)}`);
                  const sel: ModelSelection = { instanceId, model: "default" };
                  const pol = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode: "auto",
                    interactionMode: "default",
                    cwd: tmpRoot,
                    coreRuntimeGrant: {
                      grantId: "g-acp-ph01",
                      projectId: tmpRoot,
                      mediated: true,
                      allowBypassPermissions: false,
                      effectiveMode: "auto",
                    },
                  });
                  const sess = yield* adapter.openSession({
                    threadId: th,
                    providerSessionId: ProviderSessionId.make(
                      `ps-acp-ph01-${String(bypassContainment)}`,
                    ),
                    modelSelection: sel,
                    runtimePolicy: pol,
                  });
                  yield* sess.ensureThread({
                    threadId: th,
                    modelSelection: sel,
                    runtimePolicy: pol,
                  });

                  const grandchild = yield* Deferred.await(grandchildReady).pipe(
                    Effect.timeoutOption("10 seconds"),
                  );
                  expect(grandchild._tag).toBe("Some");
                  if (grandchild._tag !== "Some") return;
                  expect((yield* host.attestQuiescence([grandchild.value])).status).toBe("running");

                  if (!bypassContainment) {
                    yield* Scope.close(sessionScope, Exit.void);
                    const terminated = yield* host.awaitQuiescence([grandchild.value], {
                      timeoutMs: 3_000,
                    });
                    expect(terminated.status).toBe("terminated");
                  } else {
                    expect(spawnedParentPid).toBeDefined();
                    process.kill(spawnedParentPid!, "SIGKILL");
                    const parentExited = yield* Deferred.await(parentExitedDeferred).pipe(
                      Effect.timeoutOption("5 seconds"),
                    );
                    expect(parentExited._tag).toBe("Some");
                    const grandchildAlive = yield* host.attestQuiescence([grandchild.value]);
                    expect(grandchildAlive.status).toBe("running");
                  }
                }).pipe(
                  Effect.provideService(Scope.Scope, sessionScope),
                  Effect.provide(
                    Layer.mergeAll(
                      base,
                      IdAllocator.layer,
                      McpProviderSessions.layer,
                      TestProviderHost.layer().pipe(
                        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                      ),
                      pepLayer,
                    ),
                  ),
                ),
                Effect.sync(() => {
                  if (capturedGrandchildPid !== null && isPidAlive(capturedGrandchildPid)) {
                    try {
                      process.kill(capturedGrandchildPid, "SIGKILL");
                    } catch {
                      // Best-effort cleanup.
                    }
                  }
                }).pipe(Effect.andThen(Scope.close(sessionScope, Exit.void).pipe(Effect.ignore))),
              );
            }).pipe(Effect.provide(base));

          yield* runAcpSpawnContainmentCheck(false);
          yield* runAcpSpawnContainmentCheck(true);
        } finally {
          for (const pid of trackedGrandchildren) {
            if (isPidAlive(pid)) {
              try {
                process.kill(pid, "SIGKILL");
              } catch {
                // Already exited.
              }
            }
          }
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );
});
