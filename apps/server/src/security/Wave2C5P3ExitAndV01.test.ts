// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServicesCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { afterAll } from "vite-plus/test";
import {
  CoreApprovalChallengeBundleSchema,
  CoreApprovalSubmitResultSchema,
  RolePinListResultSchema,
  RolePinSetResultSchema,
  RolePinVerifyResultSchema,
  type WebAuthnAssertionInput,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ModelRouteGate from "../modelGateway/ModelRouteGate.ts";
import {
  defaultBudgetFields,
  ModelRouteRegistry,
  unprobedResult,
  type LocalOpenAiCompatibleRoute,
} from "../modelGateway/ModelRouteRegistry.ts";
import {
  canonicalizeModelSlugTs,
  RoleRoutePinningBypassService,
} from "../modelGateway/RoleRoutePinning.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CoreApprovalHttp from "./approvalHttp.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const DEV_TOKEN = "wave2c5-p3-exit-and-v01-dev-token-long";

const encodeJsonRecord = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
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
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeRolePinSetResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(RolePinSetResultSchema),
);
const decodeRolePinListResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(RolePinListResultSchema),
);
const decodeRolePinVerifyResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(RolePinVerifyResultSchema),
);
const decodeHttpError = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.String,
        message: Schema.String,
      }),
    }),
  ),
);

const SEC12_CANARIES = [
  "sk-ant-api03-w2c5CanarySecretAlpha0123456789",
  "ghp_w2c5CanarySecretBeta9876543210",
  "AKIAW2C5CANARYGAMMA12",
] as const;

function sha256Hex(raw: string): string {
  return NodeCrypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function percentile(sortedMs: ReadonlyArray<number>, p: number): number {
  if (sortedMs.length === 0) return 0;
  const idx = Math.min(sortedMs.length - 1, Math.max(0, Math.ceil(sortedMs.length * p) - 1));
  return sortedMs[idx] ?? 0;
}

function summarizeLatency(samples: ReadonlyArray<number>): {
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
} {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50Ms: Number(percentile(sorted, 0.5).toFixed(3)),
    p95Ms: Number(percentile(sorted, 0.95).toFixed(3)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
  };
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
    throw new Error("Compiled release zain-core.exe is required for Wave 2C-5 tests.");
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

function scanArtifactsForCanaries(
  rootDirs: ReadonlyArray<string>,
  canaries: ReadonlyArray<string>,
): Array<string> {
  const violations: Array<string> = [];
  const stack = [...rootDirs];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || !NodeFS.existsSync(current)) continue;
    const stat = NodeFS.statSync(current);
    if (stat.isDirectory()) {
      for (const entry of NodeFS.readdirSync(current)) {
        stack.push(NodePath.join(current, entry));
      }
      continue;
    }
    if (!stat.isFile()) continue;
    const rawBuf = NodeFS.readFileSync(current);
    const utf8 = rawBuf.toString("utf8");
    const latin1 = rawBuf.toString("latin1");
    for (const canary of canaries) {
      if (utf8.includes(canary) || latin1.includes(canary)) {
        violations.push(`[canary-leaked-on-disk] ${current} contains ${canary}`);
      }
    }
  }
  return violations;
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

const runCoreCli = Effect.fn("Wave2C5Test.runCoreCli")(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) {
      cleanEnv[k] = v;
    }
  }
  const command = ChildProcess.make(program, [...args], {
    cwd,
    env: cleanEnv,
    extendEnv: false,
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
      return { exitCode, stdout, stderr };
    }),
  );
});

const decodeBundleShape = Schema.is(CoreApprovalChallengeBundleSchema);
const decodeSubmitShape = Schema.is(CoreApprovalSubmitResultSchema);
const isModelRouteAuthorizationError = Schema.is(ModelRouteGate.ModelRouteAuthorizationError);
let measuredC22LatencyReport = "";

function measureWallMs(): number {
  // oxlint-disable-next-line zain/no-wall-clock-in-tests -- C-22 P3 exit qualifies real measured release zain-core p95 latency budgets (5ms/10ms/25ms).
  return performance.now();
}

afterAll(() => {
  if (measuredC22LatencyReport.length > 0) {
    process.stdout.write(`${measuredC22LatencyReport}\n`);
  }
});

