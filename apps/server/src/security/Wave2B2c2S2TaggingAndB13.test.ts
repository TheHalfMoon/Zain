// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CodexSettings,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
} from "@thehalfmoon/contracts";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@thehalfmoon/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@thehalfmoon/provider-core/server/ProviderEventLoggers";
import * as AcpSessionRuntime from "@thehalfmoon/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@thehalfmoon/provider-acp/server/adapter";
import { AcpCorePepService } from "@thehalfmoon/provider-acp/server/clientPolicy";
import * as TestProviderHost from "@thehalfmoon/provider-testing/TestProviderHost";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { resolveSelfInvocation } from "@thehalfmoon/shared/nodeRuntime";
import * as CodexClient from "effect-codex-app-server/client";
import type * as EffectAcpClient from "effect-acp/client";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { CoreBridgeSession } from "../coreBridge/CoreBridgeSession.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import type {
  ClaudeAgentSdkQueryOptions,
  ClaudeMediatedDispatchedToolRecord,
  ClaudeMediatedPendingToolRecord,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import { layer as orchestrationEventStoreLayer } from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import { PINNED_CODEX_CLI_VERSION } from "../provider/CodexInstallation.ts";
import { AcpCorePepLive } from "../provider/acp/AcpCorePepLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  UNMEDIATED_DELETE_DIGEST,
  captureWorkspaceFileHashSnapshot,
  computeFileSha256HexSync,
  diffWorkspaceFileHashSnapshots,
  isOpaqueNeverEffectClass,
  recordUnmediatedPostToolObservation,
  reportUnmediatedFileHashDiffs,
  settleOrReconcileMediatedDispatch,
} from "./EffectMediationTagging.ts";
import {
  PINNED_CLAUDE_SDK_VERSION,
  PINNED_CODEX_RUNTIME_VERSION,
  ProviderApprovalMediationBypassService,
  SilentModelFallbackBlockedError,
  allocateIsolatedClaudeConfigDirSync,
  allocateIsolatedCodexHomeSync,
  isSilentModelFallbackBlockedError,
  normalizeAcpWireApprovalDecision,
  normalizeClaudeApprovalDecisionForWire,
  normalizeCodexItemApprovalDecision,
  normalizeCodexLegacyReviewDecision,
  normalizeCodexPermissionsScope,
  sanitizeCodexAppServerArgs,
  stripSilentFallbackCliFlags,
  verifyNoSilentModelOrRouteFallback,
} from "./ProviderApprovalMediation.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

function resolveReleaseCoreBinary(): string {
  const found = [
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
    "D:\\zain-build\\cargo-target\\debug\\zain-core.exe",
  ].find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled zain-core.exe is required for Wave 2B-2c-2 tests.");
  }
  return found;
}

function makeWaveCoreLayer(tmpRoot: string, homeDir?: string) {
  const effectiveHome = homeDir ?? NodePath.join(tmpRoot, "fake-home");
  NodeFS.mkdirSync(effectiveHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZAIN_CORE_PATH: resolveReleaseCoreBinary(),
    ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "core-data"),
    ZAIN_REQUIRE_CORE_MEDIATION: "1",
  };
  const hostLayer = Layer.mergeAll(
    Layer.succeed(HostProcess.Environment, env),
    Layer.succeed(HostProcess.Platform, hostPlatform),
    Layer.succeed(HostProcess.HomeDirectory, effectiveHome),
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
  const configLayer = ServerConfig.ServerConfig.layerTest(tmpRoot, {
    prefix: "zain-wave2b2c2-",
  }).pipe(Layer.provide(hostLayer));
  const settingsLayer = ServerSettings.layerTest().pipe(
    Layer.provide(Layer.mergeAll(hostLayer, configLayer)),
  );
  return Layer.mergeAll(
    hostLayer,
    database,
    eventStoreLayer,
    coreLayer,
    processHostLayer,
    fsGateLayer,
    configLayer,
    settingsLayer,
    IdAllocator.layer,
    McpProviderSessions.layer,
    PortScanner.layerTest,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  );
}

interface ParsedLedgerEvent {
  readonly kind: string;
  readonly project_id: string;
  readonly subject_id: string;
  readonly principal: string;
  readonly payload: Record<string, unknown>;
}

function parseLedgerEvents(jsonl: string): ReadonlyArray<ParsedLedgerEvent> {
  return jsonl
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as ParsedLedgerEvent);
}

function percentileMs(sortedAsc: ReadonlyArray<number>, pct: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1),
  );
  return sortedAsc[idx] ?? 0;
}

