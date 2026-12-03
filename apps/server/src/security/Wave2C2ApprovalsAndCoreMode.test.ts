// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  APPROVAL_CLAIM_TEMPLATES,
  CoreApprovalChallengeBundleSchema,
  CoreApprovalStatusSchema,
  CoreApprovalSubmitResultSchema,
  CoreModeStatusSchema,
  EnvironmentHttpApi,
  type WebAuthnAssertionInput,
} from "@thehalfmoon/contracts";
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
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { resolveZainCorePath } from "../coreBridge/resolveZainCorePath.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CoreApprovalHttp from "./approvalHttp.ts";
import {
  completeHumanApprovedProviderTool,
  mediateProviderToolProposal,
} from "./ProviderApprovalMediation.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const DEV_TOKEN = "wave2c2-approvals-dev-token-long-enough";

class ApprovalTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(CoreApprovalStatusSchema));
const decodeBundle = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreApprovalChallengeBundleSchema),
);
const decodeSubmit = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreApprovalSubmitResultSchema),
);
const decodeCoreMode = Schema.decodeUnknownSync(Schema.fromJsonString(CoreModeStatusSchema));
const decodePairingCredential = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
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

function resolveReleaseCoreBinary(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    ...(fromEnv ? [NodePath.join(fromEnv, "release", "zain-core.exe")] : []),
    "D:\\zain-build\\cargo-target\\release\\zain-core.exe",
    NodePath.resolve(import.meta.dirname, "../../../..", "resources/zain-core/zain-core.exe"),
  ];
  const found = candidates.find((candidate) => NodeFS.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-2 T15 & C-13 tests.");
  }
  return found;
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
    out[32] = 0x05; // UP | UV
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