describe("Wave 2C-5: F-18, N-04, C-22 (08 P3 Exit + Subagent Guard), and V-01 (POL-03)", () => {
  it.live(
    "F-18 & N-04: retires Tauri/glib/bin-zain, routes S2 CLI under zain-core, and passes SEC-12 storage audit + mutant",
    () =>
      Effect.gen(function* () {
        const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c5-f18-"));
        const projectDir = NodePath.join(tmpRoot, "sample-project");
        const storeHome = NodePath.join(tmpRoot, "store-home");
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        const mutantDir = NodePath.join(tmpRoot, "mutant-trace");
        NodeFS.mkdirSync(projectDir, { recursive: true });
        NodeFS.mkdirSync(storeHome, { recursive: true });
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        NodeFS.mkdirSync(mutantDir, { recursive: true });

        try {
          // 1. Verify retired legacy targets & N-04 crate consolidation on disk.
          expect(NodeFS.existsSync(NodePath.join(repoRoot, "legacy", "tauri-desktop"))).toBe(false);
          expect(
            NodeFS.existsSync(NodePath.join(repoRoot, "third_party", "glib-0.18.5-wepld1")),
          ).toBe(false);
          expect(
            NodeFS.existsSync(NodePath.join(repoRoot, "crates", "core", "src", "bin", "zain.rs")),
          ).toBe(false);
          expect(
            NodeFS.existsSync(NodePath.join(repoRoot, "crates", "core", "src", "s2_cli.rs")),
          ).toBe(true);

          const rootCargo = NodeFS.readFileSync(NodePath.join(repoRoot, "Cargo.toml"), "utf8");
          const coreCargo = NodeFS.readFileSync(
            NodePath.join(repoRoot, "crates", "core", "Cargo.toml"),
            "utf8",
          );
          const legacyCoreToken = ["wepld", "core"].join("-");
          const legacyContractsToken = ["wepld", "contracts"].join("-");
          expect(rootCargo).toContain('"crates/contracts"');
          expect(rootCargo).toContain('"crates/core"');
          expect(rootCargo).toContain('"native/resource-monitor"');
          expect(rootCargo).not.toContain("glib-0.18.5");
          expect(rootCargo).not.toContain("[patch.crates-io]");
          expect(rootCargo).not.toContain(legacyCoreToken);
          expect(rootCargo).not.toContain(legacyContractsToken);
          expect(coreCargo).toContain('name = "zain-core"');
          expect(coreCargo).not.toContain('name = "zain"');

          // 2. Execute consolidated CLI entrypoints on release zain-core.exe via Effect ChildProcessSpawner.
          const releaseCore = resolveReleaseCoreBinary();
          const cliEnv: Record<string, string | undefined> = {
            ...process.env,
            HOME: storeHome,
            XDG_STATE_HOME: storeHome,
            LOCALAPPDATA: storeHome,
          };
          delete cliEnv.XDG_CONFIG_HOME;

          const doctorRes = yield* runCoreCli(
            releaseCore,
            ["doctor", "--json"],
            projectDir,
            cliEnv,
          ).pipe(Effect.provide(NodeServices.layer));
          const doctorJson = decodeUnknownJson(doctorRes.stdout) as {
            readonly schema_version: number;
            readonly contract: string;
          };
          expect(doctorJson.schema_version).toBe(1);
          expect(doctorJson.contract).toBe("zain.doctor_cli.v1");

          const statusRes = yield* runCoreCli(
            releaseCore,
            ["s2", "status", "--json"],
            projectDir,
            cliEnv,
          ).pipe(Effect.provide(NodeServices.layer));
          const statusJson = decodeUnknownJson(statusRes.stdout) as {
            readonly schema_version: number;
            readonly contract: string;
          };
          expect(statusJson.schema_version).toBe(1);
          expect(statusJson.contract).toBe("zain.doctor_cli.v1");

          // 3. SEC-12 OS-keyring-only audit with CoreBridge + SQLite ledger + ServerSecretStore + negative mutant.
          const hostLayer = Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, makeAbsoluteHostEnv(releaseCore, dataRoot)),
            Layer.succeed(HostProcess.Platform, hostPlatform),
            Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
          );
          const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));
          const layerSecrets = ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c5-sec12-" })),
          );

          yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            const secretStore = yield* ServerSecretStore.ServerSecretStore;
            yield* bridge.ensureStartupReady;

            // Keep raw credential secrets strictly inside OS-keyring/ServerSecretStore, never in Core inputs.
            yield* secretStore.set(
              "w2c5-sec12-builder-key",
              new TextEncoder().encode(SEC12_CANARIES[0]),
            );

            // Core rejects raw canary credentials at the IPC boundary before mutating ledger.
            const rawSecretPinExit = yield* Effect.exit(
              bridge.setRolePin({
                projectId: "proj-sec12-w2c5",
                role: "builder",
                routeId: "route-sec12",
                providerFamily: "anthropic",
                modelId: "claude-sonnet-4-6",
                accountRef: SEC12_CANARIES[0],
              }),
            );
            expect(Exit.isFailure(rawSecretPinExit)).toBe(true);
            if (Exit.isFailure(rawSecretPinExit)) {
              const err = Cause.squash(rawSecretPinExit.cause);
              expect(err).toBeInstanceOf(CoreBridgeError);
              if (err instanceof CoreBridgeError) {
                expect(err.reason).toBe("secret_boundary");
              }
            }

            const rawSecretEffectExit = yield* Effect.exit(
              bridge.proposeEffect({
                projectId: "proj-sec12-w2c5",
                logicalOperationId: "op-sec12-reject",
                effectClass: "shell.exec",
                exactTarget: `curl -H "Authorization: Bearer ${SEC12_CANARIES[1]}"`,
                inputDigest: sha256Hex("sec12-reject"),
                principalId: "claude:session:sec12",
              }),
            );
            expect(Exit.isFailure(rawSecretEffectExit)).toBe(true);
            if (Exit.isFailure(rawSecretEffectExit)) {
              const err = Cause.squash(rawSecretEffectExit.cause);
              expect(err).toBeInstanceOf(CoreBridgeError);
              if (err instanceof CoreBridgeError) {
                expect(err.reason).toBe("secret_boundary");
              }
            }

            // Valid opaque reference succeeds & persists only non-secret handle.
            yield* bridge.setRolePin({
              projectId: "proj-sec12-w2c5",
              role: "builder",
              routeId: "route-sec12-clean",
              providerFamily: "anthropic",
              modelId: "claude-sonnet-4-6",
              accountRef: "keyring:w2c5-sec12-builder-key",
            });
          }).pipe(
            Effect.provide(
              Layer.mergeAll(layerCore, layerSecrets).pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
              ),
            ),
          );

          // Scan SQLite ledger + storeHome + core-data after child exit to verify zero canaries persisted to disk.
          const cleanViolations = scanArtifactsForCanaries([dataRoot, storeHome], SEC12_CANARIES);
          expect(cleanViolations).toEqual([]);

          // Negative mutation control: unredacted canary written to trace file MUST be caught.
          NodeFS.writeFileSync(
            NodePath.join(mutantDir, "leaked.ndjson"),
            JSON.stringify({ leaked: SEC12_CANARIES[2] }),
            "utf8",
          );
          const mutantViolations = scanArtifactsForCanaries([mutantDir], SEC12_CANARIES);
          expect(mutantViolations.some((v) => v.includes(SEC12_CANARIES[2]))).toBe(true);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "C-22 & Wave2C4-P3: enforces subagent once-only scopes at Core boundary and meets 08 P3 latency budgets against release zain-core",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c5-c22-"));
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        const releaseCore = resolveReleaseCoreBinary();

        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, makeAbsoluteHostEnv(releaseCore, dataRoot)),
          Layer.succeed(HostProcess.Platform, hostPlatform),
          Layer.succeed(HostProcess.HomeDirectory, tmpRoot),
        );
        const layerCore = CoreBridgeService.layer.pipe(Layer.provide(hostLayer));

        try {
          const latencySummary = yield* Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            yield* bridge.ensureStartupReady;
            const device = makeWebAuthnTestDevice("localhost", "webauthn-w2c5-a2");

            // 1. Enroll A2 hardware authenticator & set manual ask policy for shell.*
            const prepEnroll = yield* bridge.prepareApproval({
              opKind: "enroll",
              targetLevel: "A2",
              credentialKind: "webauthn",
              label: "W2C5 C22 A2 Key",
            });
            expect(decodeBundleShape(prepEnroll)).toBe(true);
            const enrolled = yield* bridge.submitApproval({
              op: "enroll",
              challengeId: prepEnroll.challengeId,
              assertion: device.registration(prepEnroll.challengeBase64url),
              label: "W2C5 C22 A2 Key",
            });
            expect(decodeSubmitShape(enrolled)).toBe(true);
            expect(enrolled.activeLevel).toBe("A2");

            const subagentProj = "proj-w2c5-subagent";
            yield* bridge.setProjectPolicy({
              projectId: subagentProj,
              mode: "manual",
              rules: [
                {
                  id: "ask-shell",
                  effect_class_prefix: "shell.",
                  effect: "ask",
                },
              ],
            });

            // 2. Wave 2C-4 [P3] #1: :subagent: principal MUST reject "session" & "persistent" at Core prepareApproval.
            const subProposal = yield* bridge.proposeEffect({
              projectId: subagentProj,
              logicalOperationId: "op-w2c5-subagent-1",
              effectClass: "shell.exec",
              exactTarget: "git status",
              inputDigest: sha256Hex("git status"),
              principalId: "claude:subagent:w2c5-worker",
              missionId: "mission-w2c5",
              mediation: "MEDIATED",
              permissionMode: "manual",
            });
            expect(subProposal.decision).toBe("REQUIRE_APPROVAL");
            expect(subProposal.proposalId).toBeDefined();

            for (const badScope of ["session", "persistent"] as const) {
              const scopeExit = yield* Effect.exit(
                bridge.prepareApproval({
                  opKind: "approve",
                  projectId: subagentProj,
                  proposalId: subProposal.proposalId!,
                  logicalOperationId: "op-w2c5-subagent-1",
                  decision: "ALLOW",
                  scope: badScope,
                }),
              );
              expect(Exit.isFailure(scopeExit)).toBe(true);
              if (Exit.isFailure(scopeExit)) {
                const err = Cause.squash(scopeExit.cause);
                expect(err).toBeInstanceOf(CoreBridgeError);
                if (err instanceof CoreBridgeError) {
                  expect(err.reason).toBe("invalid_grant");
                }
              }
            }

            // "once" scope prepares & resolves cleanly for subagent.
            const prepOnce = yield* bridge.prepareApproval({
              opKind: "approve",
              projectId: subagentProj,
              proposalId: subProposal.proposalId!,
              logicalOperationId: "op-w2c5-subagent-1",
              decision: "ALLOW",
              scope: "once",
            });
            const resolvedOnce = yield* bridge.submitApproval({
              op: "resolve",
              challengeId: prepOnce.challengeId,
              assertion: device.assertion(prepOnce.challengeBase64url),
            });
            expect(resolvedOnce.scope).toBe("once");

            // 3. 08 P3 measured latency budgets (warm N = 30 after 5 warmups against release zain-core.exe).
            const benchProj = "proj-w2c5-bench";
            yield* bridge.setProjectPolicy({
              projectId: benchProj,
              mode: "auto",
              rules: [
                {
                  id: "allow-read-outbox",
                  effect_class_prefix: "read.outbox.",
                  effect: "allow",
                },
              ],
            });
            yield* bridge.setRolePin({
              projectId: benchProj,
              role: "builder",
              routeId: "hosted:claude",
              providerFamily: "anthropic",
              modelId: "claude-sonnet-4-6-20260301",
              accountRef: "bench-builder",
            });
            yield* bridge.setRolePin({
              projectId: benchProj,
              role: "reviewer",
              routeId: "hosted:codex",
              providerFamily: "openai",
              modelId: "gpt-5.4-20260101",
              accountRef: "bench-reviewer",
            });

            // Warmup IPC & SQLite WAL page cache.
            for (let w = 0; w < 5; w += 1) {
              yield* bridge.verifyRoleIndependence({ projectId: benchProj });
              const d = sha256Hex(`warmup:${w}`);
              const wp = yield* bridge.proposeEffect({
                projectId: benchProj,
                logicalOperationId: `op-w2c5-warmup-${w}`,
                effectClass: "read.outbox.bench",
                exactTarget: `bench:warmup:${w}`,
                inputDigest: d,
                principalId: "claude:session:bench",
                missionId: "mission-bench",
                mediation: "MEDIATED",
                permissionMode: "auto",
              });
              const wd = yield* bridge.dispatchEffect({
                projectId: benchProj,
                grantId: wp.grantId,
                executionIdentity: `bench-worker:warmup:${w}`,
              });
              yield* bridge.reportEffect({
                projectId: benchProj,
                dispatchId: wd.dispatchId,
                outcome: "APPLIED",
                postconditionDigest: d,
              });
            }

            const decisionLatenciesMs: Array<number> = [];
            const fsyncAppendLatenciesMs: Array<number> = [];
            const mediated3StepLatenciesMs: Array<number> = [];

            for (let i = 0; i < 30; i += 1) {
              const tDecisionStart = measureWallMs();
              const dec = yield* bridge.verifyRoleIndependence({ projectId: benchProj });
              decisionLatenciesMs.push(measureWallMs() - tDecisionStart);
              expect(dec.independent).toBe(true);

              const d = sha256Hex(`bench:${i}`);
              const tTotalStart = measureWallMs();
              const prop = yield* bridge.proposeEffect({
                projectId: benchProj,
                logicalOperationId: `op-w2c5-bench-${i}`,
                effectClass: "read.outbox.bench",
                exactTarget: `bench:item:${i}`,
                inputDigest: d,
                principalId: "claude:session:bench",
                missionId: "mission-bench",
                mediation: "MEDIATED",
                permissionMode: "auto",
              });
              const proposeElapsed = measureWallMs() - tTotalStart;
              fsyncAppendLatenciesMs.push(proposeElapsed);

              const disp = yield* bridge.dispatchEffect({
                projectId: benchProj,
                grantId: prop.grantId,
                executionIdentity: `bench-worker:${i}`,
              });
              yield* bridge.reportEffect({
                projectId: benchProj,
                dispatchId: disp.dispatchId,
                outcome: "APPLIED",
                postconditionDigest: d,
              });
              mediated3StepLatenciesMs.push(measureWallMs() - tTotalStart);
            }

            const decisionStats = summarizeLatency(decisionLatenciesMs);
            const fsyncStats = summarizeLatency(fsyncAppendLatenciesMs);
            const mediatedStats = summarizeLatency(mediated3StepLatenciesMs);
            measuredC22LatencyReport = `[C-22 P3 LATENCY] decision=${JSON.stringify(decisionStats)} fsyncAppend=${JSON.stringify(fsyncStats)} mediated3Step=${JSON.stringify(mediatedStats)}`;
            return { decisionStats, fsyncStats, mediatedStats };
          }).pipe(Effect.provide(layerCore));

          // 08 P3 Budgets: decision p95 <= 5ms, ledger fsync append p95 <= 10ms, 3-step mediated p95 <= 25ms.
          expect(latencySummary.decisionStats.p95Ms).toBeLessThanOrEqual(5);
          expect(latencySummary.fsyncStats.p95Ms).toBeLessThanOrEqual(10);
          expect(latencySummary.mediatedStats.p95Ms).toBeLessThanOrEqual(25);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }),
  );

  it.live(
    "V-01 / POL-03: enforces reviewer != builder route and canonical model independence across HTTP, CoreBridge, and ModelRouteGate + mutant",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-w2c5-v01-"));
        const dataRoot = NodePath.join(tmpRoot, "core-data");
        NodeFS.mkdirSync(dataRoot, { recursive: true });
        const releaseCore = resolveReleaseCoreBinary();

        const hostLayer = Layer.mergeAll(
          Layer.succeed(HostProcess.Environment, makeAbsoluteHostEnv(releaseCore, dataRoot)),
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
        ).pipe(Layer.provide(ServerConfig.layerTest(tmpRoot, { prefix: "zain-w2c5-http-" })));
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
            const layerHttp = CoreApprovalHttp.layer.pipe(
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

            const projectId = "proj-w2c5-v01-http";
            const gateProjectId = "proj-w2c5-v01-gate";

            yield* Effect.acquireUseRelease(
              Effect.sync(() => HttpRouter.toWebHandler(layerHttp, { disableLogger: true })),
              ({ handler }) =>
                Effect.gen(function* () {
                  const httpCall = (url: string, init?: RequestInit) =>
                    Effect.promise(() => handler(new Request(url, init), requestContext));

                  // Unauthenticated GET /api/core/role-pins refused 401.
                  const unauthRes = yield* httpCall(
                    `http://127.0.0.1/api/core/role-pins?projectId=${encodeURIComponent(projectId)}`,
                  );
                  expect(unauthRes.status).toBe(401);

                  // Pin builder via HTTP.
                  const pinBuilderRes = yield* httpCall("http://127.0.0.1/api/core/role-pins", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      projectId,
                      role: "builder",
                      routeId: "hosted:bedrock",
                      providerFamily: "bedrock",
                      modelId: "us.anthropic.claude-sonnet-4-6-v1:0",
                      accountRef: "aws-builder",
                    }),
                  });
                  expect(pinBuilderRes.status).toBe(200);
                  const pinnedBuilder = decodeRolePinSetResult(
                    yield* Effect.promise(() => pinBuilderRes.text()),
                  );
                  expect(pinnedBuilder.pin.canonicalModel).toBe("claude-sonnet-4-6");

                  // Conflicting same-routeId reviewer -> 403 POL03_SAME_ROUTE_ID.
                  const sameRouteRes = yield* httpCall("http://127.0.0.1/api/core/role-pins", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      projectId,
                      role: "reviewer",
                      routeId: "hosted:bedrock",
                      providerFamily: "openai",
                      modelId: "openai/gpt-5.4-20260101",
                      accountRef: "openai-reviewer",
                    }),
                  });
                  expect(sameRouteRes.status).toBe(403);
                  const sameRouteErr = decodeHttpError(
                    yield* Effect.promise(() => sameRouteRes.text()),
                  );
                  expect(sameRouteErr.error.code).toBe("policy_denied");
                  expect(sameRouteErr.error.message).toContain("POL03_SAME_ROUTE_ID");

                  // Conflicting same canonical model across distinct accounts -> 403 POL03_SAME_MODEL_ACROSS_ACCOUNTS.
                  const sameModelRes = yield* httpCall("http://127.0.0.1/api/core/role-pins", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      projectId,
                      role: "reviewer",
                      routeId: "hosted:anthropic-direct",
                      providerFamily: "anthropic",
                      modelId: "claude-sonnet-4-6-20260301",
                      accountRef: "anthropic-reviewer",
                    }),
                  });
                  expect(sameModelRes.status).toBe(403);
                  const sameModelErr = decodeHttpError(
                    yield* Effect.promise(() => sameModelRes.text()),
                  );
                  expect(sameModelErr.error.code).toBe("policy_denied");
                  expect(sameModelErr.error.message).toContain("POL03_SAME_MODEL_ACROSS_ACCOUNTS");

                  // Independent reviewer succeeds 200 & verifies cleanly.
                  const pinReviewerRes = yield* httpCall("http://127.0.0.1/api/core/role-pins", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({
                      projectId,
                      role: "reviewer",
                      routeId: "hosted:codex",
                      providerFamily: "openai",
                      modelId: "openai/gpt-5.4-20260101",
                      accountRef: "openai-reviewer",
                    }),
                  });
                  expect(pinReviewerRes.status).toBe(200);
                  const pinnedReviewer = decodeRolePinSetResult(
                    yield* Effect.promise(() => pinReviewerRes.text()),
                  );
                  expect(pinnedReviewer.pin.canonicalModel).toBe("gpt-5-4");

                  // Canonicalizer edge-case parity (trailing slash, :latest + -vN, dot-vs-hyphen minor versions, Vertex @date).
                  expect(canonicalizeModelSlugTs("openai/gpt-5.4/")).toBe("gpt-5-4");
                  expect(canonicalizeModelSlugTs("anthropic.claude-sonnet-4-6-v1:latest")).toBe(
                    "claude-sonnet-4-6",
                  );
                  expect(canonicalizeModelSlugTs("claude-sonnet-4.6")).toBe("claude-sonnet-4-6");
                  expect(canonicalizeModelSlugTs("claude-sonnet-4-6@20260301")).toBe(
                    "claude-sonnet-4-6",
                  );

                  const verifySlashAliasRes = yield* httpCall(
                    "http://127.0.0.1/api/core/role-pins/verify",
                    {
                      method: "POST",
                      headers: {
                        "content-type": "application/json",
                        authorization: `Bearer ${DEV_TOKEN}`,
                      },
                      body: encodeJsonRecord({
                        projectId,
                        builderRouteId: "route-b-dot",
                        builderProviderFamily: "anthropic",
                        builderModelId: "claude-sonnet-4.6",
                        reviewerRouteId: "route-r-latest",
                        reviewerProviderFamily: "bedrock",
                        reviewerModelId: "anthropic.claude-sonnet-4-6-v1:latest",
                      }),
                    },
                  );
                  expect(verifySlashAliasRes.status).toBe(200);
                  const verifySlashAlias = decodeRolePinVerifyResult(
                    yield* Effect.promise(() => verifySlashAliasRes.text()),
                  );
                  expect(verifySlashAlias.independent).toBe(false);
                  expect(verifySlashAlias.reasonCode).toBe("POL03_SAME_MODEL_ACROSS_ACCOUNTS");

                  const listRes = yield* httpCall(
                    `http://127.0.0.1/api/core/role-pins?projectId=${encodeURIComponent(projectId)}`,
                    {
                      headers: { authorization: `Bearer ${DEV_TOKEN}` },
                    },
                  );
                  expect(listRes.status).toBe(200);
                  const listed = decodeRolePinListResult(
                    yield* Effect.promise(() => listRes.text()),
                  );
                  expect(listed.pins.map((p) => p.role)).toEqual(["builder", "reviewer"]);

                  const verifyRes = yield* httpCall("http://127.0.0.1/api/core/role-pins/verify", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      authorization: `Bearer ${DEV_TOKEN}`,
                    },
                    body: encodeJsonRecord({ projectId }),
                  });
                  expect(verifyRes.status).toBe(200);
                  const verified = decodeRolePinVerifyResult(
                    yield* Effect.promise(() => verifyRes.text()),
                  );
                  expect(verified.independent).toBe(true);
                  expect(verified.reasonCode).toBe("POL03_INDEPENDENT");
                }),
              ({ dispose }) => Effect.promise(() => dispose()),
            );

            // Exercise ModelRouteGate enforcement + negative mutation control against CoreBridge.
            yield* bridge.setRolePin({
              projectId: gateProjectId,
              role: "builder",
              routeId: "hosted:claude",
              providerFamily: "claude",
              modelId: "claude-sonnet-4-6",
              accountRef: "claude-builder-acct",
            });

            const gate = yield* ModelRouteGate.ModelRouteGate.pipe(
              Effect.provide(ModelRouteGate.layer),
            );

            // Missing role metadata for reviewer fails closed.
            const missingCtxExit = yield* Effect.exit(
              gate.authorizeBeforeNetwork({
                driverKind: "codex",
                providerInstanceId: "rev-codex",
                role: "reviewer",
              }),
            );
            expect(Exit.isFailure(missingCtxExit)).toBe(true);

            // Conflicting same-model reviewer via ModelRouteGate fails POL03_SAME_MODEL_ACROSS_ACCOUNTS.
            const blockedGateExit = yield* Effect.exit(
              gate
                .authorizeBeforeNetwork({
                  driverKind: "codex",
                  providerInstanceId: "rev-codex",
                  role: "reviewer",
                  projectId: gateProjectId,
                  modelId: "us.anthropic.claude-sonnet-4-6-v1:0",
                  accountRef: "openai-reviewer-acct",
                })
                .pipe(Effect.provide(sharedCoreLayer)),
            );
            expect(Exit.isFailure(blockedGateExit)).toBe(true);
            if (Exit.isFailure(blockedGateExit)) {
              const err = Cause.squash(blockedGateExit.cause);
              expect(isModelRouteAuthorizationError(err)).toBe(true);
              if (isModelRouteAuthorizationError(err)) {
                expect(err.reason).toContain("POL03_SAME_MODEL_ACROSS_ACCOUNTS");
              }
            }

            // Mutation control: explicit RoleRoutePinningBypassService skips POL-03 check so same-model passes.
            const bypassedGateExit = yield* Effect.exit(
              gate
                .authorizeBeforeNetwork({
                  driverKind: "codex",
                  providerInstanceId: "rev-codex",
                  role: "reviewer",
                  projectId: gateProjectId,
                  modelId: "us.anthropic.claude-sonnet-4-6-v1:0",
                  accountRef: "openai-reviewer-acct",
                })
                .pipe(
                  Effect.provide(
                    Layer.mergeAll(
                      sharedCoreLayer,
                      Layer.succeed(RoleRoutePinningBypassService, {
                        skipPol03CheckForTest: true,
                      }),
                    ),
                  ),
                ),
            );
            expect(Exit.isSuccess(bypassedGateExit)).toBe(true);

            // Independent reviewer passes ModelRouteGate cleanly under strict default.
            const allowedGateExit = yield* Effect.exit(
              gate
                .authorizeBeforeNetwork({
                  driverKind: "codex",
                  providerInstanceId: "rev-codex",
                  role: "reviewer",
                  projectId: gateProjectId,
                  modelId: "gpt-5.4-20260101",
                  accountRef: "openai-reviewer-acct",
                })
                .pipe(Effect.provide(sharedCoreLayer)),
            );
            expect(Exit.isSuccess(allowedGateExit)).toBe(true);

            // Bidirectional builder checks: unpinned route/model refused & conflict against pinned reviewer refused.
            const builderPinMismatchExit = yield* Effect.exit(
              gate
                .authorizeBeforeNetwork({
                  driverKind: "claude",
                  providerInstanceId: "bld-claude",
                  role: "builder",
                  projectId: gateProjectId,
                  modelId: "claude-opus-4-6",
                  accountRef: "claude-builder-acct",
                })
                .pipe(Effect.provide(sharedCoreLayer)),
            );
            expect(Exit.isFailure(builderPinMismatchExit)).toBe(true);
            if (Exit.isFailure(builderPinMismatchExit)) {
              const err = Cause.squash(builderPinMismatchExit.cause);
              expect(isModelRouteAuthorizationError(err)).toBe(true);
              if (isModelRouteAuthorizationError(err)) {
                expect(err.reason).toContain("POL03_ROLE_PIN_MISMATCH");
              }
            }

            const bidirProj = "proj-w2c5-bidir-gate";
            yield* bridge.setRolePin({
              projectId: bidirProj,
              role: "reviewer",
              routeId: "hosted:codex",
              providerFamily: "codex",
              modelId: "gpt-5.4",
              accountRef: "openai-reviewer-acct",
            });
            const builderConflictsReviewerExit = yield* Effect.exit(
              gate
                .authorizeBeforeNetwork({
                  driverKind: "claude",
                  providerInstanceId: "bld-claude",
                  role: "builder",
                  projectId: bidirProj,
                  modelId: "gpt-5-4/",
                  accountRef: "claude-builder-acct",
                })
                .pipe(Effect.provide(sharedCoreLayer)),
            );
            expect(Exit.isFailure(builderConflictsReviewerExit)).toBe(true);
            if (Exit.isFailure(builderConflictsReviewerExit)) {
              const err = Cause.squash(builderConflictsReviewerExit.cause);
              expect(isModelRouteAuthorizationError(err)).toBe(true);
              if (isModelRouteAuthorizationError(err)) {
                expect(err.reason).toContain("POL03_SAME_MODEL_ACROSS_ACCOUNTS");
              }
            }

            // Local OpenAI-compatible route ID resolution: uses true localRoute.id rather than hosted:<driver>.
            const localProj = "proj-w2c5-local-gate";
            const localRoute: LocalOpenAiCompatibleRoute = {
              id: "local-ollama-builder",
              kind: "local_openai_compatible",
              label: "Local Ollama",
              baseUrl: "http://127.0.0.1:11434/v1",
              processImage: null,
              allowedProcessImageNames: ["ollama.exe"],
              sessionToken: "w2c5-local-tok",
              data_classes_allowed: ["public", "private-plan", "private-code"],
              probe: unprobedResult("local"),
              ...defaultBudgetFields(),
            };
            const localRegistry = new ModelRouteRegistry([localRoute]);
            const localGate = yield* ModelRouteGate.ModelRouteGate.pipe(
              Effect.provide(ModelRouteGate.layerFromRegistry(localRegistry)),
            );
            yield* bridge.setRolePin({
              projectId: localProj,
              role: "builder",
              routeId: localRoute.id,
              providerFamily: "opencode",
              modelId: "qwen.qwen2.5-coder-32b",
              endpointUrl: localRoute.baseUrl,
              accountRef: "local-acct",
            });
            const localSameRouteExit = yield* Effect.exit(
              localGate
                .authorizeBeforeNetwork({
                  driverKind: "opencode",
                  providerInstanceId: "loc-rev",
                  providerConfig: { baseUrl: localRoute.baseUrl },
                  localSessionToken: "w2c5-local-tok",
                  role: "reviewer",
                  projectId: localProj,
                  modelId: "gpt-5.4",
                  accountRef: "rev-acct",
                })
                .pipe(Effect.provide(sharedCoreLayer)),
            );
            expect(Exit.isFailure(localSameRouteExit)).toBe(true);
            if (Exit.isFailure(localSameRouteExit)) {
              const err = Cause.squash(localSameRouteExit.cause);
              expect(isModelRouteAuthorizationError(err)).toBe(true);
              if (isModelRouteAuthorizationError(err)) {
                expect(err.reason).toContain("POL03_SAME_ROUTE_ID");
              }
            }
          }).pipe(
            Effect.provide(
              layerCore.pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeServicesCrypto.layer)),
              ),
            ),
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }).pipe(Effect.provide(NodeServicesCrypto.layer)),
  );
});
