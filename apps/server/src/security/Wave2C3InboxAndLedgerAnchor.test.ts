// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CoreInboxSnapshotSchema,
  EnvironmentHttpApi,
  LedgerAnchorResultSchema,
  LedgerVerifyReportSchema,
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
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CoreApprovalHttp from "./approvalHttp.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const DEV_TOKEN = "wave2c3-inbox-anchor-dev-token-long";

class InboxAnchorTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePairingCredential = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const decodeInboxSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreInboxSnapshotSchema),
);
const decodeVerifyReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(LedgerVerifyReportSchema),
);
const decodeAnchorResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(LedgerAnchorResultSchema),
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
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-3 server tests.");
  }
  return found;
}

function resolveSshKeygenExecutable(): string {
  if (hostPlatform === "win32") {
    const win32Candidate = "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe";
    if (NodeFS.existsSync(win32Candidate)) {
      return win32Candidate;
    }
  }
  return "ssh-keygen";
}

const runChild = Effect.fn("Wave2C3Test.runChild")(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd?: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(program, [...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      expect({ program, args, exitCode, stderr }).toMatchObject({ exitCode: 0 });
      return stdout;
    }),
  );
});

describe("Wave 2C-3 (C-19 ledger anchoring + C-14 Core Inbox HTTP)", () => {
  it.live(
    "enforces auth, exposes Core-backed Inbox snapshot, anchors via SSH-signed tag/note, and reports unanchored interval (LED-03, LED-05, INBOX-01)",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-wave2c3-"));
        const releaseCore = resolveReleaseCoreBinary();
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const repoDir = NodePath.join(tmpRoot, "anchor-repo");
        const keysDir = NodePath.join(tmpRoot, "keys");
        const signerIdentity = "founder@zain.test";

        try {
          NodeFS.mkdirSync(NodePath.join(repoDir, ".github"), { recursive: true });
          NodeFS.mkdirSync(keysDir, { recursive: true });

          const signingKeyPath = NodePath.join(keysDir, "founder_ed25519");
          yield* runChild(resolveSshKeygenExecutable(), [
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            signerIdentity,
            "-f",
            signingKeyPath,
          ]);
          const pubKey = NodeFS.readFileSync(`${signingKeyPath}.pub`, "utf8").trim();
          const allowedSignersPath = NodePath.join(repoDir, ".github", "allowed_signers");
          NodeFS.writeFileSync(
            allowedSignersPath,
            `${signerIdentity} namespaces="git" ${pubKey}\n`,
            "utf8",
          );

          yield* runChild("git", ["-C", repoDir, "init", "-q"]);
          yield* runChild("git", ["-C", repoDir, "config", "user.name", "Zain Founder"]);
          yield* runChild("git", ["-C", repoDir, "config", "user.email", signerIdentity]);
          NodeFS.writeFileSync(
            NodePath.join(repoDir, "README.md"),
            "wave2c3 anchor test\n",
            "utf8",
          );
          yield* runChild("git", ["-C", repoDir, "add", "."]);
          yield* runChild("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

          const absolutePathEntries = (process.env.PATH ?? process.env.Path ?? "")
            .split(NodePath.delimiter)
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0 && NodePath.isAbsolute(entry));
          const hostLayer = Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, {
              ...process.env,
              PATH: absolutePathEntries.join(NodePath.delimiter),
              Path: absolutePathEntries.join(NodePath.delimiter),
              ZAIN_CORE_PATH: releaseCore,
              ZAIN_CORE_DATA_ROOT: dataRoot,
              ZAIN_REQUIRE_CORE_MEDIATION: "1",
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
          ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-wave2c3-http-" })));

          const layerAuth = EnvironmentAuth.layer.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provide(layerConfig),
          );

          const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

          // Seed a pending approval + UNKNOWN reconciled dispatch in Core before HTTP queries.
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.setProjectPolicy({
              projectId: "proj-wave2c3-manual",
              mode: "manual",
            });
            const pending = yield* bridge.proposeEffect({
              projectId: "proj-wave2c3-manual",
              logicalOperationId: "op-wave2c3-pending",
              effectClass: "shell.exec",
              exactTarget: "git push origin main",
              inputDigest: "a".repeat(64),
              principalId: "acp:claude:sess-1",
              mediation: "MEDIATED",
              permissionMode: "manual",
              ttlMs: 600_000,
            });
            expect(pending.decision).toBe("REQUIRE_APPROVAL");

            yield* bridge.setProjectPolicy({
              projectId: "proj-wave2c3-auto",
              mode: "auto",
            });
            const allowed = yield* bridge.proposeEffect({
              projectId: "proj-wave2c3-auto",
              logicalOperationId: "op-wave2c3-unknown",
              effectClass: "fs.write",
              exactTarget: "dist/release-artifact.txt",
              inputDigest: "b".repeat(64),
              principalId: "acp:codex:sess-2",
              mediation: "MEDIATED",
              permissionMode: "auto",
            });
            expect(allowed.decision).toBe("ALLOW");
            yield* bridge.dispatchEffect({
              projectId: "proj-wave2c3-auto",
              grantId: allowed.grantId,
              executionIdentity: "runner-w2c3",
              expectedLogicalOperationId: "op-wave2c3-unknown",
            });
            yield* bridge.reconcileEffects({ mode: "process_loss" });
          }).pipe(Effect.provide(layerCore));

          const layerHttp = Layer.mergeAll(
            HttpApiBuilder.layer(InboxAnchorTestApi).pipe(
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
            getOrCreateRandom: () => Effect.die("Not used in Wave 2C-3 tests."),
            remove: () => Effect.void,
          });
          const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
            Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
          );

          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
            ({ handler }) =>
              Effect.tryPromise(async () => {
                // 1. Unauthenticated access must fail 401.
                const unauthInbox = await handler(
                  new Request("http://127.0.0.1/api/core/inbox"),
                  requestContext,
                );
                expect(unauthInbox.status).toBe(401);

                const unauthVerify = await handler(
                  new Request("http://127.0.0.1/api/core/ledger/verify", { method: "POST" }),
                  requestContext,
                );
                expect(unauthVerify.status).toBe(401);

                // Read-only session can read /api/core/inbox and /api/core/ledger/verify, but 403 on /api/core/ledger/anchor.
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
                const sessRes = await handler(
                  new Request("http://127.0.0.1/api/auth/browser-session", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: encodeJsonRecord({ credential: pairingBody.credential }),
                  }),
                  requestContext,
                );
                expect(sessRes.status).toBe(200);
                const readCookie = sessRes.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";

                const anchorForbidden = await handler(
                  new Request("http://127.0.0.1/api/core/ledger/anchor", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJsonRecord({
                      repoPath: repoDir,
                      signingKeyPath,
                      signerIdentity,
                    }),
                  }),
                  requestContext,
                );
                expect(anchorForbidden.status).toBe(403);

                // 2. GET /api/core/inbox returns Core-backed pending approval + unknown outcome.
                const inboxUrl = new URL("http://127.0.0.1/api/core/inbox");
                inboxUrl.searchParams.set("repoPath", repoDir);
                inboxUrl.searchParams.set("allowedSignersPath", allowedSignersPath);
                const inboxRes = await handler(
                  new Request(inboxUrl.toString(), { headers: { cookie: readCookie } }),
                  requestContext,
                );
                const inboxRaw = await inboxRes.text();
                expect(inboxRes.status, inboxRaw).toBe(200);
                const inbox = decodeInboxSnapshot(inboxRaw);
                expect(inbox.trustIndicator.coreMode).toBe("ENFORCE");
                expect(inbox.trustIndicator.ledgerIntegrity.valid).toBe(true);
                expect(inbox.trustIndicator.ledgerIntegrity.anchorStatus).toBe("UNANCHORED");
                expect(inbox.pendingApprovals.length).toBeGreaterThanOrEqual(1);
                const pendingItem = inbox.pendingApprovals[0]!;
                expect(pendingItem.exactTarget).toBe("git push origin main");
                expect(pendingItem.ledgerSeq).toBeGreaterThan(0);
                expect(pendingItem.ledgerHash).toMatch(/^[0-9a-f]{64}$/);
                expect(inbox.unknownOutcomes.length).toBeGreaterThanOrEqual(1);
                const unknownItem = inbox.unknownOutcomes[0]!;
                expect(unknownItem.outcomeState).toBe("UNKNOWN");
                expect(unknownItem.exactTarget).toBe("dist/release-artifact.txt");
                expect(unknownItem.ledgerSeq).toBeGreaterThan(0);
                expect(unknownItem.ledgerHash).toMatch(/^[0-9a-f]{64}$/);

                // 3. POST /api/core/ledger/verify before anchoring => UNANCHORED.
                const preVerifyRes = await handler(
                  new Request("http://127.0.0.1/api/core/ledger/verify", {
                    method: "POST",
                    headers: { "content-type": "application/json", cookie: readCookie },
                    body: encodeJsonRecord({ repoPath: repoDir, allowedSignersPath }),
                  }),
                  requestContext,
                );
                expect(preVerifyRes.status).toBe(200);
                const preVerify = decodeVerifyReport(await preVerifyRes.text());
                expect(preVerify.valid).toBe(true);
                expect(preVerify.anchorStatus).toBe("UNANCHORED");
                expect(preVerify.unanchoredEventCount).toBe(preVerify.headSeq);
                expect(preVerify.unanchoredChainTamperDetectable).toBe(false);

                // 4. POST /api/core/ledger/anchor => SSH-signed tag + note (`LED-05` ANCHORED_COMPLETE).
                const anchorRes = await handler(
                  new Request("http://127.0.0.1/api/core/ledger/anchor", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      repoPath: repoDir,
                      signingKeyPath,
                      signerIdentity,
                      allowedSignersPath,
                      attachGitNote: true,
                    }),
                  }),
                  requestContext,
                );
                expect(anchorRes.status).toBe(200);
                const anchor = decodeAnchorResult(await anchorRes.text());
                expect(anchor.tagName).toBe(`zain-ledger-anchor/seq-${preVerify.headSeq}`);
                expect(anchor.noteRef).toBe("refs/notes/zain-ledger-anchors");
                expect(anchor.headSeq).toBe(preVerify.headSeq);

                const completeVerifyRes = await handler(
                  new Request("http://127.0.0.1/api/core/ledger/verify", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({ repoPath: repoDir, allowedSignersPath }),
                  }),
                  requestContext,
                );
                expect(completeVerifyRes.status).toBe(200);
                const completeVerify = decodeVerifyReport(await completeVerifyRes.text());
                expect(completeVerify.valid).toBe(true);
                expect(completeVerify.anchorStatus).toBe("ANCHORED_COMPLETE");
                expect(completeVerify.anchoredThroughSeq).toBe(anchor.headSeq);
                expect(completeVerify.unanchoredEventCount).toBe(0);
                expect(completeVerify.unanchoredChainTamperDetectable).toBe(true);
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );

          // 5. Append another event after anchoring, then re-verify over HTTP (`LED-03` ANCHORED_PARTIAL).
          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.proposeEffect({
              projectId: "proj-wave2c3-manual",
              logicalOperationId: "op-wave2c3-post-anchor",
              effectClass: "fs.write",
              exactTarget: "src/post-anchor.ts",
              inputDigest: "c".repeat(64),
              principalId: "acp:claude:sess-1",
              mediation: "MEDIATED",
              permissionMode: "manual",
            });
          }).pipe(Effect.provide(layerCore));

          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
            ({ handler }) =>
              Effect.tryPromise(async () => {
                const partialVerifyRes = await handler(
                  new Request("http://127.0.0.1/api/core/ledger/verify", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({ repoPath: repoDir, allowedSignersPath }),
                  }),
                  requestContext,
                );
                expect(partialVerifyRes.status).toBe(200);
                const partialVerify = decodeVerifyReport(await partialVerifyRes.text());
                expect(partialVerify.valid).toBe(true);
                expect(partialVerify.anchorStatus).toBe("ANCHORED_PARTIAL");
                expect(partialVerify.unanchoredStartSeq).toBe(partialVerify.anchoredThroughSeq + 1);
                expect(partialVerify.unanchoredEventCount).toBeGreaterThanOrEqual(1);
                expect(partialVerify.unanchoredChainTamperDetectable).toBe(false);
                expect(partialVerify.integrityNotice).toContain(
                  `${partialVerify.unanchoredStartSeq}..${partialVerify.unanchoredEndSeq}`,
                );

                const partialInboxUrl = new URL("http://127.0.0.1/api/core/inbox");
                partialInboxUrl.searchParams.set("repoPath", repoDir);
                partialInboxUrl.searchParams.set("allowedSignersPath", allowedSignersPath);
                const partialInboxRes = await handler(
                  new Request(partialInboxUrl.toString(), {
                    headers: { authorization: `Bearer ${DEV_TOKEN}` },
                  }),
                  requestContext,
                );
                expect(partialInboxRes.status).toBe(200);
                const partialInbox = decodeInboxSnapshot(await partialInboxRes.text());
                expect(partialInbox.trustIndicator.ledgerIntegrity.anchorStatus).toBe(
                  "ANCHORED_PARTIAL",
                );
                expect(partialInbox.pendingApprovals.length).toBeGreaterThanOrEqual(2);
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer))),
  );
});
