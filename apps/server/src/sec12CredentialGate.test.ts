// @effect-diagnostics nodeBuiltinImport:off - SEC12-01 credential-at-rest and log/trace redaction gate.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as SharedObservability from "@thehalfmoon/shared/observability";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProviderCredentialStore from "./provider/ProviderCredentialStore.ts";
import * as ServerLogger from "./serverLogger.ts";
import * as ServerSettings from "./serverSettings.ts";

const CANARY_SECRETS = [
  "sk-ant-api03-SEC12CANARYANTHROPIC0001",
  "sk-proj-SEC12CANARYOPENAI0002",
  "ghp_SEC12CANARYGITHUB0003123456",
  "AIzaSySEC12CANARYGEMINI000412345",
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sec12canarybearer",
  "sec12-raw-env-secret-0005",
  "sec12-json-api-key-0006",
] as const;

async function scanSec12Artifacts(options: {
  readonly rootDirs: ReadonlyArray<string>;
  readonly secretsDir: string;
  readonly capturedLogs: ReadonlyArray<string>;
  readonly canaries: ReadonlyArray<string>;
}): Promise<ReadonlyArray<string>> {
  const violations: string[] = [];

  // 1. No plaintext .bin secret files anywhere under secretsDir.
  const dirExists = await NodeFSP.stat(options.secretsDir)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
  if (dirExists) {
    const stack = [options.secretsDir];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      for (const entry of await NodeFSP.readdir(current, { withFileTypes: true })) {
        const full = NodePath.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith(".bin")) {
          violations.push(`[plaintext-secret-file] ${full}`);
        }
      }
    }
  }

  // 2. Recursively scan all workspace runtime artifacts on disk.
  for (const rootDir of options.rootDirs) {
    const rootExists = await NodeFSP.stat(rootDir)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (!rootExists) continue;
    const stack = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      for (const entry of await NodeFSP.readdir(current, { withFileTypes: true })) {
        const full = NodePath.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const content = await NodeFSP.readFile(full, "utf8").catch(() => "");
        for (const canary of options.canaries) {
          if (content.includes(canary)) {
            violations.push(`[canary-leaked-on-disk] ${canary} in ${full}`);
          }
        }
      }
    }
  }

  // 3. Verify captured logger output contains zero canary strings.
  for (const line of options.capturedLogs) {
    for (const canary of options.canaries) {
      if (line.includes(canary)) {
        violations.push(`[canary-leaked-in-log] ${canary}`);
      }
    }
  }

  return violations.sort();
}

