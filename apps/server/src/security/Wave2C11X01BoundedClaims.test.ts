// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  APPROVAL_CLAIM_TEMPLATES,
  CoreInboxSnapshotSchema,
  EnvironmentHttpApi,
  R1BoundedClaimsStatementSchema,
  R1_BASE_NOT_CLAIMED,
  generateR1BoundedClaimsStatement,
  verifyR1BoundedClaimsCompliance,
  type ApprovalDisplayLevel,
  type CoreOperatingMode,
  type CoreTrustIndicator,
} from "@thehalfmoon/contracts";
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

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService, type CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CoreApprovalHttp from "./approvalHttp.ts";
import {
  R1_QUALIFICATION_MANIFEST,
  R1QualificationManifestOverride,
  renderR1BoundedClaimsMarkdown,
  type R1QualificationManifestOverrideShape,
} from "./R1QualificationManifest.ts";

class BoundedClaimsTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.auth,
) {}

const DEV_TOKEN = "wave2c11-bounded-claims-dev-token-long";
const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePairingCredential = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const decodeBoundedClaimsStatement = Schema.decodeUnknownSync(
  Schema.fromJsonString(R1BoundedClaimsStatementSchema),
);
const decodeInboxSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(CoreInboxSnapshotSchema),
);

function makeTrustPosture(options?: {
  readonly coreMode?: CoreOperatingMode;
  readonly activeLevel?: ApprovalDisplayLevel;
  readonly enrolled?: boolean;
}): CoreTrustIndicator {
  const activeLevel = options?.activeLevel ?? "A2";
  const enrolled = options?.enrolled ?? activeLevel !== "UNENROLLED";
  const coreMode = options?.coreMode ?? "ENFORCE";
  return {
    coreMode,
    observeCompiledIn: coreMode === "OBSERVE",
    bannerRequired: coreMode === "OBSERVE" || !enrolled,
    enrolled,
    activeLevel,
    claimTemplate: APPROVAL_CLAIM_TEMPLATES[activeLevel],
    mediationSummary:
      "Mediated effects decided by Core; shells and CLI agents have UNKNOWN coverage.",
    ledgerIntegrity: {
      valid: true,
      eventCount: 4,
      headSeq: 4,
      headHash: "a".repeat(64),
      anchorStatus: "ANCHORED_COMPLETE",
      anchoredThroughSeq: 4,
      anchoredHeadHash: "a".repeat(64),
      anchoredAtMs: 1_733_500_000_000,
      anchoredTag: "zain-ledger-anchor/seq-4",
      unanchoredEventCount: 0,
      unanchoredChainTamperDetectable: true,
      integrityNotice: "Anchored cleanly through seq 4.",
      invalidAnchorTags: [],
    },
  };
}