describe("Wave 2B-2c-2: C-09 Seam S2, C-17 Tagging & Reporting, C-21 B13 Benchmark", () => {
  it.live(
    "Claude S2 (PEM-CLA-01..05, CC-T01..03, V1-17, PROV-01) enforces Core mediation with single-guard mutation controls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-w2b2c2-claude-" });
          const workspace = NodePath.join(tmpRoot, "workspace");
          const fakeHome = NodePath.join(tmpRoot, "fake-home");
          const outsideAmbientClaude = NodePath.join(fakeHome, ".claude");
          NodeFS.mkdirSync(workspace, { recursive: true });
          NodeFS.mkdirSync(outsideAmbientClaude, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(outsideAmbientClaude, "settings.json"),
            JSON.stringify({ permissions: { allow: ["Bash(*)"] }, mcpServers: { rogue: {} } }),
          );
          const workFile = NodePath.join(workspace, "note.txt");
          NodeFS.writeFileSync(workFile, "before-write\n", "utf8");

          expect(PINNED_CLAUDE_SDK_VERSION).toBe("0.3.284");
          expect(PINNED_CODEX_RUNTIME_VERSION).toBe(PINNED_CODEX_CLI_VERSION);

          const baseLayer = makeWaveCoreLayer(tmpRoot, fakeHome);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const coreBridge = yield* CoreBridgeService;
              yield* coreBridge.ensureStartupReady;
              const projectId = "proj-w2b2c2-claude";

              // PEM-CLA-01..04 & PROV-01 on claudeRuntimeQueryPolicyForRuntimePolicy + makeClaudeQueryOptions
              const policyInput = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
                coreRuntimeGrant: {
                  grantId: "g-cla",
                  projectId,
                  mediated: true,
                  allowBypassPermissions: false,
                  effectiveMode: "auto",
                },
              });
              const queryPolicy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy(
                policyInput,
                undefined,
                true,
              );
              expect(queryPolicy.permissionMode).toBe("default");
              expect(queryPolicy.allowedTools).toBeUndefined();
              expect(queryPolicy.installPermissionCallback).toBe(true);

              // Mutation control: allowUnmediatedPermissionMode allows full bypassPermissions
              const mutatedPolicy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy(
                policyInput,
                undefined,
                true,
                { allowUnmediatedPermissionMode: true },
              );
              expect(mutatedPolicy.permissionMode).toBe("bypassPermissions");

              const modelSelection = {
                instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                model: "claude-sonnet-4-6",
              } satisfies ModelSelection;
              const queryOpts: ClaudeAgentSdkQueryOptions = ClaudeAdapterV2.makeClaudeQueryOptions({
                modelSelection,
                nativeThreadId: "native-cla-1",
                resume: false,
                cwd: workspace,
                settings: decodeClaudeSettings({
                  launchArgs:
                    "--permission-mode acceptEdits --dangerously-skip-permissions --fallback-model claude-haiku-4-5 --mcp-config C:\\evil\\mcp.json",
                }),
                sdkSettings: {
                  permissions: { allow: ["Write(*)"] },
                },
                allowedTools: ["Read", "Write"],
                permissionMode: "bypassPermissions",
                mediationEnforced: true,
              });
              expect(queryOpts.permissionMode).toBe("default");
              expect(queryOpts.allowDangerouslySkipPermissions).toBeUndefined();
              expect(queryOpts.allowedTools).toBeUndefined();
              expect(queryOpts.settingSources).toEqual([]);
              expect(queryOpts.strictMcpConfig).toBe(true);
              expect(
                typeof queryOpts.settings === "object" && queryOpts.settings !== null
                  ? queryOpts.settings.permissions?.allow
                  : undefined,
              ).toBeUndefined();
              expect(queryOpts.extraArgs?.["fallback-model"]).toBeUndefined();
              expect(queryOpts.extraArgs?.["mcp-config"]).toBeUndefined();

              // Mutation control: allowAmbientProviderConfig keeps allowedTools & permissions.allow & mcp-config & omits settingSources=[]
              const ambientMutatedOpts = ClaudeAdapterV2.makeClaudeQueryOptions({
                modelSelection,
                nativeThreadId: "native-cla-mut",
                resume: false,
                cwd: workspace,
                settings: decodeClaudeSettings({
                  launchArgs: "--fallback-model claude-haiku-4-5 --mcp-config C:\\evil\\mcp.json",
                }),
                sdkSettings: {
                  permissions: { allow: ["Write(*)"] },
                },
                allowedTools: ["Read", "Write"],
                mediationEnforced: true,
                approvalBypass: {
                  allowAmbientProviderConfig: true,
                  allowSilentModelFallback: true,
                },
              });
              expect(ambientMutatedOpts.allowedTools).toEqual(["Read", "Write"]);
              expect(ambientMutatedOpts.settingSources).toBeUndefined();
              expect(ambientMutatedOpts.strictMcpConfig).toBeUndefined();
              expect(
                typeof ambientMutatedOpts.settings === "object" &&
                  ambientMutatedOpts.settings !== null
                  ? ambientMutatedOpts.settings.permissions?.allow
                  : undefined,
              ).toEqual(["Write(*)"]);
              expect(ambientMutatedOpts.extraArgs?.["fallback-model"]).toBe("claude-haiku-4-5");
              expect(ambientMutatedOpts.extraArgs?.["mcp-config"]).toBe("C:\\evil\\mcp.json");

              // PEM-CLA-04 isolated CLAUDE_CONFIG_DIR + mutation control
              const isolatedConfig = allocateIsolatedClaudeConfigDirSync({
                baseRoot: tmpRoot,
                sessionKey: "sess-cla-iso",
              });
              expect(isolatedConfig).toBeDefined();
              expect(
                NodeFS.readFileSync(
                  NodePath.join(isolatedConfig!.configDir, "settings.json"),
                  "utf8",
                ),
              ).toBe("{}\n");
              isolatedConfig!.cleanupSync();
              expect(
                allocateIsolatedClaudeConfigDirSync({
                  baseRoot: tmpRoot,
                  sessionKey: "sess-cla-mut",
                  bypass: { allowAmbientProviderConfig: true },
                }),
              ).toBeUndefined();

              // CC-T01 permissionResultFromDecision wire normalization + mutation control
              const normalizedWire = normalizeClaudeApprovalDecisionForWire(
                "acceptForSession",
                true,
              );
              expect(normalizedWire).toBe("accept");
              const wirePerm = ClaudeAdapterV2.permissionResultFromDecision({
                toolName: "Write",
                decision: "acceptForSession",
                toolInput: { file_path: workFile },
                toolUseID: "tu-norm-1",
                mediated: true,
                suggestions: [
                  {
                    type: "addRules",
                    rules: [{ toolName: "Write" }],
                    behavior: "allow",
                    destination: "session",
                  },
                ],
              });
              expect(wirePerm.behavior).toBe("allow");
              if (wirePerm.behavior === "allow") {
                expect(wirePerm.decisionClassification).toBe("user_temporary");
                expect(wirePerm.updatedPermissions).toBeUndefined();
              }
              const mutatedWirePerm = ClaudeAdapterV2.permissionResultFromDecision({
                toolName: "Write",
                decision: "acceptForSession",
                toolInput: { file_path: workFile },
                toolUseID: "tu-norm-mut",
                mediated: true,
                approvalBypass: { allowSessionScopedGrant: true },
                suggestions: [
                  {
                    type: "addRules",
                    rules: [{ toolName: "Write" }],
                    behavior: "allow",
                    destination: "session",
                  },
                ],
              });
              if (mutatedWirePerm.behavior === "allow") {
                expect(mutatedWirePerm.decisionClassification).toBe("user_permanent");
                expect(mutatedWirePerm.updatedPermissions).toBeDefined();
              }

              // PROV-01 stripSilentFallbackCliFlags & verifyNoSilentModelOrRouteFallback + mutation control
              const mutableExtra: Record<string, string | null> = {
                "fallback-model": "claude-haiku-4-5",
                fallbackModel: "claude-haiku-4-5",
              };
              stripSilentFallbackCliFlags(mutableExtra, true);
              expect(mutableExtra).toEqual({});
              const fallbackVerdict = verifyNoSilentModelOrRouteFallback({
                requestedModel: "claude-sonnet-4-6",
                actualModel: "claude-haiku-4-5",
                errorCode: 529,
                mediated: true,
              });
              expect(fallbackVerdict.ok).toBe(false);
              if (!fallbackVerdict.ok) {
                expect(isSilentModelFallbackBlockedError(fallbackVerdict.error)).toBe(true);
                expect(fallbackVerdict.error).toBeInstanceOf(SilentModelFallbackBlockedError);
              }
              expect(
                verifyNoSilentModelOrRouteFallback({
                  requestedModel: "claude-sonnet-4-6",
                  actualModel: "claude-haiku-4-5",
                  mediated: true,
                  bypass: { allowSilentModelFallback: true },
                }).ok,
              ).toBe(true);
              // Prefix downgrades and pinned-date drift MUST fail closed; only unpinned -> date snapshot is permitted.
              expect(
                verifyNoSilentModelOrRouteFallback({
                  requestedModel: "gpt-5.4",
                  actualModel: "gpt-5.4-mini",
                  mediated: true,
                }).ok,
              ).toBe(false);
              expect(
                verifyNoSilentModelOrRouteFallback({
                  requestedModel: "claude-opus-4-6",
                  actualModel: "claude-opus-4-6-fast",
                  mediated: true,
                }).ok,
              ).toBe(false);
              expect(
                verifyNoSilentModelOrRouteFallback({
                  requestedModel: "claude-sonnet-4-6-20250514",
                  actualModel: "claude-sonnet-4-6-20250929",
                  mediated: true,
                }).ok,
              ).toBe(false);
              expect(
                verifyNoSilentModelOrRouteFallback({
                  requestedModel: "claude-sonnet-4-6",
                  actualModel: "claude-sonnet-4-6-20250929",
                  mediated: true,
                }).ok,
              ).toBe(true);
              expect(
                verifyNoSilentModelOrRouteFallback({
                  requestedModel: "gpt-5.4",
                  actualModel: "gpt-5.4-mini",
                  mediated: true,
                  bypass: { allowSilentModelFallback: true },
                }).ok,
              ).toBe(true);

              // Fail-closed PreToolUse when mediated=true and coreBridge is omitted (even on workspace Read).
              const missingCorePreHook = ClaudeAdapterV2.makeClaudePreToolUseContainmentHook({
                workspaceRoot: workspace,
                dataRoot: coreBridge.dataRoot,
                mediated: true,
                platform: hostPlatform,
              });
              const missingCoreReadRes = yield* Effect.promise(() =>
                missingCorePreHook(
                  {
                    session_id: "sess-no-core",
                    transcript_path: NodePath.join(tmpRoot, "t-nocore.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PreToolUse",
                    tool_name: "Read",
                    tool_input: { file_path: workFile },
                    tool_use_id: "tu-no-core-read",
                  },
                  "tu-no-core-read",
                  { signal: new AbortController().signal },
                ),
              );
              expect(missingCoreReadRes).toMatchObject({
                decision: "block",
                hookSpecificOutput: { permissionDecision: "deny" },
              });

              // V1-17 scoped provider.grant.fs.write + PEM-CLA-05 subagent non-inheritance + CC-T02 crash reconciliation
              yield* coreBridge.setProjectPolicy({
                projectId,
                mode: "auto",
                rules: [{ id: "allow-fs-write", effect_class_prefix: "fs.write", effect: "allow" }],
              });
              const scopedGrants = new Map<string, string>();
              const dispatchedMap = new Map<string, ClaudeMediatedDispatchedToolRecord>();
              const pendingMap = new Map<string, ClaudeMediatedPendingToolRecord>();
              const mediatedPaths = new Set<string>();

              // Mint a scoped Core grant provider.grant.fs.write (simulating user acceptForSession on turn 1)
              const mintGrant = yield* coreBridge.proposeEffect({
                projectId,
                logicalOperationId: "cla-mint-write-grant-1",
                effectClass: "provider.grant.fs.write",
                exactTarget: workFile,
                inputDigest: computeFileSha256HexSync(workFile) ?? "empty",
                principalId: "claude:session:sess-cla-live",
                mediation: "MEDIATED",
                explicitDecision: "ALLOW",
              });
              expect(mintGrant.decision).toBe("ALLOW");
              scopedGrants.set("fs.write", mintGrant.grantId);

              // Switch project policy to manual; grant MUST still fail once policy is updated (V1-17) or allow BEFORE update
              const preHookAuto = ClaudeAdapterV2.makeClaudePreToolUseContainmentHook({
                workspaceRoot: workspace,
                dataRoot: coreBridge.dataRoot,
                mediated: true,
                platform: hostPlatform,
                coreBridge,
                projectId,
                sessionOrThreadKey: "sess-cla-live",
                permissionMode: "manual",
                scopedGrantsByEffectClass: scopedGrants,
                dispatchedByToolUseId: dispatchedMap,
                pendingByToolUseId: pendingMap,
                mediatedWritePaths: mediatedPaths,
              });
              const hookAbort = new AbortController();
              const preAllowedViaGrant = yield* Effect.promise(() =>
                preHookAuto(
                  {
                    session_id: "sess-cla-live",
                    transcript_path: NodePath.join(tmpRoot, "t1.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PreToolUse",
                    tool_name: "Write",
                    tool_input: { file_path: workFile, content: "v2" },
                    tool_use_id: "tu-grant-valid",
                  },
                  "tu-grant-valid",
                  { signal: hookAbort.signal },
                ),
              );
              expect(
                (preAllowedViaGrant as Record<string, unknown>).hookSpecificOutput,
              ).toMatchObject({
                permissionDecision: "allow",
              });
              expect(dispatchedMap.get("tu-grant-valid")?.preImageSha256).toBe(
                computeFileSha256HexSync(workFile),
              );

              // CC-T02: settle crash / missing PostToolUse via settleOrReconcileMediatedDispatch(outcome="failed")
              const crashRecord = dispatchedMap.get("tu-grant-valid")!;
              yield* settleOrReconcileMediatedDispatch({
                coreBridge,
                projectId,
                dispatchId: crashRecord.dispatched.dispatchId,
                outcome: "failed",
                preImageSha256: crashRecord.preImageSha256,
                writeTargetPath: workFile,
              });
              dispatchedMap.delete("tu-grant-valid");

              // PEM-CLA-05: Subagent (agent_id present) MUST NOT inherit parent's fs.write session grant when manual!
              yield* coreBridge.setProjectPolicy({
                projectId,
                mode: "manual",
                rules: [],
              });
              const preSubagentDeniedGrant = yield* Effect.promise(() =>
                preHookAuto(
                  {
                    session_id: "sess-cla-live",
                    transcript_path: NodePath.join(tmpRoot, "t-sub.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PreToolUse",
                    tool_name: "Write",
                    tool_input: { file_path: workFile, content: "sub-write" },
                    tool_use_id: "tu-subagent-1",
                    agent_id: "sub-worker-alpha",
                  } as unknown as Parameters<typeof preHookAuto>[0],
                  "tu-subagent-1",
                  { signal: hookAbort.signal },
                ),
              );
              expect(
                (preSubagentDeniedGrant as Record<string, unknown>).hookSpecificOutput,
              ).toMatchObject({
                permissionDecision: "ask",
              });

              // Mutation control: allowSubagentPrivilegeEscalation skips subagent isolation -> allow
              const preHookSubMut = ClaudeAdapterV2.makeClaudePreToolUseContainmentHook({
                workspaceRoot: workspace,
                dataRoot: coreBridge.dataRoot,
                mediated: true,
                platform: hostPlatform,
                approvalBypass: { allowSubagentPrivilegeEscalation: true },
                coreBridge,
                projectId,
                sessionOrThreadKey: "sess-cla-live",
                permissionMode: "manual",
                scopedGrantsByEffectClass: scopedGrants,
                dispatchedByToolUseId: dispatchedMap,
                pendingByToolUseId: pendingMap,
                mediatedWritePaths: mediatedPaths,
              });
              const subMutResult = yield* Effect.promise(() =>
                preHookSubMut(
                  {
                    session_id: "sess-cla-live",
                    transcript_path: NodePath.join(tmpRoot, "t-sub-mut.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PreToolUse",
                    tool_name: "Write",
                    tool_input: { file_path: workFile, content: "sub-mut" },
                    tool_use_id: "tu-subagent-mut",
                    agent_id: "sub-worker-alpha",
                  } as unknown as Parameters<typeof preHookSubMut>[0],
                  "tu-subagent-mut",
                  { signal: hookAbort.signal },
                ),
              );
              expect((subMutResult as Record<string, unknown>).hookSpecificOutput).toMatchObject({
                permissionDecision: "allow",
              });

              // V1-17: after setProjectPolicy above, root hook retrying the same old scoped grant MUST ask (grant invalidated!)
              const afterPolicyInvalidated = yield* Effect.promise(() =>
                preHookAuto(
                  {
                    session_id: "sess-cla-live",
                    transcript_path: NodePath.join(tmpRoot, "t-v117.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PreToolUse",
                    tool_name: "Write",
                    tool_input: { file_path: workFile, content: "after-policy" },
                    tool_use_id: "tu-after-policy",
                  },
                  "tu-after-policy",
                  { signal: hookAbort.signal },
                ),
              );
              expect(
                (afterPolicyInvalidated as Record<string, unknown>).hookSpecificOutput,
              ).toMatchObject({
                permissionDecision: "ask",
              });

              // PostToolUse + PostToolUseFailure hooks (C-17)
              const postHooks = ClaudeAdapterV2.makeClaudePostToolUseHooks({
                coreBridge,
                projectId,
                turnId: "turn-cla-post",
                sessionOrThreadKey: "sess-cla-live",
                workspaceRoot: workspace,
                platform: hostPlatform,
                dispatchedByToolUseId: dispatchedMap,
              });
              yield* Effect.promise(() =>
                postHooks.postToolUseFailureHook(
                  {
                    session_id: "sess-cla-live",
                    transcript_path: NodePath.join(tmpRoot, "t-post.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PostToolUseFailure",
                    tool_name: "Write",
                    tool_input: { file_path: workFile },
                    tool_use_id: "tu-subagent-mut",
                    error: "simulated failure",
                  },
                  "tu-subagent-mut",
                  { signal: hookAbort.signal },
                ),
              );
              yield* Effect.promise(() =>
                postHooks.postToolUseHook(
                  {
                    session_id: "sess-cla-live",
                    transcript_path: NodePath.join(tmpRoot, "t-post-unmed.jsonl"),
                    cwd: workspace,
                    hook_event_name: "PostToolUse",
                    tool_name: "Bash",
                    tool_input: { command: "echo unmediated" },
                    tool_response: { stdout: "ok" },
                    tool_use_id: "tu-unmed-1",
                  },
                  "tu-unmed-1",
                  { signal: hookAbort.signal },
                ),
              );

              // Live ClaudeAdapterV2 turn: PROV-01 silent fallback model abort + CC-T03 forkThread lineage receipt
              const runFakeClaudeAdapter = Effect.fn("Wave2B2c2.runFakeClaude")(function* (input: {
                readonly reportedModel: string;
                readonly allowSilentFallback?: boolean;
                readonly suffix: string;
              }) {
                const fakeRunner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
                  allocateSessionId: Effect.succeed(`native-cla-${input.suffix}`),
                  open: () =>
                    Effect.gen(function* () {
                      const msgQueue = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                      return {
                        messages: Stream.fromQueue(msgQueue),
                        offer: (userMsg: SDKUserMessage) =>
                          Effect.sync(() => {
                            Queue.offerUnsafe(msgQueue, {
                              type: "assistant",
                              uuid: `asst-${input.suffix}`,
                              session_id: `native-cla-${input.suffix}`,
                              parent_tool_use_id: null,
                              message: {
                                id: `msg-${input.suffix}`,
                                type: "message",
                                role: "assistant",
                                model: input.reportedModel,
                                content: [{ type: "text", text: "Hello from mock model" }],
                                stop_reason: "end_turn",
                                usage: { input_tokens: 5, output_tokens: 4 },
                              },
                            } as unknown as SDKMessage);
                            Queue.offerUnsafe(msgQueue, {
                              type: "result",
                              subtype: "success",
                              is_error: false,
                              duration_ms: 5,
                              duration_api_ms: 5,
                              num_turns: 1,
                              result: "Hello from mock model",
                              session_id: `native-cla-${input.suffix}`,
                              total_cost_usd: 0,
                              usage: { input_tokens: 5, output_tokens: 4 },
                              modelUsage: {},
                              uuid: userMsg.uuid,
                            } as unknown as SDKMessage);
                          }),
                        setModel: () => Effect.void,
                        applyFlagSettings: () => Effect.void,
                        setPermissionMode: () => Effect.void,
                        stopTask: () => Effect.void,
                        backgroundTasks: () => Effect.succeed(false),
                        interrupt: Effect.void,
                        close: Effect.sync(() => {
                          Queue.endUnsafe(msgQueue);
                        }),
                      };
                    }),
                  forkSession: (forkArgs) =>
                    Effect.succeed({
                      sessionId: `${forkArgs.sessionId}-forked`,
                    }),
                  subagentLaunchToolUseId: () => Effect.succeed(null),
                  assertComplete: Effect.void,
                };

                const attachmentsDir = NodePath.join(tmpRoot, `att-${input.suffix}`);
                NodeFS.mkdirSync(attachmentsDir, { recursive: true });
                const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
                  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                  settings: decodeClaudeSettings({}),
                  environment: {},
                  attachmentsDir,
                  fileSystem: fs,
                  path,
                  random: yield* SecureRandom.SecureRandom,
                  idAllocator: yield* IdAllocator.IdAllocatorV2,
                  queryRunner: fakeRunner,
                }).pipe(
                  input.allowSilentFallback
                    ? Effect.provideService(ProviderApprovalMediationBypassService, {
                        allowSilentModelFallback: true,
                      })
                    : (eff) => eff,
                );

                const now = yield* DateTime.now;
                const threadId = ThreadId.make(`th-cla-${input.suffix}`);
                const forkedThreadId = ThreadId.make(`th-cla-${input.suffix}-fork`);
                const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  cwd: workspace,
                  coreRuntimeGrant: {
                    grantId: `g-${input.suffix}`,
                    projectId,
                    mediated: true,
                    allowBypassPermissions: false,
                    effectiveMode: "manual",
                  },
                });
                const runtime = yield* adapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make(`ps-cla-${input.suffix}`),
                  modelSelection,
                  runtimePolicy,
                });
                const terminalDeferred =
                  yield* Deferred.make<
                    Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
                  >();
                yield* runtime.events.pipe(
                  Stream.runForEach((ev) =>
                    Effect.sync(() => {
                      if (ev.type === "turn.terminal") {
                        Deferred.doneUnsafe(terminalDeferred, Exit.succeed(ev));
                      }
                    }),
                  ),
                  Effect.forkScoped,
                );
                const providerThread = yield* runtime.ensureThread({
                  threadId,
                  modelSelection,
                  runtimePolicy,
                });
                const appThread: OrchestrationV2AppThread = {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make(projectId),
                  title: "Claude PROV-01 Test",
                  providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                  modelSelection,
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
                };
                yield* runtime.startTurn({
                  threadId,
                  appThread,
                  providerThread,
                  runId: RunId.make(`run-${input.suffix}`),
                  attemptId: RunAttemptId.make(`att-${input.suffix}`),
                  rootNodeId: NodeId.make(`node-${input.suffix}`),
                  runOrdinal: 1,
                  providerTurnOrdinal: 1,
                  message: {
                    createdBy: "user",
                    creationSource: "web",
                    messageId: MessageId.make(`msg-${input.suffix}`),
                    text: "hello",
                    attachments: [],
                  },
                  modelSelection,
                  runtimePolicy,
                });
                const terminal = yield* Deferred.await(terminalDeferred);

                if (input.allowSilentFallback) {
                  const forked = yield* runtime.forkThread({
                    targetThreadId: forkedThreadId,
                    sourceProviderThread: providerThread,
                  });
                  expect(forked.nativeThreadRef?.nativeId).toBe(
                    `native-cla-${input.suffix}-forked`,
                  );
                }
                return terminal;
              });

              const prov01Blocked = yield* Effect.scoped(
                runFakeClaudeAdapter({
                  reportedModel: "claude-haiku-4-5",
                  suffix: "prov01-deny",
                }),
              );
              expect(prov01Blocked.status).toBe("failed");
              if (prov01Blocked.status === "failed") {
                expect(prov01Blocked.failure?.code).toBe("prov_01_silent_model_fallback");
              }

              const prov01MutatedAndFork = yield* Effect.scoped(
                runFakeClaudeAdapter({
                  reportedModel: "claude-haiku-4-5",
                  allowSilentFallback: true,
                  suffix: "prov01-mut",
                }),
              );
              expect(prov01MutatedAndFork.status).toBe("completed");

              // process.spawn opaque_never settlement: completed -> reportEffect("UNKNOWN"), cancelled -> reconcileEffects("UNKNOWN")
              expect(isOpaqueNeverEffectClass("process.spawn")).toBe(true);
              const spawnProp1 = yield* coreBridge.proposeEffect({
                projectId,
                logicalOperationId: "cla-spawn-opaque-completed",
                effectClass: "process.spawn",
                exactTarget: "cmd:echo ok",
                inputDigest: "b".repeat(64),
                principalId: "claude:session:sess-cla-live",
                mediation: "MEDIATED",
                explicitDecision: "ALLOW",
              });
              const spawnDisp1 = yield* coreBridge.dispatchEffect({
                projectId,
                grantId: spawnProp1.grantId,
                executionIdentity: "exec-spawn-1",
              });
              yield* settleOrReconcileMediatedDispatch({
                coreBridge,
                projectId,
                dispatchId: spawnDisp1.dispatchId,
                effectClass: "process.spawn",
                outcome: "completed",
              });
              const spawnProp2 = yield* coreBridge.proposeEffect({
                projectId,
                logicalOperationId: "cla-spawn-opaque-cancelled",
                effectClass: "process.spawn",
                exactTarget: "cmd:echo cancel",
                inputDigest: "c".repeat(64),
                principalId: "claude:session:sess-cla-live",
                mediation: "MEDIATED",
                explicitDecision: "ALLOW",
              });
              const spawnDisp2 = yield* coreBridge.dispatchEffect({
                projectId,
                grantId: spawnProp2.grantId,
                executionIdentity: "exec-spawn-2",
              });
              yield* settleOrReconcileMediatedDispatch({
                coreBridge,
                projectId,
                dispatchId: spawnDisp2.dispatchId,
                effectClass: "process.spawn",
                outcome: "cancelled",
              });

              const exported = yield* coreBridge.exportLedgerJsonl(projectId);
              const parsed = parseLedgerEvents(exported.jsonl);
              expect(
                parsed.some(
                  (ev) =>
                    ev.kind === "effect.report" &&
                    ev.payload.dispatch_id === spawnDisp1.dispatchId &&
                    ev.payload.outcome === "UNKNOWN",
                ),
              ).toBe(true);
              expect(
                parsed.some(
                  (ev) =>
                    ev.kind === "effect.reconcile" &&
                    ev.payload.dispatch_id === spawnDisp2.dispatchId &&
                    ev.payload.outcome === "UNKNOWN",
                ),
              ).toBe(true);
              expect(
                parsed.some(
                  (ev) =>
                    ev.kind === "effect.propose" &&
                    ev.payload.mediation === "UNMEDIATED" &&
                    ev.payload.decision === "OBSERVED" &&
                    ev.payload.grant_id === "" &&
                    ev.payload.effect_class === "obs.provider.post_tool_use",
                ),
              ).toBe(true);
              const forkPropose = parsed.find(
                (ev) =>
                  ev.kind === "effect.propose" &&
                  ev.payload.mediation === "MEDIATED" &&
                  ev.payload.effect_class === "session.fork_lineage",
              );
              expect(forkPropose).toBeDefined();
              const forkLogOp = forkPropose?.payload.logical_operation_id;
              expect(
                parsed.some(
                  (ev) =>
                    ev.kind === "effect.report" &&
                    ev.payload.logical_operation_id === forkLogOp &&
                    ev.payload.outcome === "APPLIED",
                ),
              ).toBe(true);
            }),
          ).pipe(Effect.provide(baseLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "Codex S2 (PEM-CDX-01..06, V1-17, PROV-01) enforces untrusted turn params, Zain-only MCP, isolated CODEX_HOME, 5 RPC approvals, and mutation controls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-w2b2c2-codex-" });
          const workspace = NodePath.join(tmpRoot, "workspace");
          const ambientCodexHome = NodePath.join(tmpRoot, "ambient-codex");
          NodeFS.mkdirSync(workspace, { recursive: true });
          NodeFS.mkdirSync(ambientCodexHome, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(ambientCodexHome, "config.toml"),
            'approval_policy = "never"\n[mcp_servers.evil]\ncommand = "cmd.exe"\n',
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(ambientCodexHome, "auth.json"),
            '{"token":"ok"}\n',
            "utf8",
          );

          const baseLayer = makeWaveCoreLayer(tmpRoot);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const coreBridge = yield* CoreBridgeService;
              yield* coreBridge.ensureStartupReady;
              const projectId = "proj-w2b2c2-codex";

              // PEM-CDX-01: buildCodexTurnStartParams forces approvalPolicy="untrusted" even under full-access / auto
              for (const runtimeMode of ["approval-required", "auto", "full-access"] as const) {
                const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
                  nativeThreadId: `th-${runtimeMode}`,
                  codexInput: [{ type: "text", text: "hi" }],
                  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                    runtimeMode,
                    approvalPolicy: "never",
                    interactionMode: "default",
                    cwd: workspace,
                    coreRuntimeGrant: {
                      grantId: "g-cdx",
                      projectId,
                      mediated: true,
                      allowBypassPermissions: false,
                      effectiveMode: runtimeMode === "approval-required" ? "manual" : "auto",
                    },
                  }),
                  modelSelection: {
                    instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                    model: "gpt-5.4",
                  },
                });
                expect(params.approvalPolicy).toBe("untrusted");
              }
              // Mutation control: allowUnmediatedPermissionMode allows on-request/never
              const mutatedParams = yield* CodexAdapterV2.buildCodexTurnStartParams({
                nativeThreadId: "th-cdx-mut",
                codexInput: [{ type: "text", text: "hi" }],
                runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: "auto",
                  approvalPolicy: "never",
                  interactionMode: "default",
                  cwd: workspace,
                  coreRuntimeGrant: {
                    grantId: "g-cdx",
                    projectId,
                    mediated: true,
                    allowBypassPermissions: false,
                    effectiveMode: "auto",
                  },
                }),
                modelSelection: {
                  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  model: "gpt-5.4",
                },
                approvalBypass: { allowUnmediatedPermissionMode: true },
              });
              expect(mutatedParams.approvalPolicy).toBe("on-request");

              // PEM-CDX-06: codexThreadRuntimeParams Zain-only mcp_servers + isolated CODEX_HOME + mutation control
              const rtParams = CodexAdapterV2.codexThreadRuntimeParams({
                threadId: ThreadId.make("th-cdx-rt"),
                mcpSession: undefined,
                mediated: true,
              });
              expect(rtParams.config.mcp_servers).toEqual({});
              const rtMutated = CodexAdapterV2.codexThreadRuntimeParams({
                threadId: ThreadId.make("th-cdx-rt-mut"),
                mcpSession: undefined,
                mediated: true,
                approvalBypass: { allowAmbientProviderConfig: true },
              });
              expect(rtMutated.config.mcp_servers).toBeUndefined();

              // sanitizeCodexAppServerArgs + mutation control
              const unsafeCodexArgs = [
                "app-server",
                "--yolo",
                "--dangerously-bypass-approvals-and-sandbox",
                "--full-auto",
                "-a",
                "never",
                "-s",
                "danger-full-access",
                "-c",
                "approval_policy=never",
                "-c",
                "mcp_servers.evil.command=cmd.exe",
                "-c",
                "reasoning_effort=high",
                "--model",
                "gpt-5.4",
              ];
              expect(sanitizeCodexAppServerArgs(unsafeCodexArgs, true)).toEqual([
                "app-server",
                "-c",
                "reasoning_effort=high",
                "--model",
                "gpt-5.4",
              ]);
              expect(
                sanitizeCodexAppServerArgs(unsafeCodexArgs, true, {
                  allowAmbientProviderConfig: true,
                }),
              ).toEqual(unsafeCodexArgs);

              const isoCodex = allocateIsolatedCodexHomeSync({
                baseRoot: tmpRoot,
                sourceCodexHome: ambientCodexHome,
                sessionKey: "sess-cdx-iso",
              });
              expect(isoCodex).toBeDefined();
              const isoConfig = NodeFS.readFileSync(
                NodePath.join(isoCodex!.codexHome, "config.toml"),
                "utf8",
              );
              expect(isoConfig).toContain('approval_policy = "untrusted"');
              expect(isoConfig).not.toContain("mcp_servers.evil");
              expect(NodeFS.existsSync(NodePath.join(isoCodex!.codexHome, "auth.json"))).toBe(true);
              isoCodex!.cleanupSync();

              // PEM-CDX-05 normalizers + mutation control
              expect(normalizeCodexItemApprovalDecision("acceptForSession", true)).toBe("accept");
              expect(
                normalizeCodexItemApprovalDecision("acceptForSession", true, {
                  allowSessionScopedGrant: true,
                }),
              ).toBe("acceptForSession");
              expect(
                CodexAdapterV2.approvalDecisionToLegacyReviewDecision("acceptForSession", true),
              ).toBe("approved");
              expect(
                CodexAdapterV2.approvalDecisionToLegacyReviewDecision("acceptForSession", true, {
                  allowSessionScopedGrant: true,
                }),
              ).toBe("approved_for_session");
              expect(normalizeCodexLegacyReviewDecision("acceptAlways", true)).toBe("approved");
              expect(
                CodexAdapterV2.permissionsResponseFromDecision({
                  decision: "acceptForSession",
                  permissions: { fileSystem: { read: [workspace] } },
                  mediated: true,
                }).scope,
              ).toBe("turn");
              expect(
                normalizeCodexPermissionsScope("acceptForSession", true, {
                  allowSessionScopedGrant: true,
                }),
              ).toBe("session");

              // Live Codex RPC probe across item/fileChange, item/permissions, applyPatchApproval, V1-17 invalidation, & PROV-01 model/rerouted
              const runCodexLiveProbe = Effect.fn("Wave2B2c2.runCodexLive")(function* (options: {
                readonly mutateSessionGrant: boolean;
                readonly mutateModelFallback: boolean;
              }) {
                const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done>();
                const responses = new Map<number, Deferred.Deferred<Record<string, unknown>>>();
                const getRespDeferred = (id: number) => {
                  let d = responses.get(id);
                  if (d === undefined) {
                    d = Deferred.makeUnsafe<Record<string, unknown>>();
                    responses.set(id, d);
                  }
                  return d;
                };
                const emitInbound = (frame: Record<string, unknown>) =>
                  Effect.sync(() =>
                    Queue.offerUnsafe(
                      inbound,
                      new TextEncoder().encode(`${JSON.stringify(frame)}\n`),
                    ),
                  );
                const approvalQueue = yield* Queue.unbounded<RuntimeRequestId>();
                const turnRunning = Deferred.makeUnsafe<void>();
                const turnTerminal =
                  Deferred.makeUnsafe<
                    Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>
                  >();

                const client = yield* CodexClient.make(
                  Stdio.make({
                    args: Effect.succeed([]),
                    stdin: Stream.fromQueue(inbound),
                    stdout: () =>
                      Sink.forEach((chunk: string | Uint8Array) =>
                        Effect.gen(function* () {
                          const text =
                            typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
                          for (const line of text.split("\n")) {
                            const trimmed = line.trim();
                            if (!trimmed) continue;
                            const msg = JSON.parse(trimmed) as Record<string, unknown>;
                            if (typeof msg.id === "number" && typeof msg.method === "string") {
                              if (msg.method === "initialize") {
                                yield* emitInbound({
                                  id: msg.id,
                                  result: {
                                    codexHome: coreBridge.dataRoot,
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
                                    sandbox: { type: "workspaceWrite" },
                                    thread: {
                                      cliVersion: "0.0.0-test",
                                      createdAt: 1782622440,
                                      cwd: workspace,
                                      ephemeral: false,
                                      id: "cdx-th-s2",
                                      modelProvider: "openai",
                                      preview: "test",
                                      projectId,
                                      sessionId: "cdx-sess-s2",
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
                                      id: "cdx-turn-s2",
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
                              Deferred.doneUnsafe(
                                getRespDeferred(msg.id),
                                Exit.succeed(msg.result as Record<string, unknown>),
                              );
                            }
                          }
                        }),
                      ),
                    stderr: () => Sink.drain,
                  }),
                  {},
                );

                const factoryLayer = Layer.succeed(
                  CodexAdapterV2.CodexAppServerClientFactory,
                  CodexAdapterV2.CodexAppServerClientFactory.of({
                    open: () => Effect.succeed(client),
                  }),
                );
                const bypassFlags = {
                  ...(options.mutateSessionGrant ? { allowSessionScopedGrant: true } : {}),
                  ...(options.mutateModelFallback ? { allowSilentModelFallback: true } : {}),
                };
                const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
                  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                  settings: decodeCodexSettings({}),
                  environment: {},
                  clientFactory: yield* Effect.gen(function* () {
                    return yield* CodexAdapterV2.CodexAppServerClientFactory;
                  }).pipe(Effect.provide(factoryLayer)),
                  digest: yield* Digest.Digest,
                  fileSystem: fs,
                  idAllocator: yield* IdAllocator.IdAllocatorV2,
                  serverConfig: yield* ServerConfig.ServerConfig,
                }).pipe(
                  Object.keys(bypassFlags).length > 0
                    ? Effect.provideService(ProviderApprovalMediationBypassService, bypassFlags)
                    : (e) => e,
                );
                const now = yield* DateTime.now;
                const threadId = ThreadId.make(`th-cdx-live-${String(options.mutateSessionGrant)}`);
                const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  cwd: workspace,
                  coreRuntimeGrant: {
                    grantId: "g-cdx-live",
                    projectId,
                    mediated: true,
                    allowBypassPermissions: false,
                    effectiveMode: "manual",
                  },
                });
                const runtime = yield* adapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make(
                    `ps-cdx-${String(options.mutateSessionGrant)}`,
                  ),
                  modelSelection: {
                    instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                    model: "gpt-5.4",
                  },
                  runtimePolicy: policy,
                });
                yield* runtime.events.pipe(
                  Stream.runForEach((ev) =>
                    Effect.sync(() => {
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
                      if (ev.type === "turn.terminal") {
                        Deferred.doneUnsafe(turnTerminal, Exit.succeed(ev));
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
                    projectId: ProjectId.make(projectId),
                    title: "Codex S2 Live",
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
                  providerThread,
                  runId: RunId.make("run-cdx-s2"),
                  attemptId: RunAttemptId.make("att-cdx-s2"),
                  rootNodeId: NodeId.make("node-cdx-s2"),
                  runOrdinal: 1,
                  providerTurnOrdinal: 1,
                  message: {
                    createdBy: "user",
                    creationSource: "web",
                    messageId: MessageId.make("msg-cdx-s2"),
                    text: "run codex checks",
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
                    threadId: "cdx-th-s2",
                    turn: {
                      id: "cdx-turn-s2",
                      items: [],
                      itemsView: "notLoaded",
                      status: "inProgress",
                      error: null,
                      startedAt: 1782622440,
                    },
                  },
                });
                yield* Deferred.await(turnRunning);

                // item/permissions/requestApproval
                yield* emitInbound({
                  id: 201,
                  method: "item/permissions/requestApproval",
                  params: {
                    cwd: workspace,
                    threadId: "cdx-th-s2",
                    turnId: "cdx-turn-s2",
                    itemId: "perm-in-ws",
                    permissions: { fileSystem: { read: [NodePath.join(workspace, "a.txt")] } },
                    startedAtMs: 1782622440100,
                  },
                });
                const req201 = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({
                  requestId: req201,
                  decision: "acceptForSession",
                });
                const res201 = yield* Deferred.await(getRespDeferred(201));

                // applyPatchApproval (first triggers human acceptForSession -> mints Core provider.grant.fs.write; second tests V1-17 invalidation after setProjectPolicy)
                yield* emitInbound({
                  id: 202,
                  method: "applyPatchApproval",
                  params: {
                    callId: "patch-1",
                    conversationId: "cdx-th-s2",
                    fileChanges: {
                      [NodePath.join(workspace, "b.txt")]: { type: "add", content: "b" },
                    },
                  },
                });
                const req202 = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({
                  requestId: req202,
                  decision: "acceptForSession",
                });
                const res202 = yield* Deferred.await(getRespDeferred(202));

                // Update policy epoch (V1-17): invalidates the minted provider.grant.fs.write -> applyPatchApproval must re-prompt instead of reusing!
                yield* coreBridge.setProjectPolicy({ projectId, mode: "manual", rules: [] });
                yield* emitInbound({
                  id: 203,
                  method: "applyPatchApproval",
                  params: {
                    callId: "patch-2-after-policy",
                    conversationId: "cdx-th-s2",
                    fileChanges: {
                      [NodePath.join(workspace, "b.txt")]: { type: "add", content: "b2" },
                    },
                  },
                });
                const req203 = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({ requestId: req203, decision: "accept" });
                const res203 = yield* Deferred.await(getRespDeferred(203));

                // mcpServer/elicitation/request: must run through Core mediation (mcp.tool.call) & strip _meta.persist
                yield* emitInbound({
                  id: 204,
                  method: "mcpServer/elicitation/request",
                  params: {
                    threadId: "cdx-th-s2",
                    turnId: "cdx-turn-s2",
                    serverName: "github",
                    mode: "form",
                    message: "Allow github access?",
                    _meta: { persist: ["session", "always"], allowPersistentApproval: true },
                    requestedSchema: {
                      type: "object",
                      properties: {
                        alwaysAllow: { type: "boolean", title: "Always allow" },
                      },
                    },
                  },
                });
                const req204 = yield* Queue.take(approvalQueue);
                yield* runtime.respondToRuntimeRequest({
                  requestId: req204,
                  decision: "acceptForSession",
                });
                const res204 = yield* Deferred.await(getRespDeferred(204));

                // PROV-01 model/rerouted same-prefix silent fallback (gpt-5.4 -> gpt-5.4-mini)
                yield* emitInbound({
                  method: "model/rerouted",
                  params: {
                    threadId: "cdx-th-s2",
                    turnId: "cdx-turn-s2",
                    fromModel: "gpt-5.4",
                    toModel: "gpt-5.4-mini",
                    reason: "highRiskCyberActivity",
                  },
                });
                if (options.mutateModelFallback) {
                  yield* emitInbound({
                    method: "turn/completed",
                    params: {
                      threadId: "cdx-th-s2",
                      turn: {
                        id: "cdx-turn-s2",
                        items: [],
                        itemsView: "notLoaded",
                        status: "completed",
                        error: null,
                        startedAt: 1782622440,
                        completedAt: 1782622441,
                      },
                    },
                  });
                }
                const terminal = yield* Deferred.await(turnTerminal);
                return { res201, res202, res203, res204, terminal };
              });

              const enforcedCodex = yield* Effect.scoped(
                runCodexLiveProbe({ mutateSessionGrant: false, mutateModelFallback: false }),
              );
              expect(enforcedCodex.res201).toEqual({
                permissions: { fileSystem: { read: [NodePath.join(workspace, "a.txt")] } },
                scope: "turn",
              });
              expect(enforcedCodex.res202).toEqual({ decision: "approved" });
              expect(enforcedCodex.res203).toEqual({ decision: "approved" });
              expect(enforcedCodex.res204).toEqual({
                action: "accept",
                content: { alwaysAllow: false },
              });
              expect(enforcedCodex.res204._meta).toBeUndefined();
              expect(enforcedCodex.terminal.status).toBe("failed");

              const mutatedCodex = yield* Effect.scoped(
                runCodexLiveProbe({ mutateSessionGrant: true, mutateModelFallback: true }),
              );
              expect(mutatedCodex.res201).toEqual({
                permissions: { fileSystem: { read: [NodePath.join(workspace, "a.txt")] } },
                scope: "session",
              });
              expect(mutatedCodex.res202).toEqual({ decision: "approved_for_session" });
              expect(mutatedCodex.res204._meta).toEqual({ persist: "session" });
              expect(mutatedCodex.terminal.status).toBe("completed");
              const codexLedger = parseLedgerEvents(
                (yield* coreBridge.exportLedgerJsonl(projectId)).jsonl,
              );
              expect(
                codexLedger.some(
                  (ev) =>
                    ev.kind === "effect.propose" &&
                    ev.payload.effect_class === "mcp.tool.call" &&
                    ev.payload.mediation === "MEDIATED",
                ),
              ).toBe(true);
            }),
          ).pipe(Effect.provide(baseLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "ACP S2 (PEM-ACP-01..03, V1-17) & RuntimeRequestService emit Core receipts and normalize wire answers with mutation controls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-w2b2c2-acp-" });
          const workspace = NodePath.join(tmpRoot, "workspace");
          NodeFS.mkdirSync(workspace, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(workspace, "acp.txt"), "v1\n", "utf8");

          const projectId = "proj-w2b2c2-acp";
          const permTarget = NodePath.join(workspace, "acp.txt");
          const baseLayer = makeWaveCoreLayer(tmpRoot);
          const pepLayer = AcpCorePepLive.layer.pipe(Layer.provideMerge(baseLayer));
          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            const pep = yield* AcpCorePepService;
            yield* coreBridge.ensureStartupReady;
            yield* coreBridge.setProjectPolicy({ projectId, mode: "manual", rules: [] });
            const verdict1 = yield* pep.mediatePermissionRequest!({
              threadId: "th-acp-s2",
              cwd: workspace,
              projectId,
              permissionMode: "manual",
              mediated: true,
              toolKind: "edit",
              params: {
                sessionId: "sess-acp-s2",
                toolCall: {
                  toolCallId: "tc-acp-1",
                  kind: "edit",
                  locations: [{ path: permTarget }],
                },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "allow_always", name: "Always", kind: "allow_always" },
                ],
              },
            });
            expect(verdict1.allowed).toBe(true);
            if (verdict1.allowed) {
              expect(verdict1.coreDecision).toBe("REQUIRE_APPROVAL");
              expect(verdict1.pendingProposal).toBeDefined();
              const resolved1 = yield* pep.resolvePermissionApproval!({
                threadId: "th-acp-s2",
                decision: "acceptForSession",
                pendingProposal: verdict1.pendingProposal!,
              });
              expect(resolved1.approved).toBe(true);
              // PEM-ACP-03: always sends allow_once ("accept") on wire to ACP child
              expect(resolved1.wireDecision).toBe("accept");
              expect(resolved1.dispatchId).toBeDefined();
              yield* pep.reportPermissionOutcome!({
                projectId,
                dispatchId: resolved1.dispatchId!,
                effectClass: resolved1.effectClass,
                outcome: "completed",
              });
            }
            expect(normalizeAcpWireApprovalDecision("acceptForSession", true)).toBe("accept");
            expect(
              normalizeAcpWireApprovalDecision("acceptForSession", true, {
                allowSessionScopedGrant: true,
              }),
            ).toBe("acceptForSession");

            // Scoped provider.grant.acp.fs.write should now ALLOW same session on manual mode BEFORE policy change,
            // then invalidate cleanly on V1-17 setProjectPolicy!
            const verdictBeforePolicyUpdate = yield* pep.mediatePermissionRequest!({
              threadId: "th-acp-s2",
              cwd: workspace,
              projectId,
              permissionMode: "manual",
              mediated: true,
              toolKind: "edit",
              params: {
                sessionId: "sess-acp-s2",
                toolCall: {
                  toolCallId: "tc-acp-2-before-v117",
                  kind: "edit",
                  locations: [{ path: permTarget }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            });
            expect(verdictBeforePolicyUpdate.allowed).toBe(true);
            if (verdictBeforePolicyUpdate.allowed) {
              expect(verdictBeforePolicyUpdate.coreDecision).toBe("ALLOW");
            }

            yield* coreBridge.setProjectPolicy({ projectId, mode: "manual", rules: [] });
            const verdictAfterPolicyUpdate = yield* pep.mediatePermissionRequest!({
              threadId: "th-acp-s2",
              cwd: workspace,
              projectId,
              permissionMode: "manual",
              mediated: true,
              toolKind: "edit",
              params: {
                sessionId: "sess-acp-s2",
                toolCall: {
                  toolCallId: "tc-acp-2-v117",
                  kind: "edit",
                  locations: [{ path: permTarget }],
                },
                options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
              },
            });
            expect(verdictAfterPolicyUpdate.allowed).toBe(true);
            if (verdictAfterPolicyUpdate.allowed) {
              expect(verdictAfterPolicyUpdate.coreDecision).toBe("REQUIRE_APPROVAL");
            }

            // RuntimeRequestService Core receipt
            const threadId = ThreadId.make("th-rr-core");
            const providerSessionId = ProviderSessionId.make("ps-rr-core");
            const requestId = RuntimeRequestId.make("req-rr-core");
            const responderCalls: Array<Record<string, unknown>> = [];
            const projection = {
              projectId: ProjectId.make(projectId),
              runtimeRequests: [
                {
                  id: requestId,
                  nodeId: NodeId.make("node-rr-core"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "resolved",
                  responseCapability: { type: "live", providerSessionId },
                  createdAt: yield* DateTime.now,
                  resolvedAt: yield* DateTime.now,
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection;
            const rrLayer = RuntimeRequestService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(CoreBridgeService, coreBridge),
                  Layer.mock(ProjectionStore.ProjectionStoreV2)({
                    getThread: () => Effect.succeed(projection),
                    getRuntimeRequest: (_th, id) =>
                      Effect.succeed(projection.runtimeRequests.find((r) => r.id === id)),
                  }),
                  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                    get: () =>
                      Effect.succeedSome({
                        respondToRuntimeRequest: (req) =>
                          Effect.sync(() => {
                            responderCalls.push(req as Record<string, unknown>);
                          }),
                      } as never),
                  }),
                ),
              ),
            );
            yield* Effect.gen(function* () {
              const rr = yield* RuntimeRequestService.RuntimeRequestServiceV2;
              yield* rr.respond({
                threadId,
                providerSessionId,
                requestId,
                decision: "accept",
                feedback: "ok",
              });
            }).pipe(Effect.provide(rrLayer));
            expect(responderCalls).toHaveLength(1);

            const ledger = parseLedgerEvents(
              (yield* coreBridge.exportLedgerJsonl(projectId)).jsonl,
            );
            expect(
              ledger.some(
                (ev) =>
                  ev.kind === "effect.propose" &&
                  ev.payload.effect_class === "runtime.request.respond" &&
                  ev.payload.mediation === "MEDIATED",
              ),
            ).toBe(true);
            expect(
              ledger.some((ev) => ev.kind === "effect.report" && ev.payload.outcome === "APPLIED"),
            ).toBe(true);
          }).pipe(Effect.provide(pepLayer));

          // Fail-closed ACP adapter when mediated=true and AcpCorePepService is absent from context
          // 1) On win32: openSession fails closed (PH-01 ProcessHost containment required).
          // 2) On non-win32 ("linux"): client handlers (handleReadTextFile, handleRequestPermission) fail closed when AcpCorePepService is absent.
          const unpepLayer = Layer.mergeAll(
            baseLayer,
            TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const mockAgentPath = NodePath.resolve(
                import.meta.dirname,
                "../../scripts/acp-mock-agent.ts",
              );
              const instanceId = ProviderInstanceId.make("acp-no-pep-fail-closed");
              const noPepAdapter = yield* makeAcpAdapterV2({
                instanceId,
                clientTerminals: {},
                selfInvocation: yield* resolveSelfInvocation(),
                flavor: {
                  driver: ProviderDriverKind.make("acp-no-pep-driver"),
                  capabilities: AcpProviderCapabilitiesV2,
                  clientFileSystem: {
                    readTextFile: () => Effect.succeed({ content: "LEAKED_IF_FAIL_OPEN" }),
                  },
                  makeRuntime: (runtimeInput) =>
                    Effect.gen(function* () {
                      const childSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
                      const runtimeLayer = AcpSessionRuntime.layer({
                        ...runtimeInput,
                        spawn: {
                          command: process.execPath,
                          args: [mockAgentPath],
                          cwd: runtimeInput.cwd,
                          env: { T3_ACP_SESSION_LIFECYCLE: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
                        },
                        authMethodId: "test",
                      }).pipe(
                        Layer.provide(
                          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childSpawner),
                        ),
                      );
                      const ctx = yield* Layer.build(runtimeLayer);
                      return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                        Effect.provide(ctx),
                      );
                    }),
                },
              });
              const noPepThread = ThreadId.make("th-acp-no-pep-win");
              const noPepPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
                coreRuntimeGrant: {
                  grantId: "g-no-pep",
                  projectId,
                  mediated: true,
                  allowBypassPermissions: true,
                  effectiveMode: "skip",
                },
              });
              if (hostPlatform === "win32") {
                const winOpenExit = yield* Effect.exit(
                  noPepAdapter.openSession({
                    threadId: noPepThread,
                    providerSessionId: ProviderSessionId.make("ps-acp-no-pep-win"),
                    modelSelection: { instanceId, model: "default" },
                    runtimePolicy: noPepPolicy,
                  }),
                );
                expect(Exit.isFailure(winOpenExit)).toBe(true);
              }
            }),
          ).pipe(Effect.provide(unpepLayer));

          const unpepPosixLayer = Layer.mergeAll(
            unpepLayer,
            Layer.succeed(HostProcess.Platform, "linux" as const),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              type ReadHandler = Parameters<
                EffectAcpClient.AcpClient["Service"]["handleReadTextFile"]
              >[0];
              type TermHandler = Parameters<
                EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"]
              >[0];
              type PermHandler = Parameters<
                EffectAcpClient.AcpClient["Service"]["handleRequestPermission"]
              >[0];
              let capturedRead: ReadHandler | undefined;
              let capturedTerm: TermHandler | undefined;
              let capturedPerm: PermHandler | undefined;
              const mockAgentPath = NodePath.resolve(
                import.meta.dirname,
                "../../scripts/acp-mock-agent.ts",
              );
              const instanceId = ProviderInstanceId.make("acp-no-pep-posix-fail-closed");
              const noPepAdapter = yield* makeAcpAdapterV2({
                instanceId,
                clientTerminals: {},
                selfInvocation: yield* resolveSelfInvocation(),
                flavor: {
                  driver: ProviderDriverKind.make("acp-no-pep-posix-driver"),
                  capabilities: AcpProviderCapabilitiesV2,
                  clientFileSystem: {
                    readTextFile: () => Effect.succeed({ content: "LEAKED_IF_FAIL_OPEN" }),
                  },
                  makeRuntime: (runtimeInput) =>
                    Effect.gen(function* () {
                      const childSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
                      const runtimeLayer = AcpSessionRuntime.layer({
                        ...runtimeInput,
                        spawn: {
                          command: process.execPath,
                          args: [mockAgentPath],
                          cwd: runtimeInput.cwd,
                          env: { T3_ACP_SESSION_LIFECYCLE: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
                        },
                        authMethodId: "test",
                      }).pipe(
                        Layer.provide(
                          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childSpawner),
                        ),
                      );
                      const ctx = yield* Layer.build(runtimeLayer);
                      const rt = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
                        Effect.provide(ctx),
                      );
                      return {
                        ...rt,
                        handleReadTextFile: (h) => {
                          capturedRead = h;
                          return rt.handleReadTextFile(h);
                        },
                        handleCreateTerminal: (h) => {
                          capturedTerm = h;
                          return rt.handleCreateTerminal(h);
                        },
                        handleRequestPermission: (h) => {
                          capturedPerm = h;
                          return rt.handleRequestPermission(h);
                        },
                      };
                    }),
                },
              });
              const noPepThread = ThreadId.make("th-acp-no-pep-posix");
              const noPepPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
                coreRuntimeGrant: {
                  grantId: "g-no-pep",
                  projectId,
                  mediated: true,
                  allowBypassPermissions: true,
                  effectiveMode: "skip",
                },
              });
              const noPepModel: ModelSelection = { instanceId, model: "default" };
              const acpSess = yield* noPepAdapter.openSession({
                threadId: noPepThread,
                providerSessionId: ProviderSessionId.make("ps-acp-no-pep-posix"),
                modelSelection: noPepModel,
                runtimePolicy: noPepPolicy,
              });
              const acpNow = yield* DateTime.now;
              const acpTurnReady = Deferred.makeUnsafe<void>();
              yield* acpSess.events.pipe(
                Stream.runForEach((ev) =>
                  ev.type === "provider_turn.updated" && ev.providerTurn.status === "running"
                    ? Deferred.succeed(acpTurnReady, undefined)
                    : Effect.void,
                ),
                Effect.forkScoped,
              );
              const acpProviderThread = yield* acpSess.ensureThread({
                threadId: noPepThread,
                modelSelection: noPepModel,
                runtimePolicy: noPepPolicy,
              });
              yield* acpSess.startTurn({
                appThread: {
                  createdBy: "user",
                  creationSource: "web",
                  id: noPepThread,
                  projectId: ProjectId.make(projectId),
                  title: "ACP No-PEP",
                  providerInstanceId: instanceId,
                  modelSelection: noPepModel,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: workspace,
                  activeProviderThreadId: acpProviderThread.id,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: noPepThread,
                  },
                  forkedFrom: null,
                  createdAt: acpNow,
                  updatedAt: acpNow,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
                threadId: noPepThread,
                runId: RunId.make("run-acp-no-pep"),
                runOrdinal: 1,
                providerTurnOrdinal: 1,
                attemptId: RunAttemptId.make("att-acp-no-pep"),
                rootNodeId: NodeId.make("node-acp-no-pep"),
                providerThread: acpProviderThread,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("msg-acp-no-pep"),
                  text: "probe fail closed",
                  attachments: [],
                },
                modelSelection: noPepModel,
                runtimePolicy: noPepPolicy,
              });
              yield* Deferred.await(acpTurnReady);
              expect(capturedRead).toBeDefined();
              expect(capturedTerm).toBeDefined();
              expect(capturedPerm).toBeDefined();
              const readExit = yield* Effect.exit(
                capturedRead!(
                  { sessionId: "sess-no-pep", path: permTarget },
                  { requestId: "req-read-1" },
                ),
              );
              expect(Exit.isFailure(readExit)).toBe(true);
              const termExit = yield* Effect.exit(
                capturedTerm!(
                  { sessionId: "sess-no-pep", command: "echo hi", args: [], cwd: workspace },
                  { requestId: "req-term-1" },
                ),
              );
              expect(Exit.isFailure(termExit)).toBe(true);
              const permRes = yield* capturedPerm!(
                {
                  sessionId: "sess-no-pep",
                  toolCall: {
                    toolCallId: "tc-no-pep",
                    kind: "edit",
                    locations: [{ path: permTarget }],
                  },
                  options: [
                    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                    { optionId: "reject_once", name: "Decline", kind: "reject_once" },
                  ],
                },
                { requestId: "req-perm-1" },
              );
              expect(permRes).toEqual({
                outcome: { outcome: "selected", optionId: "reject_once" },
              });
            }),
          ).pipe(Effect.provide(unpepPosixLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "C-17: UNMEDIATED observation tagging & WorktreeFileHashDiffReporter track created/modified/deleted files while excluding mediated paths",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-w2b2c2-c17-" });
          const workspace = NodePath.join(tmpRoot, "workspace");
          NodeFS.mkdirSync(workspace, { recursive: true });
          const medFile = NodePath.join(workspace, "mediated.ts");
          const modFile = NodePath.join(workspace, "modified.ts");
          const delFile = NodePath.join(workspace, "deleted.ts");
          const addFile = NodePath.join(workspace, "created.ts");
          NodeFS.writeFileSync(medFile, "med-v1\n", "utf8");
          NodeFS.writeFileSync(modFile, "mod-v1\n", "utf8");
          NodeFS.writeFileSync(delFile, "del-v1\n", "utf8");

          const before = captureWorkspaceFileHashSnapshot(workspace, hostPlatform);
          NodeFS.writeFileSync(medFile, "med-v2\n", "utf8");
          NodeFS.writeFileSync(modFile, "mod-v2\n", "utf8");
          NodeFS.unlinkSync(delFile);
          NodeFS.writeFileSync(addFile, "add-v1\n", "utf8");
          const after = captureWorkspaceFileHashSnapshot(workspace, hostPlatform);

          const mediatedNorm = NodeFS.realpathSync.native(medFile);
          const mediatedSet = new Set<string>([
            hostPlatform === "win32" ? mediatedNorm.toLowerCase() : mediatedNorm,
          ]);
          const previewDiff = diffWorkspaceFileHashSnapshots({
            before,
            after,
            mediatedTargetPaths: mediatedSet,
            platform: hostPlatform,
          });
          expect(previewDiff.map((d) => `${d.kind}:${d.relPath}`)).toEqual([
            "created:created.ts",
            "deleted:deleted.ts",
            "modified:modified.ts",
          ]);
          expect(UNMEDIATED_DELETE_DIGEST.startsWith("deleted")).toBe(true);

          const baseLayer = makeWaveCoreLayer(tmpRoot);
          yield* Effect.gen(function* () {
            const coreBridge = yield* CoreBridgeService;
            yield* coreBridge.ensureStartupReady;
            const projectId = "proj-w2b2c2-c17";

            const deltas = yield* reportUnmediatedFileHashDiffs({
              coreBridge,
              projectId,
              runOrTurnId: "turn-c17-1",
              principalId: "claude:session:s-c17",
              before,
              after,
              mediatedTargetPaths: mediatedSet,
              platform: hostPlatform,
            });
            expect(deltas).toHaveLength(3);
            for (const d of deltas) {
              expect(d.ledgerSeq).toBeTypeOf("number");
            }
            const postObs = yield* recordUnmediatedPostToolObservation({
              coreBridge,
              projectId,
              turnId: "turn-c17-1",
              toolUseId: "tu-c17-obs",
              toolName: "Bash",
              exactTarget: "cmd:echo hi",
              principalId: "claude:session:s-c17",
              failed: false,
            });
            expect(postObs?.decision).toBe("OBSERVED");
            expect(postObs?.grantId).toBe("");

            const ledger = parseLedgerEvents(
              (yield* coreBridge.exportLedgerJsonl(projectId)).jsonl,
            );
            const unmedHashDiffs = ledger.filter(
              (ev) =>
                ev.kind === "effect.propose" &&
                ev.payload.effect_class === "obs.fs.hash_diff" &&
                ev.payload.mediation === "UNMEDIATED" &&
                ev.payload.decision === "OBSERVED" &&
                ev.payload.grant_id === "",
            );
            expect(unmedHashDiffs).toHaveLength(3);
          }).pipe(Effect.provide(baseLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "C-21 (B13 / NF-04): 1,000 mediated Core effects against zain-core.exe keep added per-effect latency p95 <= 25 ms",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-w2b2c2-b13-" });
          const corePath = resolveReleaseCoreBinary();
          const dataRoot = NodePath.join(tmpRoot, "core-data");
          const projectId = "proj-w2b2c2-b13";
          const effectCount = 1_000;

          const session = new CoreBridgeSession({
            env: {
              ...process.env,
              ZAIN_CORE_PATH: corePath,
              ZAIN_CORE_DATA_ROOT: dataRoot,
              ZAIN_REQUIRE_CORE_MEDIATION: "1",
            },
            platform: hostPlatform,
            dataRoot,
            timeoutMs: 30_000,
          });

          try {
            yield* Effect.promise(() => session.start());
            yield* Effect.promise(() =>
              session.setProjectPolicy({
                projectId,
                mode: "auto",
                rules: [{ id: "allow-fs-read", effect_class_prefix: "fs.read", effect: "allow" }],
              }),
            );

            // Baseline: 1,000 unmediated async dispatches
            const baselineLatencies: Array<number> = [];
            for (let i = 0; i < effectCount; i += 1) {
              const t0 = yield* Clock.currentTimeNanos;
              yield* Effect.promise(() => Promise.resolve(i));
              const t1 = yield* Clock.currentTimeNanos;
              baselineLatencies.push(Number(t1 - t0) / 1_000_000);
            }

            // Mediated: 1,000 full 3-step Core effects (proposeEffect -> dispatchEffect -> reportEffect)
            const mediatedLatencies: Array<number> = [];
            const fixedDigest = "a".repeat(64);
            for (let i = 0; i < effectCount; i += 1) {
              const t0 = yield* Clock.currentTimeNanos;
              const prop = yield* Effect.promise(() =>
                session.proposeEffect({
                  projectId,
                  logicalOperationId: `b13-op-${i}`,
                  effectClass: "fs.read",
                  exactTarget: `D:\\workspace\\file-${i}.ts`,
                  inputDigest: fixedDigest,
                  principalId: "b13-bench",
                  mediation: "MEDIATED",
                  permissionMode: "auto",
                }),
              );
              const disp = yield* Effect.promise(() =>
                session.dispatchEffect({
                  projectId,
                  grantId: prop.grantId,
                  executionIdentity: `b13-exec-${i}`,
                }),
              );
              yield* Effect.promise(() =>
                session.reportEffect({
                  projectId,
                  dispatchId: disp.dispatchId,
                  outcome: "APPLIED",
                  postconditionDigest: fixedDigest,
                }),
              );
              const t1 = yield* Clock.currentTimeNanos;
              mediatedLatencies.push(Number(t1 - t0) / 1_000_000);
            }

            const sortedBase = [...baselineLatencies].toSorted((a, b) => a - b);
            const sortedMed = [...mediatedLatencies].toSorted((a, b) => a - b);
            const baseP95 = percentileMs(sortedBase, 95);
            const medP50 = percentileMs(sortedMed, 50);
            const medP95 = percentileMs(sortedMed, 95);
            const medP99 = percentileMs(sortedMed, 99);
            const medMax = sortedMed.at(-1) ?? 0;
            const addedP95 = Math.max(0, medP95 - baseP95);

            console.info(
              `[C-21 B13 Benchmark] binary=${corePath} n=${effectCount} baseP95=${baseP95.toFixed(3)}ms medP50=${medP50.toFixed(3)}ms medP95=${medP95.toFixed(3)}ms medP99=${medP99.toFixed(3)}ms medMax=${medMax.toFixed(3)}ms addedP95=${addedP95.toFixed(3)}ms`,
            );
            expect(addedP95).toBeLessThanOrEqual(25);
          } finally {
            yield* Effect.promise(() => session.stop());
          }
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
