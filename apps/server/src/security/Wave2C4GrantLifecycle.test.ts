// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CodexSettings,
  CoreApprovalChallengeBundleSchema,
  CoreApprovalSubmitResultSchema,
  CoreGrantListResponseSchema,
  CoreGrantRevokeResultSchema,
  EnvironmentHttpApi,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type WebAuthnAssertionInput,
} from "@thehalfmoon/contracts";
import * as AcpSessionRuntime from "@thehalfmoon/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
} from "@thehalfmoon/provider-acp/server/adapter";
import * as IdAllocator from "@thehalfmoon/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@thehalfmoon/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@thehalfmoon/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@thehalfmoon/provider-testing/TestProviderHost";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { resolveSelfInvocation } from "@thehalfmoon/shared/nodeRuntime";
import * as CodexClient from "effect-codex-app-server/client";
import type * as EffectAcpClient from "effect-acp/client";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { CanUseTool, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { FsGate, FsGateTestQuotaService } from "../fsGate/FsGate.ts";
import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { layer as orchestrationEventStoreLayer } from "../persistence/OrchestrationEventStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import { AcpCorePepLive } from "../provider/acp/AcpCorePepLive.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoreApprovalHttp from "./approvalHttp.ts";
import {
  registerAdapterGrantInvalidator,
  resetGrantLifecycleForTesting,
} from "./GrantLifecycle.ts";
import {
  completeHumanApprovedProviderTool,
  mediateProviderToolProposal,
} from "./ProviderApprovalMediation.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const DEV_TOKEN = "wave2c4-grant-lifecycle-dev-token-long";
const makeTestAbortSignal = (): AbortSignal => new AbortController().signal;

class GrantLifecycleTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.auth,
) {}

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeBundle = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreApprovalChallengeBundleSchema),
);
const decodeSubmit = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreApprovalSubmitResultSchema),
);
const decodeGrantList = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreGrantListResponseSchema),
);
const decodeGrantRevoke = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreGrantRevokeResultSchema),
);
const decodeClientJsonEncoder = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      challenge: Schema.String,
      origin: Schema.String,
    }),
  ),
);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);

function resolveReleaseCoreBinary(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    ...(fromEnv ? [NodePath.join(fromEnv, "release", "zain-core.exe")] : []),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ];
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-4 tests.");
  }
  return found;
}