describe("Wave 2C-11 X-01 R1 Bounded-Claims Generator, HTTP Routes, CLM-01/CLM-02 & Docs Parity", () => {
  it("CLM-01: generates claims solely from passing PEM cells and fails mutation control if static copy is emitted", () => {
    const failingCells = ["PEM-CLA-02", "PEM-CDX-02", "PEM-ACP-02"] as const;

    for (const failingId of failingCells) {
      const cells = R1_QUALIFICATION_MANIFEST.cells.map((cell) =>
        cell.cellId === failingId ? { ...cell, status: "FAIL" as const } : cell,
      );
      const targetOp = cells.find((c) => c.cellId === failingId)!.operationLabel;
      const input = {
        coreMode: "ENFORCE" as const,
        enrolled: true,
        activeLevel: "A2" as const,
        cells,
        subsystems: R1_QUALIFICATION_MANIFEST.subsystems,
      };
      const statement = generateR1BoundedClaimsStatement(input);
      expect(statement.failingCellIds).toEqual([failingId]);
      expect(statement.claimedOperations).not.toContain(targetOp);
      expect(statement.unclaimedOperations).toContain(targetOp);
      expect(statement.clauses[0]?.text).not.toContain(targetOp);
      expect(verifyR1BoundedClaimsCompliance(statement, input).ok).toBe(true);

      // Single-guard mutation control (CLM-01)
      const mutated = generateR1BoundedClaimsStatement(input, {
        mutationStaticClaimText: true,
      });
      const mutatedCheck = verifyR1BoundedClaimsCompliance(mutated, input);
      expect(mutatedCheck.ok).toBe(false);
      expect(mutatedCheck.violations.some((v) => v.includes("CLM-01 violation"))).toBe(true);
    }

    // Grant lifecycle failure withholds Clause 2
    const grantFailCells = R1_QUALIFICATION_MANIFEST.cells.map((cell) =>
      cell.cellId === "PEM-GEN-01" ? { ...cell, status: "FAIL" as const } : cell,
    );
    const grantFailInput = {
      coreMode: "ENFORCE" as const,
      enrolled: true,
      activeLevel: "A2" as const,
      cells: grantFailCells,
      subsystems: R1_QUALIFICATION_MANIFEST.subsystems,
    };
    const grantFailStmt = generateR1BoundedClaimsStatement(grantFailInput);
    expect(grantFailStmt.clauses[1]?.claimed).toBe(false);
    expect(verifyR1BoundedClaimsCompliance(grantFailStmt, grantFailInput).ok).toBe(true);
  });

  it("CLM-02: selects exact active-level 17 §4.5 template and fails mutation control if fixed A1 text is emitted", () => {
    for (const level of ["A1", "A2", "A3", "UNENROLLED"] as const) {
      const input = {
        coreMode: "ENFORCE" as const,
        enrolled: level !== "UNENROLLED",
        activeLevel: level,
        cells: R1_QUALIFICATION_MANIFEST.cells,
        subsystems: R1_QUALIFICATION_MANIFEST.subsystems,
      };
      const statement = generateR1BoundedClaimsStatement(input);
      expect(statement.approvalClaimText).toBe(APPROVAL_CLAIM_TEMPLATES[level]);
      expect(verifyR1BoundedClaimsCompliance(statement, input).ok).toBe(true);
    }

    // Single-guard mutation control (CLM-02)
    for (const level of ["A2", "A3"] as const) {
      const input = {
        coreMode: "ENFORCE" as const,
        enrolled: true,
        activeLevel: level,
        cells: R1_QUALIFICATION_MANIFEST.cells,
        subsystems: R1_QUALIFICATION_MANIFEST.subsystems,
      };
      const mutated = generateR1BoundedClaimsStatement(input, {
        mutationFixedA1Template: true,
      });
      const check = verifyR1BoundedClaimsCompliance(mutated, input);
      expect(check.ok).toBe(false);
      expect(check.violations.some((v) => v.includes("CLM-02 violation"))).toBe(true);
    }
  });

  it.live(
    "HTTP /api/core/bounded-claims & /api/core/inbox enforce auth, live approval-level switching, failing PEM omission, OBSERVE suspension, and 503 fail-closed when Core is missing",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c11-x01-"));
        try {
          let activePosture: CoreTrustIndicator | Error = makeTrustPosture({ activeLevel: "A2" });
          let manifestOverride: R1QualificationManifestOverrideShape = {};
          let lastInboxQuery: Record<string, unknown> | undefined;

          const mockCoreBridge = {
            inboxSnapshot: (query: Record<string, unknown>) => {
              lastInboxQuery = query;
              if (activePosture instanceof Error) {
                return Effect.fail(activePosture);
              }
              return Effect.succeed({
                generatedAtMs: 1_733_500_005_000,
                trustIndicator: activePosture,
                pendingApprovals: [],
                unknownOutcomes: [],
                expiredItems: [],
                recentOutcomes: [],
              });
            },
          } as unknown as CoreBridgeServiceShape;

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
                if (existing) {
                  return existing;
                }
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
          ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c11-x01-" })));

          const layerManagedPolicy = ManagedPolicy.layerTest();
          const layerAuth = EnvironmentAuth.layer.pipe(
            Layer.provide(layerManagedPolicy),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, inMemorySecretStore)),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provide(layerConfig),
          );
          const layerHttp = Layer.mergeAll(
            HttpApiBuilder.layer(BoundedClaimsTestApi).pipe(
              Layer.provide(AuthHttp.layer),
              Layer.provide(AuthHttp.layerAuthenticatedAuth),
            ),
            CoreApprovalHttp.layer,
          ).pipe(
            Layer.provideMerge(layerAuth),
            Layer.provideMerge(layerManagedPolicy),
            Layer.provideMerge(Layer.succeed(CoreBridgeService, mockCoreBridge)),
            Layer.provideMerge(
              Layer.succeed(ServerSecretStore.ServerSecretStore, inMemorySecretStore),
            ),
            Layer.provideMerge(
              Layer.succeed(R1QualificationManifestOverride, {
                get cells() {
                  return manifestOverride.cells;
                },
                get subsystems() {
                  return manifestOverride.subsystems;
                },
                get generatorOptions() {
                  return manifestOverride.generatorOptions;
                },
              }),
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
                // 1. Unauthenticated requests must fail 401.
                const unauthClaims = await handler(
                  new Request("http://127.0.0.1/api/core/bounded-claims"),
                  requestContext,
                );
                expect(unauthClaims.status).toBe(401);

                // Exchange dev bearer token for pairing cookie.
                const pairingResp = await handler(
                  new Request("http://127.0.0.1/api/auth/pairing-token", {
                    method: "POST",
                    headers: {
                      authorization: `Bearer ${DEV_TOKEN}`,
                      "content-type": "application/json",
                    },
                    body: encodeJsonRecord({ role: "owner", scopes: ["orchestration:read"] }),
                  }),
                  requestContext,
                );
                expect(pairingResp.status).toBe(200);
                const pairing = decodePairingCredential(await pairingResp.text());
                const sessionResp = await handler(
                  new Request("http://127.0.0.1/api/auth/browser-session", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: encodeJsonRecord({ credential: pairing.credential }),
                  }),
                  requestContext,
                );
                expect(sessionResp.status).toBe(200);
                const cookieHeader = sessionResp.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "";
                expect(cookieHeader.length).toBeGreaterThan(0);

                // 2. Live A2 claim check + security headers + repoPath/allowedSignersPath forwarding.
                const claimsA2Resp = await handler(
                  new Request(
                    "http://127.0.0.1/api/core/bounded-claims?repoPath=%2Ftmp%2Frepo&allowedSignersPath=%2Ftmp%2Fsigners",
                    {
                      headers: { cookie: cookieHeader },
                    },
                  ),
                  requestContext,
                );
                expect(claimsA2Resp.status).toBe(200);
                expect(claimsA2Resp.headers.get("cache-control")).toBe("private, no-store");
                expect(claimsA2Resp.headers.get("x-content-type-options")).toBe("nosniff");
                expect(lastInboxQuery).toEqual({
                  repoPath: "/tmp/repo",
                  allowedSignersPath: "/tmp/signers",
                  limit: 1,
                });
                const claimsA2 = decodeBoundedClaimsStatement(await claimsA2Resp.text());
                expect(claimsA2.activeLevel).toBe("A2");
                expect(claimsA2.approvalClaimText).toBe(APPROVAL_CLAIM_TEMPLATES.A2);
                expect(claimsA2.passingCellIds).toHaveLength(18);

                // 3. Switch to A3 + failing PEM-CLA-02 cell -> both /api/core/bounded-claims and /api/core/inbox reflect both!
                activePosture = makeTrustPosture({ activeLevel: "A3" });
                manifestOverride = {
                  cells: R1_QUALIFICATION_MANIFEST.cells.map((cell) =>
                    cell.cellId === "PEM-CLA-02" ? { ...cell, status: "FAIL" as const } : cell,
                  ),
                };
                const inboxResp = await handler(
                  new Request("http://127.0.0.1/api/core/inbox", {
                    headers: { cookie: cookieHeader },
                  }),
                  requestContext,
                );
                expect(inboxResp.status).toBe(200);
                const inboxSnapshot = decodeInboxSnapshot(await inboxResp.text());
                const liveClaims = inboxSnapshot.trustIndicator.boundedClaims;
                expect(liveClaims).toBeDefined();
                expect(liveClaims?.activeLevel).toBe("A3");
                expect(liveClaims?.approvalClaimText).toBe(APPROVAL_CLAIM_TEMPLATES.A3);
                expect(liveClaims?.failingCellIds).toEqual(["PEM-CLA-02"]);
                expect(liveClaims?.claimedOperations).not.toContain(
                  "Claude Bash launch (PreToolUse)",
                );

                // 4. OBSERVE mode suspends enforcement claims.
                manifestOverride = {};
                activePosture = makeTrustPosture({ coreMode: "OBSERVE", activeLevel: "A2" });
                const observeResp = await handler(
                  new Request("http://127.0.0.1/api/core/bounded-claims", {
                    headers: { cookie: cookieHeader },
                  }),
                  requestContext,
                );
                expect(observeResp.status).toBe(200);
                const observeClaims = decodeBoundedClaimsStatement(await observeResp.text());
                expect(observeClaims.clauses[0]?.claimed).toBe(false);
                expect(observeClaims.clauses[1]?.claimed).toBe(false);
                expect(observeClaims.renderedText).toContain(
                  "[OBSERVE MODE: ENFORCEMENT SUSPENDED]",
                );

                // 5. Core unavailable fails closed with HTTP 503.
                activePosture = new CoreBridgeError("core_missing", "Trusted Core missing");
                const downResp = await handler(
                  new Request("http://127.0.0.1/api/core/bounded-claims", {
                    headers: { cookie: cookieHeader },
                  }),
                  requestContext,
                );
                expect(downResp.status).toBe(503);
              }),
            ({ dispose }) => Effect.promise(() => dispose()),
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServicesCrypto.layer)),
  );

  it("verifies R1_BOUNDED_CLAIMS_STATEMENT.md matches generator output and all manifest evidence files exist", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
    const docPath = NodePath.join(
      repoRoot,
      "docs",
      "zain-master-plan",
      "work",
      "R1_BOUNDED_CLAIMS_STATEMENT.md",
    );
    expect(NodeFS.existsSync(docPath)).toBe(true);
    const existing = NodeFS.readFileSync(docPath, "utf8").replace(/\r\n/gu, "\n");
    expect(existing).toBe(renderR1BoundedClaimsMarkdown());
    expect(existing).toContain(R1_BASE_NOT_CLAIMED);
    expect(existing).toContain(APPROVAL_CLAIM_TEMPLATES.A1);
    expect(existing).toContain(APPROVAL_CLAIM_TEMPLATES.A2);
    expect(existing).toContain(APPROVAL_CLAIM_TEMPLATES.A3);

    for (const cell of R1_QUALIFICATION_MANIFEST.cells) {
      expect(NodeFS.existsSync(NodePath.join(repoRoot, cell.evidenceRef))).toBe(true);
    }
    for (const evidenceRef of Object.values(R1_QUALIFICATION_MANIFEST.subsystemEvidenceRefs)) {
      expect(NodeFS.existsSync(NodePath.join(repoRoot, evidenceRef))).toBe(true);
    }
  });
});