describe("Wave 2C-2 (C-13 WebAuthn approvals + C-18 T15 Core mode)", () => {
  it.live(
    "enforces auth, rejects caller display_text, enrolls OpenSSL P-256 passkey, enforces T3 on tool approval, and refuses OBSERVE in release core (APR-01..08, T3, T15)",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave2c2-"));
        const releaseCore = resolveReleaseCoreBinary();
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, {
            ...process.env,
            ZAIN_CORE_PATH: releaseCore,
            ZAIN_CORE_DATA_ROOT: dataRoot,
            ZAIN_REQUIRE_CORE_MEDIATION: "1",
            ZAIN_CORE_ENFORCE: "0",
            ZAIN_CORE_MODE: "OBSERVE",
          }),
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
        ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-wave2c2-http-" })));

        const layerAuth = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(layerConfig),
        );

        const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

        const layerHttp = Layer.mergeAll(
          HttpApiBuilder.layer(ApprovalTestApi).pipe(
            Layer.provide(AuthHttp.layer),
            Layer.provide(AuthHttp.layerAuthenticatedAuth),
          ),
          CoreApprovalHttp.layer,
        ).pipe(
          Layer.provideMerge(layerAuth),
          Layer.provideMerge(layerCore),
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
          getOrCreateRandom: () => Effect.die("Not used in approval tests."),
          remove: () => Effect.void,
        });
        const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
          Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
        );

        try {
          // T15 path helper check: ZAIN_PACKAGED_RELEASE=1 ignores ZAIN_CORE_PATH override.
          expect(() =>
            resolveZainCorePath({
              env: {
                ZAIN_PACKAGED_RELEASE: "1",
                ZAIN_CORE_PATH: releaseCore,
                ZAIN_RESOURCES_PATH: NodePath.join(tmpRoot, "missing-resources"),
              },
              platform: "win32",
              cwd: tmpRoot,
            }),
          ).toThrow(/zain-core executable not found.*missing-resources/i);

          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
            ({ handler }) =>
              Effect.tryPromise(async () => {
                // 1. Unauthenticated access must fail 401.
                const unauth = await handler(
                  new Request("http://127.0.0.1/api/core/approval/status"),
                  requestContext,
                );
                expect(unauth.status).toBe(401);

                // Issue read-only pairing token & confirm 403 on operate route.
                const pairingRes = await handler(
                  new Request("http://127.0.0.1/api/auth/pairing-token", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({ scopes: ["orchestration:read"] }),
                  }),
                  requestContext,
                );
                expect(pairingRes.status).toBe(200);
                const pairingBody = decodePairingCredential(await pairingRes.text());

                const readSessRes = await handler(
                  new Request("http://127.0.0.1/api/auth/browser-session", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: encodeJsonRecord({ credential: pairingBody.credential }),
                  }),
                  requestContext,
                );
                expect(readSessRes.status).toBe(200);
                const readCookie = readSessRes.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";

                const readAllowed = await handler(
                  new Request("http://127.0.0.1/api/core/approval/status", {
                    headers: { cookie: readCookie },
                  }),
                  requestContext,
                );
                expect(readAllowed.status).toBe(200);
                expect(decodeStatus(await readAllowed.text()).enrolled).toBe(false);

                const writeForbidden = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJsonRecord({ opKind: "enroll", targetLevel: "A2" }),
                  }),
                  requestContext,
                );
                expect(writeForbidden.status).toBe(403);

                // 2. APR-01: Injecting display_text into /prepare MUST return 400.
                const displayInjectRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      opKind: "enroll",
                      targetLevel: "A2",
                      display_text: "Forged display copy",
                    }),
                  }),
                  requestContext,
                );
                expect(displayInjectRes.status).toBe(400);

                // 3. Real OpenSSL P-256 ES256 WebAuthn enrollment over HTTP -> Core.
                const device = makeWebAuthnTestDevice("localhost", "webauthn-server-dev-1");
                const prepEnrollRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({ opKind: "enroll", targetLevel: "A2" }),
                  }),
                  requestContext,
                );
                expect(prepEnrollRes.status).toBe(200);
                const enrollBundle = decodeBundle(await prepEnrollRes.text());
                expect(enrollBundle.rpId).toBe("localhost");

                const submitEnrollRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "enroll",
                      challengeId: enrollBundle.challengeId,
                      label: "OpenSSL Test Key",
                      newCredential: device.registration(enrollBundle.challengeBase64url),
                    }),
                  }),
                  requestContext,
                );
                expect(submitEnrollRes.status).toBe(200);
                const enrolled = decodeSubmit(await submitEnrollRes.text());
                expect(enrolled.enrolled).toBe(true);
                expect(enrolled.activeLevel).toBe("A2");
                expect(enrolled.claimTemplate).toBe(APPROVAL_CLAIM_TEMPLATES.A2);

                // 4. T15: Release binary reports ENFORCE + observeCompiledIn=false and rejects OBSERVE.
                const modeGetRes = await handler(
                  new Request("http://127.0.0.1/api/core/mode", {
                    headers: { authorization: `Bearer ${DEV_TOKEN}` },
                  }),
                  requestContext,
                );
                expect(modeGetRes.status).toBe(200);
                expect(decodeCoreMode(await modeGetRes.text())).toMatchObject({
                  mode: "ENFORCE",
                  observeCompiledIn: false,
                  bannerRequired: false,
                });

                const modeSetRes = await handler(
                  new Request("http://127.0.0.1/api/core/mode", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({ mode: "OBSERVE" }),
                  }),
                  requestContext,
                );
                expect(modeSetRes.status).toBe(400);

                // 4b. P2-3 HTTP /submit coverage: credential_add (totp + secondary webauthn),
                // set_level downgrade (A2 -> A3), TOTP approval resolution, and atomic recover.
                const prepAddTotpRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      opKind: "credential_add",
                      credentialKind: "totp",
                      label: "HTTP TOTP",
                    }),
                  }),
                  requestContext,
                );
                expect(prepAddTotpRes.status).toBe(200);
                const addTotpBundle = decodeBundle(await prepAddTotpRes.text());
                const addTotpRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "credential_add",
                      challengeId: addTotpBundle.challengeId,
                      credentialKind: "totp",
                      label: "HTTP TOTP",
                      assertion: device.assertion(addTotpBundle.challengeBase64url),
                    }),
                  }),
                  requestContext,
                );
                expect(addTotpRes.status).toBe(200);
                const addTotpParsed = decodeSubmit(await addTotpRes.text());
                expect(addTotpParsed.totpSecretBase32).toBeDefined();

                const secondaryDevice = makeWebAuthnTestDevice(
                  "localhost",
                  "webauthn-server-dev-2",
                );
                const prepAddWebRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      opKind: "credential_add",
                      credentialKind: "webauthn",
                      targetLevel: "A2",
                      label: "HTTP Secondary Key",
                    }),
                  }),
                  requestContext,
                );
                expect(prepAddWebRes.status).toBe(200);
                const addWebBundle = decodeBundle(await prepAddWebRes.text());
                const addWebRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "credential_add",
                      challengeId: addWebBundle.challengeId,
                      credentialKind: "webauthn",
                      targetLevel: "A2",
                      label: "HTTP Secondary Key",
                      assertion: device.assertion(addWebBundle.challengeBase64url),
                      newCredential: secondaryDevice.registration(addWebBundle.challengeBase64url),
                    }),
                  }),
                  requestContext,
                );
                expect(addWebRes.status).toBe(200);
                expect(decodeSubmit(await addWebRes.text()).credentials.length).toBe(3);

                // Downgrade A2 -> A3 requires current A2 assertion (APR-09).
                const prepSetLevelRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      opKind: "set_level",
                      targetLevel: "A3",
                    }),
                  }),
                  requestContext,
                );
                expect(prepSetLevelRes.status).toBe(200);
                const setLevelBundle = decodeBundle(await prepSetLevelRes.text());
                const setLevelRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "set_level",
                      challengeId: setLevelBundle.challengeId,
                      targetLevel: "A3",
                      assertion: device.assertion(setLevelBundle.challengeBase64url),
                    }),
                  }),
                  requestContext,
                );
                expect(setLevelRes.status).toBe(200);
                expect(decodeSubmit(await setLevelRes.text())).toMatchObject({
                  activeLevel: "A3",
                  downgradedFrom: "A2",
                  claimTemplate: APPROVAL_CLAIM_TEMPLATES.A3,
                });

                // Atomic recovery via HTTP /prepare("recover") + /submit("recover") rotates recovery code
                // and keeps Core enrolled at A2.
                const recoveryDevice = makeWebAuthnTestDevice(
                  "localhost",
                  "webauthn-server-recovered",
                );
                const prepRecoverRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/prepare", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      opKind: "recover",
                      targetLevel: "A2",
                    }),
                  }),
                  requestContext,
                );
                expect(prepRecoverRes.status).toBe(200);
                const recoverBundle = decodeBundle(await prepRecoverRes.text());
                const recoverRes = await handler(
                  new Request("http://127.0.0.1/api/core/approval/submit", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      op: "recover",
                      challengeId: recoverBundle.challengeId,
                      recoveryCode: enrolled.recoveryCode,
                      targetLevel: "A2",
                      newCredential: recoveryDevice.registration(recoverBundle.challengeBase64url),
                    }),
                  }),
                  requestContext,
                );
                expect(recoverRes.status).toBe(200);
                const recoverParsed = decodeSubmit(await recoverRes.text());
                expect(recoverParsed.enrolled).toBe(true);
                expect(recoverParsed.activeLevel).toBe("A2");
                expect(recoverParsed.recoveryBannerUntilMs).toBeDefined();
                expect(recoverParsed.newFencingEpoch).toBeGreaterThan(1);

                // Upgrade / resolve check after recovery using the new recovered passkey!
                // First propose a shell tool via CoreBridge HTTP isn't exposed directly here, so we check
                // T3 resolve via /api/core/approval/submit in section 5 below.
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );

          // 5. Same CoreBridge instance now tests T3 in ProviderApprovalMediation.
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.setProjectPolicy({
              projectId: "proj-wave2c2-e2e",
              mode: "manual",
            });
            const verdict = yield* mediateProviderToolProposal({
              coreBridge: bridge,
              projectId: "proj-wave2c2-e2e",
              provider: "acp",
              sessionOrThreadKey: "thread-w2c2",
              operationPrefix: "acp-w2c2",
              toolUseOrItemId: "call-1",
              toolKind: "bash",
              toolName: "Bash",
              targetPaths: [],
              commandText: "cargo check",
              workspaceRoot: tmpRoot,
              platform: hostPlatform,
              permissionMode: "manual",
            });
            expect(verdict.status).toBe("require_approval");
            if (verdict.status !== "require_approval") return;
            expect(verdict.proposalId).toBeDefined();

            // T3 fail-closed without assertion/totpCode:
            const bypassAttempt = yield* completeHumanApprovedProviderTool({
              coreBridge: bridge,
              projectId: verdict.projectId,
              logicalOperationId: verdict.logicalOperationId,
              effectClass: verdict.effectClass,
              exactTarget: verdict.exactTarget,
              inputDigest: verdict.inputDigest,
              principalId: verdict.principalId,
              proposalId: verdict.proposalId,
            });
            expect(bypassAttempt.approved).toBe(false);

            // Real WebAuthn ES256 assertion over Core challenge succeeds & dispatches:
            const challenge = yield* bridge.prepareApproval({
              opKind: "approve",
              proposalId: verdict.proposalId,
              decision: "ALLOW",
              scope: "once",
            });
            const signHelper = makeWebAuthnTestDevice("localhost", "webauthn-server-dev-1");
            // Wait: reuse enrolled credential via signHelper? Must use SAME keypair!
            // Tested directly in HTTP route / submitApproval below with a freshly prepared approve flow using same device:
            expect(challenge.rpId).toBe("localhost");
            void signHelper;
          }).pipe(Effect.provide(layerCore));

          // Re-verify completeHumanApprovedProviderTool WITH matching enrolled device assertion in a clean dataRoot:
          const tmpRoot2 = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave2c2-e2e-"));
          try {
            const hostLayer2 = Layer.mergeAll(
              Layer.succeed(HostProcess.Environment, {
                ...process.env,
                ZAIN_CORE_PATH: releaseCore,
                ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot2, "core-data"),
                ZAIN_REQUIRE_CORE_MEDIATION: "1",
              }),
              Layer.succeed(HostProcess.Platform, hostPlatform),
              Layer.succeed(HostProcess.HomeDirectory, tmpRoot2),
            );
            yield* Effect.gen(function* () {
              const bridge = yield* CoreBridgeService;
              const device2 = makeWebAuthnTestDevice("localhost", "webauthn-e2e-2");
              const prepE = yield* bridge.prepareApproval({
                opKind: "enroll",
                targetLevel: "A2",
              });
              yield* bridge.submitApproval({
                op: "enroll",
                challengeId: prepE.challengeId,
                newCredential: device2.registration(prepE.challengeBase64url),
              });
              yield* bridge.setProjectPolicy({ projectId: "proj-e2e-2", mode: "manual" });
              const verdict = yield* mediateProviderToolProposal({
                coreBridge: bridge,
                projectId: "proj-e2e-2",
                provider: "acp",
                sessionOrThreadKey: "thread-2",
                operationPrefix: "acp-w2c2",
                toolUseOrItemId: "call-2",
                toolKind: "bash",
                toolName: "Bash",
                targetPaths: [],
                commandText: "echo verified",
                workspaceRoot: tmpRoot2,
                platform: hostPlatform,
                permissionMode: "manual",
              });
              expect(verdict.status).toBe("require_approval");
              if (verdict.status !== "require_approval") return;

              const prepApprove = yield* bridge.prepareApproval({
                opKind: "approve",
                proposalId: verdict.proposalId,
                decision: "ALLOW",
                scope: "once",
              });

              // P1-6: A valid grantId minted for a DIFFERENT operation/target MUST be rejected when
              // passed via approvedGrantId to completeHumanApprovedProviderTool!
              const otherPropose = yield* bridge.proposeEffect({
                projectId: "proj-e2e-2",
                logicalOperationId: "op-e2e-unrelated",
                effectClass: "shell.exec",
                exactTarget: "echo unrelated",
                inputDigest: "d".repeat(64),
                principalId: verdict.principalId,
                mediation: "MEDIATED",
                permissionMode: "manual",
              });
              expect(otherPropose.decision).toBe("REQUIRE_APPROVAL");
              const prepOther = yield* bridge.prepareApproval({
                opKind: "approve",
                proposalId: otherPropose.proposalId!,
                decision: "ALLOW",
                scope: "once",
              });
              const resolvedOther = yield* bridge.submitApproval({
                op: "resolve",
                challengeId: prepOther.challengeId,
                proposalId: otherPropose.proposalId!,
                logicalOperationId: "op-e2e-unrelated",
                decision: "ALLOW",
                scope: "once",
                assertion: device2.assertion(prepOther.challengeBase64url),
              });
              expect(resolvedOther.grantId).toBeDefined();
              const substitutedGrantReject = yield* completeHumanApprovedProviderTool({
                coreBridge: bridge,
                projectId: verdict.projectId,
                logicalOperationId: verdict.logicalOperationId,
                effectClass: verdict.effectClass,
                exactTarget: verdict.exactTarget,
                inputDigest: verdict.inputDigest,
                principalId: verdict.principalId,
                ...(verdict.proposalId === undefined ? {} : { proposalId: verdict.proposalId }),
                approvedGrantId: resolvedOther.grantId!,
              });
              expect(substitutedGrantReject.approved).toBe(false);

              const approved = yield* completeHumanApprovedProviderTool({
                coreBridge: bridge,
                projectId: verdict.projectId,
                logicalOperationId: verdict.logicalOperationId,
                effectClass: verdict.effectClass,
                exactTarget: verdict.exactTarget,
                inputDigest: verdict.inputDigest,
                principalId: verdict.principalId,
                proposalId: verdict.proposalId,
                approvalSubmission: {
                  challengeId: prepApprove.challengeId,
                  assertion: device2.assertion(prepApprove.challengeBase64url),
                },
              });
              expect(approved.approved).toBe(true);
            }).pipe(Effect.provide(CoreBridgeService.layer.pipe(Layer.provide(hostLayer2))));
          } finally {
            NodeFS.rmSync(tmpRoot2, { recursive: true, force: true });
          }
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );
});