function makeAbsoluteHostEnv(
  tmpRoot: string,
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
      const clientDataJson = decodeClientJsonEncoder({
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
        decodeClientJsonEncoder({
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

function makeAppThread(input: {
  readonly id: ThreadId;
  readonly projectId: string;
  readonly title: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly workspace: string;
  readonly activeProviderThreadId: ReturnType<
    (typeof IdAllocator.IdAllocatorV2.Service)["derive"]["providerThread"]
  >;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: input.id,
    projectId: ProjectId.make(input.projectId),
    title: input.title,
    providerInstanceId: input.providerInstanceId,
    modelSelection: input.modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: input.workspace,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.id,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

describe("Wave 2C-4 C-28 Core Grant Lifecycle & R1 Providers", () => {
  it.live(
    "enforces once consumption (PEM-GEN-04), TTL expiry (PEM-GEN-02), A3 vs A2 persistent guard (18 §3), epoch bump survival & revocation (PEM-GEN-03) via HTTP & CoreBridge",
    () =>
      Effect.gen(function* () {
        resetGrantLifecycleForTesting();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c4-c28-"));
        const workspace = NodePath.join(tmpRoot, "ws");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        const releaseCore = resolveReleaseCoreBinary();

        const hostLayer = Layer.mergeAll(
          Layer.succeed(
            HostProcess.Environment,
            makeAbsoluteHostEnv(tmpRoot, releaseCore, dataRoot),
          ),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
        );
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
        ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c4-http-" })));
        const layerAuth = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(layerConfig),
        );
        const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

        try {
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const sharedCoreLayer = Layer.succeed(CoreBridgeService, bridge);
            const layerHttp = Layer.mergeAll(
              HttpApiBuilder.layer(GrantLifecycleTestApi).pipe(
                Layer.provide(AuthHttp.layer),
                Layer.provide(AuthHttp.layerAuthenticatedAuth),
              ),
              CoreApprovalHttp.layer,
            ).pipe(
              Layer.provideMerge(layerAuth),
              Layer.provideMerge(sharedCoreLayer),
              Layer.provide(layerConfig),
              Layer.provideMerge(
                HttpPlatform.layer.pipe(
                  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
                  Layer.provideMerge(Etag.layerWeak),
                ),
              ),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
            );

            const random = yield* SecureRandom.SecureRandom;
            const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
              get: () => Effect.succeedNone,
              set: () => Effect.void,
              create: () => Effect.void,
              getOrCreateRandom: () => Effect.die("unused"),
              remove: () => Effect.void,
            });
            const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
              Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
            );

            const device = makeWebAuthnTestDevice("localhost", "webauthn-w2c4-a2");
            const projectId = NodePath.resolve(workspace);

            yield* Effect.acquireUseRelease(
              Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
              ({ handler }) =>
                Effect.gen(function* () {
                  const httpCall = (url: string, init?: RequestInit) =>
                    Effect.promise(() => handler(new Request(url, init), requestContext));

                  // Enroll A2 hardware authenticator.
                  const prepEnrollRes = yield* httpCall(
                    "http://127.0.0.1/api/core/approval/prepare",
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${DEV_TOKEN}`,
                      },
                      body: encodeJsonRecord({
                        opKind: "enroll",
                        targetLevel: "A2",
                        credentialKind: "webauthn",
                        label: "W2C4 A2 Key",
                      }),
                    },
                  );
                  expect(prepEnrollRes.status).toBe(200);
                  const enrollBundle = decodeBundle(
                    yield* Effect.promise(() => prepEnrollRes.text()),
                  );
                  const enrollRes = yield* httpCall("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "enroll",
                      challengeId: enrollBundle.challengeId,
                      newCredential: device.registration(enrollBundle.challengeBase64url),
                      label: "W2C4 A2 Key",
                    }),
                  });
                  expect(enrollRes.status).toBe(200);
                  const enrollResult = decodeSubmit(yield* Effect.promise(() => enrollRes.text()));
                  expect(enrollResult.activeLevel).toBe("A2");
                  expect(enrollResult.recoveryCode).toBeDefined();

                  // Run mediation & HTTP grant tests against live shared CoreBridgeService.
                  yield* bridge.setProjectPolicy({
                    projectId,
                    mode: "manual",
                    rules: [{ id: "ask-shell", effect_class_prefix: "shell.", effect: "ask" }],
                  });

                  // 1. PEM-GEN-04: once scope consumed on single dispatch and cannot be reused.
                  const propOnce = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-once",
                    providerSessionId: "ps-once",
                    operationPrefix: "w2c4-once",
                    toolUseOrItemId: "tu-once-1",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --once",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  expect(propOnce.status).toBe("require_approval");
                  if (propOnce.status !== "require_approval" || !propOnce.proposalId) {
                    throw new Error("expected require_approval with proposalId");
                  }
                  const prepOnce = yield* bridge.prepareApproval({
                    opKind: "approve",
                    projectId,
                    proposalId: propOnce.proposalId,
                    logicalOperationId: propOnce.logicalOperationId,
                    decision: "ALLOW",
                    scope: "once",
                  });
                  const compOnce = yield* completeHumanApprovedProviderTool({
                    coreBridge: bridge,
                    projectId,
                    logicalOperationId: propOnce.logicalOperationId,
                    effectClass: propOnce.effectClass,
                    exactTarget: propOnce.exactTarget,
                    inputDigest: propOnce.inputDigest,
                    principalId: propOnce.principalId,
                    scopes: propOnce.scopes,
                    proposalId: propOnce.proposalId,
                    grantScope: "once",
                    approvalSubmission: {
                      challengeId: prepOnce.challengeId,
                      assertion: device.assertion(prepOnce.challengeBase64url),
                    },
                  });
                  expect(compOnce.approved).toBe(true);
                  if (!compOnce.approved) return;
                  expect(compOnce.sessionGrantId).toBeUndefined();

                  const replayOnce = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-once",
                    operationPrefix: "w2c4-once",
                    toolUseOrItemId: "tu-once-2",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --once",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                    authorizationGrantId: compOnce.grantId,
                  });
                  expect(replayOnce.status).toBe("require_approval");

                  // 2. PEM-GEN-02: grant_ttl_ms short session grant works within TTL and refuses after expiry.
                  const propTtl = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "codex",
                    sessionOrThreadKey: "sess-ttl",
                    providerSessionId: "ps-ttl",
                    operationPrefix: "w2c4-ttl",
                    toolUseOrItemId: "tu-ttl-1",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo check --ttl",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  if (propTtl.status !== "require_approval" || !propTtl.proposalId) {
                    throw new Error("expected require_approval for ttl test");
                  }
                  const prepTtl = yield* bridge.prepareApproval({
                    opKind: "approve",
                    projectId,
                    proposalId: propTtl.proposalId,
                    logicalOperationId: propTtl.logicalOperationId,
                    decision: "ALLOW",
                    scope: "session",
                    grantTtlMs: 350,
                  });
                  const compTtl = yield* completeHumanApprovedProviderTool({
                    coreBridge: bridge,
                    projectId,
                    logicalOperationId: propTtl.logicalOperationId,
                    effectClass: propTtl.effectClass,
                    exactTarget: propTtl.exactTarget,
                    inputDigest: propTtl.inputDigest,
                    principalId: propTtl.principalId,
                    scopes: propTtl.scopes,
                    proposalId: propTtl.proposalId,
                    grantScope: "session",
                    grantTtlMs: 350,
                    approvalSubmission: {
                      challengeId: prepTtl.challengeId,
                      assertion: device.assertion(prepTtl.challengeBase64url),
                    },
                  });
                  expect(compTtl.approved).toBe(true);
                  if (!compTtl.approved || !compTtl.sessionGrantId) {
                    throw new Error("expected sessionGrantId with TTL");
                  }
                  const withinTtl = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "codex",
                    sessionOrThreadKey: "sess-ttl",
                    operationPrefix: "w2c4-ttl",
                    toolUseOrItemId: "tu-ttl-2",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo check --ttl",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                    authorizationGrantId: compTtl.sessionGrantId,
                  });
                  expect(withinTtl.status).toBe("dispatched");

                  // oxlint-disable-next-line zain/no-real-time-wait-in-tests -- External zain-core subprocess evaluates grant_ttl_ms against OS wall clock.
                  yield* Effect.sleep("450 millis");
                  const afterTtl = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "codex",
                    sessionOrThreadKey: "sess-ttl",
                    operationPrefix: "w2c4-ttl",
                    toolUseOrItemId: "tu-ttl-3",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo check --ttl",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                    authorizationGrantId: compTtl.sessionGrantId,
                  });
                  expect(afterTtl.status).toBe("require_approval");

                  // 3. 18 §3: A3 active level refuses persistent scope, while A2 mints persistent across R1 providers.
                  const prepAddTotp = yield* bridge.prepareApproval({
                    opKind: "credential_add",
                    credentialKind: "totp",
                    label: "W2C4 TOTP",
                  });
                  yield* bridge.submitApproval({
                    op: "credential_add",
                    challengeId: prepAddTotp.challengeId,
                    credentialKind: "totp",
                    label: "W2C4 TOTP",
                    assertion: device.assertion(prepAddTotp.challengeBase64url),
                  });
                  const prepDown = yield* bridge.prepareApproval({
                    opKind: "set_level",
                    targetLevel: "A3",
                  });
                  yield* bridge.submitApproval({
                    op: "set_level",
                    challengeId: prepDown.challengeId,
                    targetLevel: "A3",
                    assertion: device.assertion(prepDown.challengeBase64url),
                  });

                  const propUnderA3 = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "acp",
                    sessionOrThreadKey: "sess-a3",
                    operationPrefix: "w2c4-a3",
                    toolUseOrItemId: "tu-a3-1",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo check --pers",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  if (propUnderA3.status !== "require_approval" || !propUnderA3.proposalId) {
                    throw new Error("expected require_approval under A3");
                  }
                  const a3PersistentAttempt = yield* Effect.exit(
                    bridge.prepareApproval({
                      opKind: "approve",
                      projectId,
                      proposalId: propUnderA3.proposalId,
                      logicalOperationId: propUnderA3.logicalOperationId,
                      decision: "ALLOW",
                      scope: "persistent",
                    }),
                  );
                  expect(Exit.isFailure(a3PersistentAttempt)).toBe(true);

                  // Restore A2 WebAuthn active level and mint both session + persistent grants.
                  const prepUp = yield* bridge.prepareApproval({
                    opKind: "set_level",
                    targetLevel: "A2",
                  });
                  yield* bridge.submitApproval({
                    op: "set_level",
                    challengeId: prepUp.challengeId,
                    targetLevel: "A2",
                    assertion: device.assertion(prepUp.challengeBase64url),
                  });

                  const propSessLong = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-epoch",
                    operationPrefix: "w2c4-epoch",
                    toolUseOrItemId: "tu-ep-sess",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --epoch-sess",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  if (propSessLong.status !== "require_approval" || !propSessLong.proposalId) {
                    throw new Error("expected require_approval for epoch session grant");
                  }
                  const prepSessLong = yield* bridge.prepareApproval({
                    opKind: "approve",
                    projectId,
                    proposalId: propSessLong.proposalId,
                    logicalOperationId: propSessLong.logicalOperationId,
                    decision: "ALLOW",
                    scope: "session",
                  });
                  const compSessLong = yield* completeHumanApprovedProviderTool({
                    coreBridge: bridge,
                    projectId,
                    logicalOperationId: propSessLong.logicalOperationId,
                    effectClass: propSessLong.effectClass,
                    exactTarget: propSessLong.exactTarget,
                    inputDigest: propSessLong.inputDigest,
                    principalId: propSessLong.principalId,
                    scopes: propSessLong.scopes,
                    proposalId: propSessLong.proposalId,
                    grantScope: "session",
                    approvalSubmission: {
                      challengeId: prepSessLong.challengeId,
                      assertion: device.assertion(prepSessLong.challengeBase64url),
                    },
                  });
                  if (!compSessLong.approved || !compSessLong.sessionGrantId) {
                    throw new Error("expected long session grant");
                  }

                  const propPers = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-pers-1",
                    operationPrefix: "w2c4-pers",
                    toolUseOrItemId: "tu-pers-1",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --persistent",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  if (propPers.status !== "require_approval" || !propPers.proposalId) {
                    throw new Error("expected require_approval for persistent mint");
                  }
                  const prepPers = yield* bridge.prepareApproval({
                    opKind: "approve",
                    projectId,
                    proposalId: propPers.proposalId,
                    logicalOperationId: propPers.logicalOperationId,
                    decision: "ALLOW",
                    scope: "persistent",
                  });
                  const compPers = yield* completeHumanApprovedProviderTool({
                    coreBridge: bridge,
                    projectId,
                    logicalOperationId: propPers.logicalOperationId,
                    effectClass: propPers.effectClass,
                    exactTarget: propPers.exactTarget,
                    inputDigest: propPers.inputDigest,
                    principalId: propPers.principalId,
                    scopes: propPers.scopes,
                    proposalId: propPers.proposalId,
                    grantScope: "persistent",
                    approvalSubmission: {
                      challengeId: prepPers.challengeId,
                      assertion: device.assertion(prepPers.challengeBase64url),
                    },
                  });
                  expect(compPers.approved).toBe(true);
                  if (!compPers.approved || !compPers.sessionGrantId) {
                    throw new Error("expected persistent scopedGrantId");
                  }
                  const persistentGrantId = compPers.sessionGrantId;

                  // HTTP GET /api/core/grants?scope=persistent exposes the A2 persistent grant.
                  const listHttpRes = yield* httpCall(
                    `http://127.0.0.1/api/core/grants?projectId=${encodeURIComponent(projectId)}&scope=persistent`,
                    { headers: { authorization: `Bearer ${DEV_TOKEN}` } },
                  );
                  expect(listHttpRes.status).toBe(200);
                  const listed = decodeGrantList(yield* Effect.promise(() => listHttpRes.text()));
                  expect(listed.grants.some((g) => g.grantId === persistentGrantId)).toBe(true);

                  // Track invalidation across Claude, Codex, and ACP on Core fencing_epoch bump (PEM-GEN-03).
                  const evictedProviders: Array<string> = [];
                  const restartedStandalone: Array<string> = [];
                  const unregs = (["claude", "codex", "acp"] as const).map((provider) =>
                    registerAdapterGrantInvalidator({
                      id: `mock-${provider}`,
                      provider,
                      providerSessionId: `ps-${provider}-epoch`,
                      evictGrant: () => false,
                      evictAllScopedGrants: () => {
                        evictedProviders.push(provider);
                      },
                      restartStandaloneSession: () =>
                        Effect.sync(() => {
                          restartedStandalone.push(provider);
                        }),
                    }),
                  );
                  try {
                    const recovery = yield* bridge.restartAndReconcile;
                    expect((recovery.fencingEpoch ?? 0) >= 2).toBe(true);
                    expect(evictedProviders.sort()).toEqual(["acp", "claude", "codex"]);
                    expect(restartedStandalone.sort()).toEqual(["acp", "claude", "codex"]);
                  } finally {
                    for (const u of unregs) u();
                  }

                  // Stale epoch invalidates session grant, while A2 persistent grant survives across sessions (not subagents!).
                  const afterEpochSess = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-epoch",
                    operationPrefix: "w2c4-epoch",
                    toolUseOrItemId: "tu-ep-sess-2",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --epoch-sess",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                    authorizationGrantId: compSessLong.sessionGrantId,
                  });
                  expect(afterEpochSess.status).toBe("require_approval");

                  const afterEpochPersistent = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-pers-new-after-restart",
                    operationPrefix: "w2c4-pers",
                    toolUseOrItemId: "tu-pers-2",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --persistent",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  expect(afterEpochPersistent.status).toBe("dispatched");

                  const subagentBlocked = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-pers-new-after-restart",
                    subagentId: "subagent-1",
                    operationPrefix: "w2c4-pers",
                    toolUseOrItemId: "tu-pers-sub",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --persistent",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  expect(subagentBlocked.status).toBe("require_approval");

                  // HTTP POST /api/core/grants/revoke removes the persistent grant.
                  const revokeHttpRes = yield* httpCall("http://127.0.0.1/api/core/grants/revoke", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      projectId,
                      grantId: persistentGrantId,
                      reason: "w2c4_http_revoke",
                    }),
                  });
                  expect(revokeHttpRes.status).toBe(200);
                  const revokedParsed = decodeGrantRevoke(
                    yield* Effect.promise(() => revokeHttpRes.text()),
                  );
                  expect(revokedParsed.revokedGrants.map((g) => g.grantId)).toContain(
                    persistentGrantId,
                  );

                  const listAfterRevoke = yield* httpCall(
                    `http://127.0.0.1/api/core/grants?projectId=${encodeURIComponent(projectId)}&scope=persistent`,
                    { headers: { authorization: `Bearer ${DEV_TOKEN}` } },
                  );
                  expect(
                    decodeGrantList(yield* Effect.promise(() => listAfterRevoke.text())).grants
                      .length,
                  ).toBe(0);

                  const afterRevoke = yield* mediateProviderToolProposal({
                    coreBridge: bridge,
                    projectId,
                    provider: "claude",
                    sessionOrThreadKey: "sess-pers-new-after-restart",
                    operationPrefix: "w2c4-pers",
                    toolUseOrItemId: "tu-pers-3",
                    toolKind: "exec",
                    toolName: "Bash",
                    targetPaths: [],
                    commandText: "cargo test --persistent",
                    workspaceRoot: workspace,
                    platform: hostPlatform,
                    permissionMode: "manual",
                  });
                  expect(afterRevoke.status).toBe("require_approval");
                }),
              ({ dispose }) => Effect.promise(() => dispose()),
            );
          }).pipe(Effect.provide(layerCore));
        } finally {
          resetGrantLifecycleForTesting();
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }).pipe(Effect.provide(NodeServicesCrypto.layer)),
  );

  it.live(
    "enforces PEM-GEN-01 mid-session revocation + mutation control across Claude/Codex/ACP live adapters, recover epoch restarts, and ACP mediated MCP elicitation ([P2] #1)",
    () =>
      Effect.gen(function* () {
        resetGrantLifecycleForTesting();
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c4-r1-"));
        const workspace = NodePath.join(tmpRoot, "ws");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        NodeFS.mkdirSync(workspace, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        const releaseCore = resolveReleaseCoreBinary();

        const hostLayer = Layer.mergeAll(
          Layer.succeed(
            HostProcess.Environment,
            makeAbsoluteHostEnv(tmpRoot, releaseCore, dataRoot),
          ),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
        );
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
        ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c4-r1-http-" })));
        const layerAuth = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(layerConfig),
        );
        const processHostLayer = ProcessHost.layer.pipe(Layer.provide(hostLayer));
        const fsGateLayer = FsGate.layer.pipe(
          Layer.provide(Layer.mergeAll(hostLayer, processHostLayer)),
          Layer.provide(
            Layer.succeed(FsGateTestQuotaService, {
              availableBytes: 50_000_000_000,
              totalBytes: 200_000_000_000,
            }),
          ),
        );
        const database = SqlitePersistence.layerMemory;
        const rawEventsLayer = orchestrationEventStoreLayer.pipe(Layer.provide(database));
        const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

        try {
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const sharedCoreLayer = Layer.succeed(CoreBridgeService, bridge);
            const acpPepLayer = AcpCorePepLive.layer.pipe(
              Layer.provideMerge(sharedCoreLayer),
              Layer.provideMerge(fsGateLayer),
              Layer.provideMerge(processHostLayer),
              Layer.provideMerge(hostLayer),
              Layer.provideMerge(rawEventsLayer),
            );
            const testConfigLayer = ServerConfig.layerTest(tmpRoot, {
              prefix: "zain-w2c4-supp-",
            }).pipe(Layer.provide(Layer.mergeAll(hostLayer, NodeServices.layer)));
            const testSettingsLayer = ServerSettings.layerTest({}).pipe(
              Layer.provide(Layer.mergeAll(hostLayer, testConfigLayer)),
            );
            const providerHostLayer = TestProviderHost.layer({ cwd: workspace }).pipe(
              Layer.provide(NodeServices.layer),
            );
            const supportLayer = Layer.mergeAll(
              NodeServices.layer,
              NodeServicesCrypto.layer,
              database,
              rawEventsLayer,
              sharedCoreLayer,
              fsGateLayer,
              processHostLayer,
              acpPepLayer,
              testConfigLayer,
              testSettingsLayer,
              providerHostLayer,
              PortScanner.layerTest,
              IdAllocator.layer,
              McpProviderSessions.layer,
              hostLayer,
            );
            const layerHttp = Layer.mergeAll(
              HttpApiBuilder.layer(GrantLifecycleTestApi).pipe(
                Layer.provide(AuthHttp.layer),
                Layer.provide(AuthHttp.layerAuthenticatedAuth),
              ),
              CoreApprovalHttp.layer,
            ).pipe(
              Layer.provideMerge(layerAuth),
              Layer.provideMerge(sharedCoreLayer),
              Layer.provide(layerConfig),
              Layer.provideMerge(
                HttpPlatform.layer.pipe(
                  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
                  Layer.provideMerge(Etag.layerWeak),
                ),
              ),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
            );

            const random = yield* SecureRandom.SecureRandom;
            const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
              get: () => Effect.succeedNone,
              set: () => Effect.void,
              create: () => Effect.void,
              getOrCreateRandom: () => Effect.die("unused"),
              remove: () => Effect.void,
            });
            const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
              Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
            );

            const device = makeWebAuthnTestDevice("localhost", "webauthn-w2c4-r1");
            const projectId = NodePath.resolve(workspace);
            let recoveryCode = "";

            yield* Effect.acquireUseRelease(
              Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
              ({ handler }) =>
                Effect.gen(function* () {
                  const httpCall = (url: string, init?: RequestInit) =>
                    Effect.promise(() => handler(new Request(url, init), requestContext));

                  const prepEnrollRes = yield* httpCall(
                    "http://127.0.0.1/api/core/approval/prepare",
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${DEV_TOKEN}`,
                      },
                      body: encodeJsonRecord({
                        opKind: "enroll",
                        targetLevel: "A2",
                        credentialKind: "webauthn",
                        label: "R1 Key",
                      }),
                    },
                  );
                  const enrollBundle = decodeBundle(
                    yield* Effect.promise(() => prepEnrollRes.text()),
                  );
                  const enrollRes = yield* httpCall("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "enroll",
                      challengeId: enrollBundle.challengeId,
                      newCredential: device.registration(enrollBundle.challengeBase64url),
                      label: "R1 Key",
                    }),
                  });
                  const enrolled = decodeSubmit(yield* Effect.promise(() => enrollRes.text()));
                  recoveryCode = enrolled.recoveryCode ?? "";
                  expect(recoveryCode.length).toBeGreaterThan(0);

                  // A. Claude live adapter canUseTool (acceptAlways) -> mid-session grant.revoke restarts session -> mutant fails oracle.
                  yield* Effect.gen(function* () {
                    const fs = yield* FileSystem.FileSystem;
                    const path = yield* Path.Path;
                    const idAllocator = yield* IdAllocator.IdAllocatorV2;
                    const now = yield* DateTime.now;
                    yield* bridge.setProjectPolicy({
                      projectId,
                      mode: "manual",
                      rules: [{ id: "ask-shell", effect_class_prefix: "shell.", effect: "ask" }],
                    });

                    let capturedCanUseTool: CanUseTool | undefined;
                    let capturedOnElicitation:
                      | Parameters<
                          ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["open"]
                        >[0]["options"]["onElicitation"]
                      | undefined;
                    let emitClaudeTurnResult: (() => void) | undefined;
                    const attachmentsDir = NodePath.join(tmpRoot, "claude-att");
                    NodeFS.mkdirSync(attachmentsDir, { recursive: true });
                    const fakeRunner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
                      allocateSessionId: Effect.succeed("native-cla-r1"),
                      open: (openInput) =>
                        Effect.gen(function* () {
                          capturedCanUseTool = openInput.options.canUseTool;
                          capturedOnElicitation = openInput.options.onElicitation;
                          const msgQueue = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                          return {
                            messages: Stream.fromQueue(msgQueue),
                            offer: (userMsg: SDKUserMessage) =>
                              Effect.sync(() => {
                                Queue.offerUnsafe(msgQueue, {
                                  type: "assistant",
                                  uuid: "asst-cla-r1",
                                  session_id: "native-cla-r1",
                                  parent_tool_use_id: null,
                                  message: {
                                    id: "msg-cla-r1",
                                    type: "message",
                                    role: "assistant",
                                    model: "claude-sonnet-4-6",
                                    content: [{ type: "text", text: "ok" }],
                                    stop_reason: "end_turn",
                                    usage: { input_tokens: 1, output_tokens: 1 },
                                  },
                                } as unknown as SDKMessage);
                                emitClaudeTurnResult = () => {
                                  Queue.offerUnsafe(msgQueue, {
                                    type: "result",
                                    subtype: "success",
                                    is_error: false,
                                    duration_ms: 1,
                                    duration_api_ms: 1,
                                    num_turns: 1,
                                    result: "ok",
                                    session_id: "native-cla-r1",
                                    total_cost_usd: 0,
                                    usage: { input_tokens: 1, output_tokens: 1 },
                                    modelUsage: {},
                                    uuid: userMsg.uuid,
                                  } as unknown as SDKMessage);
                                };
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
                      forkSession: (args) =>
                        Effect.succeed({ sessionId: `${args.sessionId}-fork` }),
                      subagentLaunchToolUseId: () => Effect.succeed(null),
                      assertComplete: Effect.void,
                    };

                    const claudeAdapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
                      instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                      settings: decodeClaudeSettings({}),
                      environment: {},
                      attachmentsDir,
                      fileSystem: fs,
                      path,
                      random: yield* SecureRandom.SecureRandom,
                      idAllocator,
                      queryRunner: fakeRunner,
                    });
                    const threadId = ThreadId.make("th-cla-w2c4");
                    const modelSelection: ModelSelection = {
                      instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
                      model: "claude-sonnet-4-6",
                    };
                    const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                      runtimeMode: "approval-required",
                      interactionMode: "default",
                      cwd: workspace,
                      coreRuntimeGrant: {
                        grantId: "g-cla",
                        projectId,
                        mediated: true,
                        allowBypassPermissions: false,
                        effectiveMode: "manual",
                      },
                    });

                    const claudeScopedOutcome = yield* Effect.scoped(
                      Effect.gen(function* () {
                        const runtime = yield* claudeAdapter.openSession({
                          threadId,
                          providerSessionId: ProviderSessionId.make("ps-cla-w2c4"),
                          modelSelection,
                          runtimePolicy: policy,
                        });
                        const providerThread = yield* runtime.ensureThread({
                          threadId,
                          modelSelection,
                          runtimePolicy: policy,
                        });
                        const appThread = makeAppThread({
                          id: threadId,
                          projectId,
                          title: "Claude C28",
                          providerInstanceId: ProviderInstanceId.make(
                            ClaudeAdapterV2.CLAUDE_PROVIDER,
                          ),
                          modelSelection,
                          workspace,
                          activeProviderThreadId: providerThread.id,
                          now,
                        });
                        yield* runtime.startTurn({
                          threadId,
                          appThread,
                          providerThread,
                          runId: RunId.make("run-cla-c28"),
                          attemptId: RunAttemptId.make("att-cla-c28"),
                          rootNodeId: NodeId.make("node-cla-c28"),
                          runOrdinal: 1,
                          providerTurnOrdinal: 1,
                          message: {
                            createdBy: "user",
                            creationSource: "web",
                            messageId: MessageId.make("msg-cla-c28"),
                            text: "run check",
                            attachments: [],
                          },
                          modelSelection,
                          runtimePolicy: policy,
                        });
                        expect(capturedCanUseTool).toBeDefined();

                        // Listen for pending approval request emitted by canUseTool and approve acceptAlways with A2 WebAuthn!
                        const pendingReqQueue =
                          yield* Queue.unbounded<
                            Extract<
                              ProviderAdapter.ProviderAdapterV2Event,
                              { type: "runtime_request.updated" }
                            >["runtimeRequest"]
                          >();
                        yield* runtime.events.pipe(
                          Stream.runForEach((ev) =>
                            Effect.sync(() => {
                              if (
                                ev.type === "runtime_request.updated" &&
                                ev.runtimeRequest.status === "pending"
                              ) {
                                Queue.offerUnsafe(pendingReqQueue, ev.runtimeRequest);
                              }
                            }),
                          ),
                          Effect.forkScoped,
                        );

                        const canUsePromise = capturedCanUseTool!(
                          "Bash",
                          { command: "cargo test --claude-live" },
                          {
                            toolUseID: "tu-cla-c28",
                            requestId: "req-cla-c28",
                            signal: makeTestAbortSignal(),
                          },
                        );
                        const runtimeReq = yield* Queue.take(pendingReqQueue);
                        expect(runtimeReq.coreProposalId).toBeDefined();
                        const prepReq = yield* bridge.prepareApproval({
                          opKind: "approve",
                          projectId,
                          proposalId: runtimeReq.coreProposalId!,
                          logicalOperationId: runtimeReq.coreLogicalOperationId!,
                          decision: "ALLOW",
                          scope: "persistent",
                        });
                        yield* runtime.respondToRuntimeRequest({
                          requestId: runtimeReq.id,
                          decision: "acceptAlways",
                          approvalSubmission: {
                            challengeId: prepReq.challengeId,
                            assertion: device.assertion(prepReq.challengeBase64url),
                          },
                        });
                        const permRes = yield* Effect.promise(() => canUsePromise);
                        expect(permRes).not.toBeNull();
                        if (permRes !== null) {
                          expect(permRes.behavior).toBe("allow");
                        }

                        const grantsBeforeRevoke = yield* bridge.listGrants({
                          projectId,
                          scope: "persistent",
                          includeRevoked: false,
                        });
                        const targetPers = grantsBeforeRevoke.grants.find(
                          (g) => g.exactTarget === "cmd:cargo test --claude-live",
                        );
                        expect(targetPers).toBeDefined();

                        // Mediated Claude onElicitation must route through Core, require WebAuthn (A2), and fail closed without it.
                        expect(capturedOnElicitation).toBeDefined();
                        const elicitNoAuthFiber = yield* Effect.promise(() =>
                          capturedOnElicitation!(
                            {
                              mode: "form",
                              serverName: "stripe",
                              message: "Approve MCP charge?",
                              requestedSchema: { type: "object", properties: {} },
                            },
                            { signal: makeTestAbortSignal(), requestId: "cla-elicit-no-auth" },
                          ),
                        ).pipe(Effect.forkScoped);
                        const elicitNoAuthReq = yield* Queue.take(pendingReqQueue);
                        expect(elicitNoAuthReq.coreProposalId).toBeDefined();
                        yield* runtime.respondToRuntimeRequest({
                          requestId: elicitNoAuthReq.id,
                          decision: "accept",
                        });
                        const elicitNoAuthRes = yield* Fiber.join(elicitNoAuthFiber);
                        expect(elicitNoAuthRes).not.toBeNull();
                        if (elicitNoAuthRes !== null) {
                          expect(elicitNoAuthRes.action).toBe("decline");
                        }

                        const elicitAuthFiber = yield* Effect.promise(() =>
                          capturedOnElicitation!(
                            {
                              mode: "form",
                              serverName: "stripe",
                              message: "Approve MCP charge?",
                              requestedSchema: { type: "object", properties: {} },
                            },
                            { signal: makeTestAbortSignal(), requestId: "cla-elicit-auth" },
                          ),
                        ).pipe(Effect.forkScoped);
                        const elicitAuthReq = yield* Queue.take(pendingReqQueue);
                        expect(elicitAuthReq.coreProposalId).toBeDefined();
                        const prepClaElicit = yield* bridge.prepareApproval({
                          opKind: "approve",
                          projectId,
                          proposalId: elicitAuthReq.coreProposalId!,
                          logicalOperationId: elicitAuthReq.coreLogicalOperationId!,
                          decision: "ALLOW",
                          scope: "once",
                        });
                        yield* runtime.respondToRuntimeRequest({
                          requestId: elicitAuthReq.id,
                          decision: "accept",
                          approvalSubmission: {
                            challengeId: prepClaElicit.challengeId,
                            assertion: device.assertion(prepClaElicit.challengeBase64url),
                          },
                        });
                        const elicitAuthRes = yield* Fiber.join(elicitAuthFiber);
                        expect(elicitAuthRes).not.toBeNull();
                        if (elicitAuthRes !== null) {
                          expect(elicitAuthRes.action).toBe("accept");
                        }
                        emitClaudeTurnResult?.();

                        // Mid-session HTTP POST /api/core/grants/revoke must evict Claude cache & mark standalone session invalidated!
                        const revokeRes = yield* httpCall(
                          "http://127.0.0.1/api/core/grants/revoke",
                          {
                            method: "POST",
                            headers: {
                              "content-type": "application/json",
                              authorization: `Bearer ${DEV_TOKEN}`,
                            },
                            body: encodeJsonRecord({
                              projectId,
                              grantId: targetPers!.grantId,
                              reason: "pem_gen_01_live_revoke",
                            }),
                          },
                        );
                        expect(revokeRes.status).toBe(200);
                        const revBody = decodeGrantRevoke(
                          yield* Effect.promise(() => revokeRes.text()),
                        );
                        expect(revBody.restartedSessionIds).toContain("ps-cla-w2c4");

                        // Subsequent turn on the invalidated session fails closed!
                        const staleTurnExit = yield* Effect.exit(
                          runtime.startTurn({
                            threadId,
                            appThread,
                            providerThread,
                            runId: RunId.make("run-cla-c28-2"),
                            attemptId: RunAttemptId.make("att-cla-c28-2"),
                            rootNodeId: NodeId.make("node-cla-c28-2"),
                            runOrdinal: 2,
                            providerTurnOrdinal: 2,
                            message: {
                              createdBy: "user",
                              creationSource: "web",
                              messageId: MessageId.make("msg-cla-c28-2"),
                              text: "after revoke",
                              attachments: [],
                            },
                            modelSelection,
                            runtimePolicy: policy,
                          }),
                        );
                        expect(Exit.isFailure(staleTurnExit)).toBe(true);

                        // Mutation control: allowLocalCacheWithoutCore bypass wrongly honors revoked grant!
                        const mutantDispatched = yield* mediateProviderToolProposal({
                          coreBridge: bridge,
                          projectId,
                          provider: "claude",
                          sessionOrThreadKey: "native-cla-r1",
                          operationPrefix: "w2c4-mut",
                          toolUseOrItemId: "tu-mut-1",
                          toolKind: "exec",
                          toolName: "Bash",
                          targetPaths: [],
                          commandText: "cargo test --claude-live",
                          workspaceRoot: workspace,
                          platform: hostPlatform,
                          permissionMode: "manual",
                          authorizationGrantId: targetPers!.grantId,
                          bypass: {
                            allowLocalCacheWithoutCore: true,
                            skipRevocationPropagation: true,
                          },
                        });
                        expect(mutantDispatched.status).toBe("dispatched");
                        return true;
                      }),
                    );
                    expect(claudeScopedOutcome).toBe(true);

                    // B. Codex live adapter session grant + POST /api/core/approval/submit { op: "recover" } epoch restart!
                    const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done>();
                    const textEncoder = new TextEncoder();
                    const emitInbound = (payload: Record<string, unknown>) =>
                      Queue.offer(inbound, textEncoder.encode(`${JSON.stringify(payload)}\n`));
                    const respDeferreds = new Map<
                      number,
                      Deferred.Deferred<Record<string, unknown>>
                    >();
                    const getRespDeferred = (id: number) => {
                      let d = respDeferreds.get(id);
                      if (d === undefined) {
                        d = Deferred.makeUnsafe<Record<string, unknown>>();
                        respDeferreds.set(id, d);
                      }
                      return d;
                    };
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
                                        userAgent: "Zain/0.156.1",
                                        codexHome: bridge.dataRoot,
                                        platformFamily: "windows",
                                        platformOs: "windows",
                                      },
                                    });
                                  } else if (msg.method === "thread/start") {
                                    yield* emitInbound({
                                      id: msg.id,
                                      result: {
                                        thread: {
                                          id: "cdx-th-w2c4",
                                          sessionId: "cdx-sess-w2c4",
                                          projectId: null,
                                          forkedFromId: null,
                                          preview: "",
                                          ephemeral: false,
                                          modelProvider: "openai",
                                          createdAt: 1782622440,
                                          updatedAt: 1782622440,
                                          status: { type: "idle" },
                                          path: NodePath.join(tmpRoot, "cdx-th-w2c4.jsonl"),
                                          cwd: workspace,
                                          cliVersion: "0.144.0",
                                          source: "vscode",
                                          threadSource: null,
                                          agentNickname: null,
                                          agentRole: null,
                                          gitInfo: null,
                                          name: null,
                                          turns: [],
                                        },
                                        model: "gpt-5.4",
                                        modelProvider: "openai",
                                        serviceTier: null,
                                        cwd: workspace,
                                        instructionSources: [],
                                        approvalPolicy: "on-request",
                                        approvalsReviewer: "user",
                                        sandbox: {
                                          type: "workspaceWrite",
                                          writableRoots: [],
                                          networkAccess: false,
                                        },
                                        reasoningEffort: "medium",
                                      },
                                    });
                                  } else if (msg.method === "turn/start") {
                                    yield* emitInbound({
                                      id: msg.id,
                                      result: {
                                        turn: {
                                          id: "cdx-turn-w2c4",
                                          items: [],
                                          itemsView: "notLoaded",
                                          status: "inProgress",
                                          error: null,
                                          startedAt: 1782622440,
                                          completedAt: null,
                                          durationMs: null,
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
                    const codexAdapter = yield* CodexAdapterV2.makeCodexAdapterV2({
                      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                      settings: decodeCodexSettings({}),
                      environment: {},
                      clientFactory: { open: () => Effect.succeed(client) },
                      digest: yield* Digest.Digest,
                      fileSystem: fs,
                      idAllocator,
                      serverConfig: yield* ServerConfig.ServerConfig,
                    });

                    yield* Effect.scoped(
                      Effect.gen(function* () {
                        const cdxThreadId = ThreadId.make("th-cdx-w2c4");
                        const cdxPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                          runtimeMode: "approval-required",
                          interactionMode: "default",
                          cwd: workspace,
                          coreRuntimeGrant: {
                            grantId: "g-cdx-w2c4",
                            projectId,
                            mediated: true,
                            allowBypassPermissions: false,
                            effectiveMode: "manual",
                          },
                        });
                        const cdxModel: ModelSelection = {
                          instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                          model: "gpt-5.4",
                        };
                        const cdxRuntime = yield* codexAdapter.openSession({
                          threadId: cdxThreadId,
                          providerSessionId: ProviderSessionId.make("ps-cdx-w2c4"),
                          modelSelection: cdxModel,
                          runtimePolicy: cdxPolicy,
                        });
                        const cdxReqQueue = yield* Queue.unbounded<RuntimeRequestId>();
                        const cdxTurnRunning = Deferred.makeUnsafe<void>();
                        yield* cdxRuntime.events.pipe(
                          Stream.runForEach((ev) =>
                            Effect.sync(() => {
                              if (
                                ev.type === "provider_turn.updated" &&
                                ev.providerTurn.status === "running"
                              ) {
                                Deferred.doneUnsafe(cdxTurnRunning, Exit.succeed(undefined));
                              }
                              if (
                                ev.type === "runtime_request.updated" &&
                                ev.runtimeRequest.status === "pending"
                              ) {
                                Queue.offerUnsafe(cdxReqQueue, ev.runtimeRequest.id);
                              }
                            }),
                          ),
                          Effect.forkScoped,
                        );
                        const cdxProviderThread = yield* cdxRuntime.ensureThread({
                          threadId: cdxThreadId,
                          modelSelection: cdxModel,
                          runtimePolicy: cdxPolicy,
                        });
                        const cdxAppThread = makeAppThread({
                          id: cdxThreadId,
                          projectId,
                          title: "Codex C28",
                          providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                          modelSelection: cdxModel,
                          workspace,
                          activeProviderThreadId: cdxProviderThread.id,
                          now,
                        });
                        yield* cdxRuntime.startTurn({
                          threadId: cdxThreadId,
                          appThread: cdxAppThread,
                          providerThread: cdxProviderThread,
                          runId: RunId.make("run-cdx-w2c4"),
                          attemptId: RunAttemptId.make("att-cdx-w2c4"),
                          rootNodeId: NodeId.make("node-cdx-w2c4"),
                          runOrdinal: 1,
                          providerTurnOrdinal: 1,
                          message: {
                            createdBy: "user",
                            creationSource: "web",
                            messageId: MessageId.make("msg-cdx-w2c4"),
                            text: "start",
                            attachments: [],
                          },
                          modelSelection: cdxModel,
                          runtimePolicy: cdxPolicy,
                        });
                        yield* emitInbound({
                          method: "turn/started",
                          params: {
                            threadId: "cdx-th-w2c4",
                            turn: {
                              id: "cdx-turn-w2c4",
                              items: [],
                              itemsView: "notLoaded",
                              status: "inProgress",
                              error: null,
                              startedAt: 1782622440,
                              completedAt: null,
                              durationMs: null,
                            },
                          },
                        });
                        yield* Deferred.await(cdxTurnRunning);

                        // Trigger recovery HTTP op -> bumps fencing_epoch & restarts standalone Codex session.
                        const prepRecRes = yield* httpCall(
                          "http://127.0.0.1/api/core/approval/prepare",
                          {
                            method: "POST",
                            headers: {
                              "content-type": "application/json",
                              authorization: `Bearer ${DEV_TOKEN}`,
                            },
                            body: encodeJsonRecord({
                              opKind: "recover",
                              targetLevel: "A2",
                              credentialKind: "webauthn",
                              label: "Recovery A2 Key",
                            }),
                          },
                        );
                        expect(prepRecRes.status).toBe(200);
                        const recBundle = decodeBundle(
                          yield* Effect.promise(() => prepRecRes.text()),
                        );
                        const recoveryDevice = makeWebAuthnTestDevice(
                          "localhost",
                          "webauthn-w2c4-rec",
                        );
                        const recSubmitRes = yield* httpCall(
                          "http://127.0.0.1/api/core/approval/submit",
                          {
                            method: "POST",
                            headers: {
                              "content-type": "application/json",
                              authorization: `Bearer ${DEV_TOKEN}`,
                            },
                            body: encodeJsonRecord({
                              op: "recover",
                              challengeId: recBundle.challengeId,
                              recoveryCode,
                              newCredential: recoveryDevice.registration(
                                recBundle.challengeBase64url,
                              ),
                              label: "Recovery A2 Key",
                            }),
                          },
                        );
                        expect(recSubmitRes.status).toBe(200);
                        const recParsed = decodeSubmit(
                          yield* Effect.promise(() => recSubmitRes.text()),
                        );
                        expect((recParsed.newFencingEpoch ?? 0) >= 2).toBe(true);

                        // Reusing the invalidated Codex session must fail closed!
                        const cdxStaleExit = yield* Effect.exit(
                          cdxRuntime.startTurn({
                            threadId: cdxThreadId,
                            appThread: cdxAppThread,
                            providerThread: cdxProviderThread,
                            runId: RunId.make("run-cdx-w2c4-2"),
                            attemptId: RunAttemptId.make("att-cdx-w2c4-2"),
                            rootNodeId: NodeId.make("node-cdx-w2c4-2"),
                            runOrdinal: 2,
                            providerTurnOrdinal: 2,
                            message: {
                              createdBy: "user",
                              creationSource: "web",
                              messageId: MessageId.make("msg-cdx-w2c4-2"),
                              text: "stale after recover",
                              attachments: [],
                            },
                            modelSelection: cdxModel,
                            runtimePolicy: cdxPolicy,
                          }),
                        );
                        expect(Exit.isFailure(cdxStaleExit)).toBe(true);

                        // C. ACP live adapter: Wave 2C-3 [P2] #1 Mediated MCP tool-call elicitation routes through Core hardware approval!
                        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
                        const mockAgentPath = NodePath.resolve(
                          import.meta.dirname,
                          "../../scripts/acp-mock-agent.ts",
                        );
                        type AcpRuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
                        type AcpElicitHandler = Parameters<
                          EffectAcpClient.AcpClient["Service"]["handleElicitation"]
                        >[0];
                        let elicitHandler: AcpElicitHandler | undefined;
                        const holdPromptDeferred = Deferred.makeUnsafe<void>();
                        const acpInstanceId = ProviderInstanceId.make("acp-w2c4-elicit");
                        const acpAdapter = yield* makeAcpAdapterV2({
                          instanceId: acpInstanceId,
                          clientTerminals: {},
                          selfInvocation: yield* resolveSelfInvocation(),
                          flavor: {
                            driver: ProviderDriverKind.make("acp-w2c4-driver"),
                            capabilities: AcpProviderCapabilitiesV2,
                            makeRuntime: (runtimeInput) =>
                              Effect.gen(function* () {
                                const context = yield* Layer.build(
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
                                        childProcessSpawner,
                                      ),
                                    ),
                                  ),
                                );
                                const rt: AcpRuntimeService = yield* Effect.service(
                                  AcpSessionRuntime.AcpSessionRuntime,
                                ).pipe(Effect.provide(context));
                                return {
                                  ...rt,
                                  handleElicitation: (h) => {
                                    elicitHandler = (p, reqCtx) =>
                                      h(p, reqCtx).pipe(
                                        Effect.tap(
                                          () =>
                                            runtimeInput.onOutgoingResponse?.(reqCtx.requestId) ??
                                            Effect.void,
                                        ),
                                      );
                                    return rt.handleElicitation(h);
                                  },
                                  prompt: (_params, opts) =>
                                    (opts?.dispatched === undefined
                                      ? Effect.void
                                      : Deferred.succeed(opts.dispatched, undefined)
                                    ).pipe(
                                      Effect.andThen(Deferred.await(holdPromptDeferred)),
                                      Effect.as({ stopReason: "end_turn" as const }),
                                    ),
                                };
                              }),
                          },
                        });

                        const acpThreadId = ThreadId.make("th-acp-w2c4");
                        const acpModel: ModelSelection = {
                          instanceId: acpInstanceId,
                          model: "default",
                        };
                        const acpPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                          runtimeMode: "approval-required",
                          interactionMode: "default",
                          cwd: workspace,
                          coreRuntimeGrant: {
                            grantId: "g-acp-w2c4",
                            projectId,
                            mediated: true,
                            allowBypassPermissions: false,
                            effectiveMode: "manual",
                          },
                        });
                        const acpSession = yield* acpAdapter.openSession({
                          threadId: acpThreadId,
                          providerSessionId: ProviderSessionId.make("ps-acp-w2c4"),
                          modelSelection: acpModel,
                          runtimePolicy: acpPolicy,
                        });
                        const acpPendingQueue =
                          yield* Queue.unbounded<
                            Extract<
                              ProviderAdapter.ProviderAdapterV2Event,
                              { type: "runtime_request.updated" }
                            >["runtimeRequest"]
                          >();
                        yield* acpSession.events.pipe(
                          Stream.runForEach((ev) =>
                            Effect.sync(() => {
                              if (
                                ev.type === "runtime_request.updated" &&
                                ev.runtimeRequest.status === "pending"
                              ) {
                                Queue.offerUnsafe(acpPendingQueue, ev.runtimeRequest);
                              }
                            }),
                          ),
                          Effect.forkScoped,
                        );
                        const acpProviderThread = yield* acpSession.ensureThread({
                          threadId: acpThreadId,
                          modelSelection: acpModel,
                          runtimePolicy: acpPolicy,
                        });
                        const acpAppThread = makeAppThread({
                          id: acpThreadId,
                          projectId,
                          title: "ACP Elicitation C28",
                          providerInstanceId: acpInstanceId,
                          modelSelection: acpModel,
                          workspace,
                          activeProviderThreadId: acpProviderThread.id,
                          now,
                        });
                        yield* acpSession.startTurn({
                          threadId: acpThreadId,
                          appThread: acpAppThread,
                          providerThread: acpProviderThread,
                          runId: RunId.make("run-acp-w2c4"),
                          attemptId: RunAttemptId.make("att-acp-w2c4"),
                          rootNodeId: NodeId.make("node-acp-w2c4"),
                          runOrdinal: 1,
                          providerTurnOrdinal: 1,
                          message: {
                            createdBy: "user",
                            creationSource: "web",
                            messageId: MessageId.make("msg-acp-w2c4"),
                            text: "run mcp elicitation",
                            attachments: [],
                          },
                          modelSelection: acpModel,
                          runtimePolicy: acpPolicy,
                        });
                        expect(elicitHandler).toBeDefined();
                        const acpRootSessionId = String(
                          acpProviderThread.nativeThreadRef?.nativeId ?? "",
                        );
                        expect(acpRootSessionId.length).toBeGreaterThan(0);
                        expect(acpRootSessionId).not.toBe("acp-subagent-sess-1");

                        // 1) Mediated mcp_tool_call elicitation answered WITHOUT WebAuthn assertion fails closed (decline).
                        const elicitNoAuthEffect = elicitHandler!(
                          {
                            sessionId: acpRootSessionId,
                            elicitationId: "elicit-no-auth",
                            mode: "form",
                            message: "Run external charge tool?",
                            requestedSchema: {
                              type: "object",
                              properties: {},
                            },
                            _meta: {
                              codex_approval_kind: "mcp_tool_call",
                              server_name: "stripe",
                              tool_name: "charge",
                            },
                          },
                          {
                            requestId: "mcp_tool_call_approval_no_auth",
                            method: "session/elicit",
                          },
                        );
                        const elicitNoAuthFiber = yield* Effect.forkScoped(elicitNoAuthEffect);
                        const noAuthReq = yield* Queue.take(acpPendingQueue);
                        expect(noAuthReq.coreProposalId).toBeDefined();
                        yield* acpSession.respondToRuntimeRequest({
                          requestId: noAuthReq.id,
                          decision: "accept",
                        });
                        const noAuthOutcome = (yield* Fiber.join(elicitNoAuthFiber)) as {
                          readonly action: string;
                        };
                        expect(noAuthOutcome.action).toBe("decline");

                        // 2) Answered WITH valid A2 WebAuthn assertion succeeds ({ action: "accept" }) and issues persistent grant!
                        const elicitAuthEffect = elicitHandler!(
                          {
                            sessionId: acpRootSessionId,
                            elicitationId: "elicit-auth",
                            mode: "form",
                            message: "Run external charge tool?",
                            requestedSchema: {
                              type: "object",
                              properties: {},
                            },
                            _meta: {
                              codex_approval_kind: "mcp_tool_call",
                              server_name: "stripe",
                              tool_name: "charge",
                            },
                          },
                          {
                            requestId: "mcp_tool_call_approval_auth",
                            method: "session/elicit",
                          },
                        );
                        const elicitAuthFiber = yield* Effect.forkScoped(elicitAuthEffect);
                        const authReq = yield* Queue.take(acpPendingQueue);
                        expect(authReq.coreProposalId).toBeDefined();
                        const prepAcpAuth = yield* bridge.prepareApproval({
                          opKind: "approve",
                          projectId,
                          proposalId: authReq.coreProposalId!,
                          logicalOperationId: authReq.coreLogicalOperationId!,
                          decision: "ALLOW",
                          scope: "persistent",
                        });
                        yield* acpSession.respondToRuntimeRequest({
                          requestId: authReq.id,
                          decision: "acceptAlways",
                          approvalSubmission: {
                            challengeId: prepAcpAuth.challengeId,
                            assertion: recoveryDevice.assertion(prepAcpAuth.challengeBase64url),
                          },
                        });
                        const authOutcome = (yield* Fiber.join(elicitAuthFiber)) as {
                          readonly action: string;
                        };
                        expect(authOutcome.action).toBe("accept");

                        const acpGrantsBeforeSubagent = yield* bridge.listGrants({
                          projectId,
                          scope: "persistent",
                          includeRevoked: false,
                        });
                        const acpPers = acpGrantsBeforeSubagent.grants.find(
                          (g) =>
                            g.principalId.startsWith("acp:session:") &&
                            !g.principalId.includes(":subagent:"),
                        );
                        expect(acpPers).toBeDefined();

                        // 3) ACP subagent sessionId must NOT inherit root persistent grant and must clamp grantScope to "once" even on acceptAlways!
                        const elicitSubagentEffect = elicitHandler!(
                          {
                            sessionId: "acp-subagent-sess-1",
                            elicitationId: "elicit-subagent",
                            mode: "form",
                            message: "Subagent external charge tool?",
                            requestedSchema: {
                              type: "object",
                              properties: {},
                            },
                            _meta: {
                              codex_approval_kind: "mcp_tool_call",
                              server_name: "stripe",
                              tool_name: "charge",
                            },
                          },
                          {
                            requestId: "mcp_tool_call_approval_subagent",
                            method: "session/elicit",
                          },
                        );
                        const elicitSubagentFiber = yield* Effect.forkScoped(elicitSubagentEffect);
                        const subReq = yield* Queue.take(acpPendingQueue);
                        expect(subReq.coreProposalId).toBeDefined();
                        const prepSubAcp = yield* bridge.prepareApproval({
                          opKind: "approve",
                          projectId,
                          proposalId: subReq.coreProposalId!,
                          logicalOperationId: subReq.coreLogicalOperationId!,
                          decision: "ALLOW",
                          scope: "once",
                        });
                        yield* acpSession.respondToRuntimeRequest({
                          requestId: subReq.id,
                          decision: "acceptAlways",
                          approvalSubmission: {
                            challengeId: prepSubAcp.challengeId,
                            assertion: recoveryDevice.assertion(prepSubAcp.challengeBase64url),
                          },
                        });
                        const subOutcome = (yield* Fiber.join(elicitSubagentFiber)) as {
                          readonly action: string;
                        };
                        expect(subOutcome.action).toBe("accept");

                        const acpGrantsAfterSubagent = yield* bridge.listGrants({
                          projectId,
                          scope: "persistent",
                          includeRevoked: false,
                        });
                        expect(
                          acpGrantsAfterSubagent.grants.some((g) =>
                            g.principalId.includes("acp-subagent-sess-1"),
                          ),
                        ).toBe(false);

                        yield* Deferred.succeed(holdPromptDeferred, undefined);
                        const acpRevokeRes = yield* httpCall(
                          "http://127.0.0.1/api/core/grants/revoke",
                          {
                            method: "POST",
                            headers: {
                              "content-type": "application/json",
                              authorization: `Bearer ${DEV_TOKEN}`,
                            },
                            body: encodeJsonRecord({
                              projectId,
                              grantId: acpPers!.grantId,
                              reason: "revoke_acp_persistent",
                            }),
                          },
                        );
                        expect(acpRevokeRes.status).toBe(200);
                        const acpRevBody = decodeGrantRevoke(
                          yield* Effect.promise(() => acpRevokeRes.text()),
                        );
                        expect(acpRevBody.restartedSessionIds).toContain("ps-acp-w2c4");

                        const acpStaleExit = yield* Effect.exit(
                          acpSession.startTurn({
                            threadId: acpThreadId,
                            appThread: acpAppThread,
                            providerThread: acpProviderThread,
                            runId: RunId.make("run-acp-w2c4-2"),
                            attemptId: RunAttemptId.make("att-acp-w2c4-2"),
                            rootNodeId: NodeId.make("node-acp-w2c4-2"),
                            runOrdinal: 2,
                            providerTurnOrdinal: 2,
                            message: {
                              createdBy: "user",
                              creationSource: "web",
                              messageId: MessageId.make("msg-acp-w2c4-2"),
                              text: "stale after persistent revoke",
                              attachments: [],
                            },
                            modelSelection: acpModel,
                            runtimePolicy: acpPolicy,
                          }),
                        );
                        expect(Exit.isFailure(acpStaleExit)).toBe(true);
                      }),
                    );
                  }).pipe(Effect.provide(supportLayer));
                }),
              ({ dispose }) => Effect.promise(() => dispose()),
            );
          }).pipe(Effect.provide(layerCore));
        } finally {
          resetGrantLifecycleForTesting();
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }).pipe(Effect.provide(NodeServicesCrypto.layer)),
  );
});