const layerGateTest = () => {
  const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configLayer = Layer.fresh(
    ServerConfig.layerTest(process.cwd(), { prefix: "zain-sec12-gate-" }),
  ).pipe(Layer.provideMerge(platformLayer));
  const secretsLayer = ServerSecretStore.layer.pipe(Layer.provideMerge(configLayer));
  const dbLayer = Layer.fresh(SqlitePersistence.layerMemory).pipe(
    Layer.provideMerge(platformLayer),
  );
  const settingsLayer = ServerSettings.layer.pipe(
    Layer.provideMerge(secretsLayer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(dbLayer),
    Layer.provideMerge(configLayer),
  );
  return settingsLayer;
};

describe("F-22 / SEC12-01: secrets at rest, log/trace redaction & heap snapshot gate", () => {
  it.effect("keeps seeded canaries out of disk files, settings.json, traces, and logs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const fs = yield* FileSystem.FileSystem;

        // Seed credentials into keyring/memory secret store, provider credential store, and redacted settings.
        yield* secretStore.set("sec12-canary-direct", new TextEncoder().encode(CANARY_SECRETS[0]));
        const credStore = yield* ProviderCredentialStore.make(
          "codex",
          ProviderInstanceId.make("codex-sec12"),
        );
        yield* credStore.set(
          new TextEncoder().encode(JSON.stringify({ refreshToken: CANARY_SECRETS[2] })),
        );

        yield* settingsService.updateProviderInstance({
          kind: "upsert",
          instanceId: ProviderInstanceId.make("antigravity"),
          config: {
            driver: "antigravity",
            enabled: true,
            authMethod: "gemini-api-key",
            apiKey: CANARY_SECRETS[3],
          },
        });

        // Verify trace spans + sink scrub all canary patterns.
        yield* fs.makeDirectory(config.logsDir, { recursive: true });
        const tracePath = NodePath.join(config.logsDir, "sec12.trace.ndjson");
        const exportedAttributes: Array<string> = [];
        const exportedEvents: Array<string> = [];
        const collectingDelegate = Tracer.make({
          span: (options) =>
            new (class extends Tracer.NativeSpan {
              override attribute(key: string, value: unknown): void {
                super.attribute(key, value);
                exportedAttributes.push(
                  `${key}=${typeof value === "string" ? value : value instanceof Error ? value.message : JSON.stringify(value)}`,
                );
              }
              override event(
                name: string,
                startTime: bigint,
                attributes?: Record<string, unknown>,
              ): void {
                super.event(name, startTime, attributes);
                exportedEvents.push(`${name}:${JSON.stringify(attributes ?? {})}`);
              }
            })(options),
        });

        const tracer = yield* SharedObservability.makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 50,
          delegate: collectingDelegate,
        });

        // Capture structured logger records after redactingCredentials wrapper, plus redacted tracerLogger.
        const capturedLogs: Array<string> = [];
        const capturingLogger = ServerLogger.redactingCredentials(
          Logger.make((options) => {
            capturedLogs.push(
              JSON.stringify({
                message: options.message,
                annotations: options.fiber.getRef(References.CurrentLogAnnotations),
                cause: Cause.pretty(options.cause),
              }),
            );
          }),
        );
        const wrappedTracerLogger = ServerLogger.redactingCredentials(Logger.tracerLogger);

        yield* Effect.gen(function* () {
          const errorWithCause = Object.assign(
            new Error(`Outer error ${CANARY_SECRETS[0]}`, {
              cause: {
                authorization: `Bearer ${CANARY_SECRETS[4]}`,
                nestedError: new Error(`Inner cause ${CANARY_SECRETS[2]}`),
              },
            }),
            {
              apiKey: CANARY_SECRETS[1],
              refresh_token: CANARY_SECRETS[6],
            },
          );
          const benignErrorWithSensitiveExtra = Object.assign(new Error("Benign wrapper message"), {
            apiKey: CANARY_SECRETS[1],
            refresh_token: CANARY_SECRETS[6],
          });
          yield* Effect.annotateCurrentSpan({
            "http.url": `https://127.0.0.1:3773/ws?wsTicket=${CANARY_SECRETS[4]}&api_key=${CANARY_SECRETS[5]}`,
            payload: JSON.stringify({ apiKey: CANARY_SECRETS[6] }),
            nestedPayload: {
              apiKey: CANARY_SECRETS[6],
              err: new Error(`Nested span err ${CANARY_SECRETS[0]}`),
            },
            errorWithCause,
            benignErrorWithSensitiveExtra,
          });
          yield* Effect.logError(
            `Auth error Bearer ${CANARY_SECRETS[4]} ANTHROPIC_API_KEY=${CANARY_SECRETS[5]} ${CANARY_SECRETS[0]} ${CANARY_SECRETS[1]}`,
            new Error(`Failed with ${CANARY_SECRETS[2]} and ${CANARY_SECRETS[3]}`),
          ).pipe(
            Effect.annotateLogs({
              jsonPayload: JSON.stringify({ apiKey: CANARY_SECRETS[6] }),
              errorWithCause,
              benignErrorWithSensitiveExtra,
            }),
          );
          yield* Effect.failCause(
            Cause.fail(new Error(`Boom ${CANARY_SECRETS[0]} ${CANARY_SECRETS[1]}`)),
          ).pipe(Effect.ignore);
        }).pipe(
          Effect.withSpan("sec12.canary.operation"),
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(Tracer.Tracer, tracer),
              Logger.layer([capturingLogger, wrappedTracerLogger], { mergeWithExisting: false }),
            ),
          ),
        );

        // Ensure HeapSnapshot does not attach SIGUSR2 even on Linux by default.
        const listenersBefore = process.listenerCount("SIGUSR2");
        yield* Layer.build(
          HeapSnapshot.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          ),
        );
        const listenersAfter = process.listenerCount("SIGUSR2");
        assert.strictEqual(listenersAfter, listenersBefore);

        for (const attr of [...exportedAttributes, ...exportedEvents]) {
          for (const canary of CANARY_SECRETS) {
            assert.notInclude(attr, canary);
          }
        }

        const violations = yield* Effect.promise(() =>
          scanSec12Artifacts({
            rootDirs: [config.baseDir, config.stateDir, config.logsDir, config.secretsDir],
            secretsDir: config.secretsDir,
            capturedLogs,
            canaries: CANARY_SECRETS,
          }),
        );
        assert.deepStrictEqual(violations, []);
      }).pipe(Effect.provide(layerGateTest())),
    ),
  );

  it.effect(
    "mutation control (Mutant A): flags unredacted canary secrets written to trace or log files",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-sec12-mutant-a-" });
          const logsDir = NodePath.join(tempRoot, "logs");
          const secretsDir = NodePath.join(tempRoot, "secrets");
          yield* fs.makeDirectory(logsDir, { recursive: true });
          yield* fs.writeFileString(
            NodePath.join(logsDir, "server.trace.ndjson"),
            `${JSON.stringify({ msg: `leaked ${CANARY_SECRETS[0]} and ${CANARY_SECRETS[3]}` })}\n`,
          );

          const violations = yield* Effect.promise(() =>
            scanSec12Artifacts({
              rootDirs: [tempRoot],
              secretsDir,
              capturedLogs: [`Bearer ${CANARY_SECRETS[4]}`],
              canaries: CANARY_SECRETS,
            }),
          );
          assert.isTrue(
            violations.some(
              (v) => v.includes(CANARY_SECRETS[0]) && v.includes("canary-leaked-on-disk"),
            ),
          );
          assert.isTrue(
            violations.some(
              (v) => v.includes(CANARY_SECRETS[3]) && v.includes("canary-leaked-on-disk"),
            ),
          );
          assert.isTrue(
            violations.some(
              (v) => v.includes(CANARY_SECRETS[4]) && v.includes("canary-leaked-in-log"),
            ),
          );
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "mutation control (Mutant B): flags plaintext .bin secret files inside secretsDir",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "zain-sec12-mutant-b-" });
          const secretsDir = NodePath.join(tempRoot, "secrets");
          yield* fs.makeDirectory(secretsDir, { recursive: true });
          yield* fs.writeFileString(
            NodePath.join(secretsDir, "provider-auth.bin"),
            JSON.stringify({ apiKey: CANARY_SECRETS[6] }),
          );

          const violations = yield* Effect.promise(() =>
            scanSec12Artifacts({
              rootDirs: [tempRoot],
              secretsDir,
              capturedLogs: [],
              canaries: CANARY_SECRETS,
            }),
          );
          assert.isTrue(
            violations.some(
              (v) => v.includes("[plaintext-secret-file]") && v.includes("provider-auth.bin"),
            ),
          );
          assert.isTrue(
            violations.some(
              (v) => v.includes("[canary-leaked-on-disk]") && v.includes(CANARY_SECRETS[6]),
            ),
          );
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
