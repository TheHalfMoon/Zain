// @effect-diagnostics nodeBuiltinImport:off - Test helper derives OS keyring namespace hash for verification.
import * as NodeCrypto from "node:crypto";
import { AsyncEntry } from "@napi-rs/keyring";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerServerConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "zain-secret-store-test-" });

const layerPermissionDeniedBackend = Layer.succeed(
  ServerSecretStore.SecretKeyringBackend,
  ServerSecretStore.SecretKeyringBackend.of({
    get: (_service, account) =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFile",
          pathOrDescriptor: account,
          description: "Permission denied while reading keyring secret.",
        }),
      ),
    set: (_service, account) =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "writeFile",
          pathOrDescriptor: account,
          description: "Permission denied while persisting keyring secret.",
        }),
      ),
    remove: () => Effect.void,
  }),
);

const layerPermissionDeniedSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provide(layerPermissionDeniedBackend),
  );

const layerPersistFailureBackend = Layer.succeed(
  ServerSecretStore.SecretKeyringBackend,
  ServerSecretStore.SecretKeyringBackend.of({
    get: () => Effect.succeedNone,
    set: (_service, account) =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "rename",
          pathOrDescriptor: account,
          description: "Permission denied while persisting keyring secret.",
        }),
      ),
    remove: () => Effect.void,
  }),
);

const layerRenameFailureSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provide(layerPersistFailureBackend),
  );

const layerConcurrentReadMissBackend = Layer.effect(
  ServerSecretStore.SecretKeyringBackend,
  Effect.gen(function* () {
    const map = new Map<string, Uint8Array>();
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return ServerSecretStore.SecretKeyringBackend.of({
      get: (_service, account) =>
        account === "session-signing-key"
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return Effect.sync(() =>
                    Option.map(Option.fromUndefinedOr(map.get(account)), (v) => Uint8Array.from(v)),
                  );
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return Option.none<Uint8Array>();
                });
              }),
            )
          : Effect.sync(() =>
              Option.map(Option.fromUndefinedOr(map.get(account)), (v) => Uint8Array.from(v)),
            ),
      set: (_service, account, value) =>
        Effect.sync(() => {
          map.set(account, Uint8Array.from(value));
        }),
      remove: (_service, account) =>
        Effect.sync(() => {
          map.delete(account);
        }),
    });
  }),
);

const layerConcurrentCreateSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provide(layerConcurrentReadMissBackend),
  );

function expectedServiceName(secretsDir: string, pathService: Path.Path): string {
  const resolved = pathService.resolve(secretsDir);
  return `zain-server-${NodeCrypto.createHash("sha256").update(resolved).digest("hex").slice(0, 24)}`;
}

function makeFakeRawKeyringStore(options?: {
  readonly throwOnMissing?: boolean;
  readonly onSet?: (service: string, account: string, password: string) => void;
}) {
  const raw = new Map<string, string>();
  const key = (service: string, account: string) => `${service}\u0000${account}`;
  const store: ServerSecretStore.RawKeyringPasswordStore = {
    getPassword: async (service, account) => {
      const value = raw.get(key(service, account));
      if (value === undefined) {
        if (options?.throwOnMissing) {
          throw new Error("Element not found");
        }
        return null;
      }
      return value;
    },
    setPassword: async (service, account, password) => {
      options?.onSet?.(service, account, password);
      raw.set(key(service, account), password);
    },
    deleteCredential: async (service, account) => {
      const existed = raw.delete(key(service, account));
      if (!existed && options?.throwOnMissing) {
        throw new Error("No matching entry found");
      }
    },
  };
  return { raw, store, key };
}

it.layer(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer))(
  "ServerSecretStore.layer",
  (it) => {
    it.effect(
      "reuses an existing secret instead of regenerating it and creates no .bin files",
      () =>
        Effect.gen(function* () {
          const secretStore = yield* ServerSecretStore.ServerSecretStore;
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;

          const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
          const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

          assert.deepEqual(Array.from(second), Array.from(first));
          assert.isFalse(yield* fs.exists(config.secretsDir));
        }).pipe(Effect.provide(Layer.provideMerge(ServerSecretStore.layer, layerServerConfig()))),
    );

    it.effect("returns the persisted secret when concurrent creators race", () =>
      Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;

        const [first, second] = yield* Effect.all(
          [
            secretStore.getOrCreateRandom("session-signing-key", 32),
            secretStore.getOrCreateRandom("session-signing-key", 32),
          ],
          { concurrency: "unbounded" },
        );
        const persisted = yield* secretStore.get("session-signing-key");
        const persistedBytes = Option.getOrThrow(persisted);

        assert.deepEqual(Array.from(first), Array.from(persistedBytes));
        assert.deepEqual(Array.from(second), Array.from(persistedBytes));
      }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
    );

    it.effect("propagates read failures other than missing-entry errors", () =>
      Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;

        const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

        assert.instanceOf(error, ServerSecretStore.SecretStoreReadError);
        assert.include(error.message, "Failed to read secret session-signing-key.");
        assert.isTrue(Predicate.isTagged(error.cause, "PlatformError"));
        if (Predicate.isTagged(error.cause, "PlatformError")) {
          assert.equal(error.cause.reason._tag, "PermissionDenied");
        }
      }).pipe(Effect.provide(layerPermissionDeniedSecretStore())),
    );

    it.effect("propagates write failures instead of treating them as success", () =>
      Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;

        const error = yield* Effect.flip(
          secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
        );

        assert.instanceOf(error, ServerSecretStore.SecretStorePersistError);
        assert.include(error.message, "Failed to persist secret session-signing-key.");
        assert.isTrue(Predicate.isTagged(error.cause, "PlatformError"));
        if (Predicate.isTagged(error.cause, "PlatformError")) {
          assert.equal(error.cause.reason._tag, "PermissionDenied");
        }
      }).pipe(Effect.provide(layerRenameFailureSecretStore())),
    );

    it.effect("round-trips secrets through the real OS keyring without writing .bin files", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseConfig = yield* ServerConfig.ServerConfig;
        const isolatedSecretsDir = path.join(baseConfig.secretsDir, globalThis.crypto.randomUUID());
        const keyringConfigLayer = Layer.succeed(ServerConfig.ServerConfig, {
          ...baseConfig,
          secretsDir: isolatedSecretsDir,
          secretStorageBackend: "keyring",
        });

        yield* Effect.gen(function* () {
          const secretStore = yield* ServerSecretStore.ServerSecretStore;
          const secretName = `zain-sec12-live-keyring-${globalThis.crypto.randomUUID()}`;
          const initialBytes = new TextEncoder().encode("zain-live-keyring-secret-v1");
          const multiKbOAuthBytes = new TextEncoder().encode(
            JSON.stringify({
              clientId: "oaiapp_sec12_test",
              accessToken: "eyJhbGciOiJSUzI1NiJ9." + "a".repeat(1600),
              refreshToken: "rt_" + "r".repeat(1400),
              idToken: "id_" + "i".repeat(1400),
            }),
          );
          const shrunkBytes = new TextEncoder().encode("zain-live-keyring-secret-shrunk");

          yield* Effect.gen(function* () {
            yield* secretStore.create(secretName, initialBytes);
            const duplicate = yield* Effect.flip(secretStore.create(secretName, shrunkBytes));
            assert.isTrue(ServerSecretStore.isSecretAlreadyExistsError(duplicate));

            const loaded = Option.getOrThrow(yield* secretStore.get(secretName));
            assert.deepEqual(Array.from(loaded), Array.from(initialBytes));

            // Verify >4 KB OAuth-sized payloads succeed past Windows CredWriteW 2560-byte limit.
            yield* secretStore.set(secretName, multiKbOAuthBytes);
            const loadedLarge = Option.getOrThrow(yield* secretStore.get(secretName));
            assert.deepEqual(Array.from(loadedLarge), Array.from(multiKbOAuthBytes));

            // Overwriting a chunked payload with a small secret cleans up chunks cleanly.
            yield* secretStore.set(secretName, shrunkBytes);
            const overwritten = Option.getOrThrow(yield* secretStore.get(secretName));
            assert.deepEqual(Array.from(overwritten), Array.from(shrunkBytes));

            yield* secretStore.remove(secretName);
            assert.isTrue(Option.isNone(yield* secretStore.get(secretName)));
            assert.isFalse(yield* fs.exists(isolatedSecretsDir));
          }).pipe(Effect.ensuring(secretStore.remove(secretName).pipe(Effect.ignore)));
        }).pipe(Effect.provide(Layer.provide(ServerSecretStore.layer, keyringConfigLayer)));
      }).pipe(Effect.provide(layerServerConfig())),
    );

    it.effect(
      "does not misclassify D-Bus/keychain backend failures containing 'not found' or corrupt payload errors",
      () =>
        Effect.gen(function* () {
          const secretStore = yield* ServerSecretStore.ServerSecretStore;
          const corruptErr = yield* Effect.flip(secretStore.get("entry-not-found-account"));
          assert.instanceOf(corruptErr, ServerSecretStore.SecretStoreReadError);
        }).pipe(
          Effect.provide(
            ServerSecretStore.layer.pipe(
              Layer.provide(layerServerConfig()),
              Layer.provide(
                Layer.succeed(
                  ServerSecretStore.SecretKeyringBackend,
                  ServerSecretStore.SecretKeyringBackend.of({
                    get: (_service, account) =>
                      Effect.fail(
                        new ServerSecretStore.SecretKeyringBackendError({
                          cause: new ServerSecretStore.CorruptKeyringPayloadError({
                            resource: account,
                            detail: "corrupt base64url",
                          }),
                        }),
                      ),
                    set: () => Effect.void,
                    remove: () => Effect.void,
                  }),
                ),
              ),
            ),
          ),
        ),
    );

    it.effect(
      "propagates real OS keyring errors whose message happens to contain 'not found' without treating them as empty",
      () =>
        Effect.gen(function* () {
          assert.isFalse(
            ServerSecretStore.isMissingKeyringEntryError(
              new ServerSecretStore.SecretKeyringBackendError({
                cause: new Error("Platform failure: D-Bus interface not found"),
              }),
            ),
          );
          assert.isFalse(
            ServerSecretStore.isMissingKeyringEntryError(
              new ServerSecretStore.SecretKeyringBackendError({
                cause: new ServerSecretStore.CorruptKeyringPayloadError({
                  resource: "entry-not-found-account",
                  detail: "corrupt",
                }),
              }),
            ),
          );
          assert.isTrue(
            ServerSecretStore.isMissingKeyringEntryError(
              new ServerSecretStore.SecretKeyringBackendError({
                cause: new Error("No matching entry found in secure storage"),
              }),
            ),
          );
          assert.isTrue(
            ServerSecretStore.isMissingKeyringEntryError(
              new ServerSecretStore.SecretKeyringBackendError({
                cause: new Error("Element not found"),
              }),
            ),
          );
          const secretStore = yield* ServerSecretStore.ServerSecretStore;
          const err = yield* Effect.flip(secretStore.get("any-secret"));
          assert.instanceOf(err, ServerSecretStore.SecretStoreReadError);
        }).pipe(
          Effect.provide(
            ServerSecretStore.layer.pipe(
              Layer.provide(layerServerConfig()),
              Layer.provide(
                Layer.succeed(
                  ServerSecretStore.SecretKeyringBackend,
                  ServerSecretStore.SecretKeyringBackend.of({
                    get: () =>
                      Effect.fail(
                        new ServerSecretStore.SecretKeyringBackendError({
                          cause: new Error("Platform failure: D-Bus interface not found"),
                        }),
                      ),
                    set: () => Effect.void,
                    remove: () => Effect.void,
                  }),
                ),
              ),
            ),
          ),
        ),
    );

    it.effect(
      "detects missing, tampered, swapped, and corrupt v2 chunked keyring entries (fail closed)",
      () =>
        Effect.gen(function* () {
          const { raw, store, key } = makeFakeRawKeyringStore({ throwOnMissing: true });
          const chunkedBackend = ServerSecretStore.makeChunkedKeyringBackend(store);
          const secretStoreLayer = Layer.fresh(ServerSecretStore.layer).pipe(
            Layer.provideMerge(layerServerConfig()),
            Layer.provide(Layer.succeed(ServerSecretStore.SecretKeyringBackend, chunkedBackend)),
          );

          yield* Effect.gen(function* () {
            const secretStore = yield* ServerSecretStore.ServerSecretStore;
            const config = yield* ServerConfig.ServerConfig;
            const pathService = yield* Path.Path;
            const service = expectedServiceName(config.secretsDir, pathService);
            const payload = Uint8Array.from(
              { length: 2500 },
              (_, index) => (index * 37 + Math.floor(index / 768) * 19) % 256,
            );

            yield* secretStore.set("oauth-token", payload);
            const manifest = raw.get(key(service, "oauth-token"))!;
            assert.isTrue(manifest.startsWith("zain-keyring-chunks-v2:a:4:"));

            // 1. Corrupt 1 character in chunk 1 -> SHA-256 verification fails closed.
            const origChunk1 = raw.get(key(service, "oauth-token#chunk:a:1"))!;
            const flippedChar = origChunk1.startsWith("A") ? "B" : "A";
            raw.set(key(service, "oauth-token#chunk:a:1"), `${flippedChar}${origChunk1.slice(1)}`);
            const tamperErr = yield* Effect.flip(secretStore.get("oauth-token"));
            assert.instanceOf(tamperErr, ServerSecretStore.SecretStoreReadError);
            assert.isTrue(
              tamperErr.cause instanceof ServerSecretStore.CorruptKeyringPayloadError &&
                tamperErr.cause.detail.includes("sha256 mismatch"),
            );

            // 2. Restore chunk 1 and swap chunk 0 <-> chunk 1 -> SHA-256 catches chunk reordering.
            raw.set(key(service, "oauth-token#chunk:a:1"), origChunk1);
            const origChunk0 = raw.get(key(service, "oauth-token#chunk:a:0"))!;
            raw.set(
              key(service, "oauth-token#chunk:a:0"),
              raw.get(key(service, "oauth-token#chunk:a:1"))!,
            );
            raw.set(key(service, "oauth-token#chunk:a:1"), origChunk0);
            const swapErr = yield* Effect.flip(secretStore.get("oauth-token"));
            assert.instanceOf(swapErr, ServerSecretStore.SecretStoreReadError);
            assert.isTrue(
              swapErr.cause instanceof ServerSecretStore.CorruptKeyringPayloadError &&
                swapErr.cause.detail.includes("sha256 mismatch"),
            );
            raw.set(key(service, "oauth-token#chunk:a:0"), origChunk0);
            raw.set(key(service, "oauth-token#chunk:a:1"), origChunk1);

            // 3. Delete chunk 2 (missing-entry error thrown by OS store) -> fails closed, never Option.none().
            raw.delete(key(service, "oauth-token#chunk:a:2"));
            const missingErr = yield* Effect.flip(secretStore.get("oauth-token"));
            assert.instanceOf(missingErr, ServerSecretStore.SecretStoreReadError);
            assert.isTrue(
              missingErr.cause instanceof ServerSecretStore.CorruptKeyringPayloadError &&
                missingErr.cause.detail.includes("missing chunk 3/4"),
            );

            // 4. Corrupt v2 manifest header -> fails closed.
            raw.set(key(service, "oauth-token"), "zain-keyring-chunks-v2:z:4:bad");
            const headerErr = yield* Effect.flip(secretStore.get("oauth-token"));
            assert.instanceOf(headerErr, ServerSecretStore.SecretStoreReadError);
            assert.instanceOf(headerErr.cause, ServerSecretStore.CorruptKeyringPayloadError);
          }).pipe(Effect.provide(secretStoreLayer));
        }),
    );

    it.effect(
      "preserves prior intact secret on interrupted multi-chunk overwrite and purges all chunks",
      () =>
        Effect.gen(function* () {
          let abortOnChunkAccount: string | null = null;
          const { raw, store, key } = makeFakeRawKeyringStore({
            onSet: (_service, account) => {
              if (abortOnChunkAccount !== null && account === abortOnChunkAccount) {
                throw new Error("Simulated mid-write keyring I/O failure");
              }
            },
          });
          const chunkedBackend = ServerSecretStore.makeChunkedKeyringBackend(store);
          const secretStoreLayer = Layer.fresh(ServerSecretStore.layer).pipe(
            Layer.provideMerge(layerServerConfig()),
            Layer.provide(Layer.succeed(ServerSecretStore.SecretKeyringBackend, chunkedBackend)),
          );

          yield* Effect.gen(function* () {
            const secretStore = yield* ServerSecretStore.ServerSecretStore;
            const config = yield* ServerConfig.ServerConfig;
            const pathService = yield* Path.Path;
            const service = expectedServiceName(config.secretsDir, pathService);

            const payloadV1 = Uint8Array.from({ length: 2400 }, (_, i) => (i + 1) % 251);
            const payloadV2 = Uint8Array.from({ length: 2500 }, (_, i) => (i + 99) % 251);
            const payloadV3 = Uint8Array.from({ length: 1200 }, (_, i) => (i + 7) % 251);
            const payloadV4Small = Uint8Array.from([42, 43, 44]);

            // Interrupted initial write at chunk a:1 leaves nothing readable.
            abortOnChunkAccount = "oauth#chunk:a:1";
            const initialFail = yield* Effect.flip(secretStore.set("oauth", payloadV1));
            assert.instanceOf(initialFail, ServerSecretStore.SecretStorePersistError);
            assert.isTrue(Option.isNone(yield* secretStore.get("oauth")));

            // Healthy write commits slot a and recovers cleanly.
            abortOnChunkAccount = null;
            yield* secretStore.set("oauth", payloadV1);
            assert.deepEqual(
              Array.from(Option.getOrThrow(yield* secretStore.get("oauth"))),
              Array.from(payloadV1),
            );

            // Interrupted overwrite into slot b at chunk b:3 (leaving b:0..b:2) must keep payloadV1 intact.
            abortOnChunkAccount = "oauth#chunk:b:3";
            const overwriteFail = yield* Effect.flip(secretStore.set("oauth", payloadV2));
            assert.instanceOf(overwriteFail, ServerSecretStore.SecretStorePersistError);
            assert.deepEqual(
              Array.from(Option.getOrThrow(yield* secretStore.get("oauth"))),
              Array.from(payloadV1),
            );
            assert.isTrue(raw.has(key(service, "oauth#chunk:b:2")));

            // Successful smaller 2-chunk overwrite commits slot b and cleans slot a AND trailing b:2 orphan.
            abortOnChunkAccount = null;
            yield* secretStore.set("oauth", payloadV3);
            assert.deepEqual(
              Array.from(Option.getOrThrow(yield* secretStore.get("oauth"))),
              Array.from(payloadV3),
            );
            assert.isFalse(raw.has(key(service, "oauth#chunk:a:0")));
            assert.isFalse(raw.has(key(service, "oauth#chunk:b:2")));

            // Legacy v1 chunk entries also clean up when overwritten or removed.
            raw.set(key(service, "legacy"), "zain-keyring-chunks-v1:2");
            raw.set(key(service, "legacy#chunk:0"), Buffer.from([1, 2]).toString("base64url"));
            raw.set(key(service, "legacy#chunk:1"), Buffer.from([3, 4]).toString("base64url"));
            assert.deepEqual(
              Array.from(Option.getOrThrow(yield* secretStore.get("legacy"))),
              [1, 2, 3, 4],
            );
            yield* secretStore.remove("legacy");
            assert.isFalse(raw.has(key(service, "legacy#chunk:0")));
            assert.isFalse(raw.has(key(service, "legacy#chunk:1")));

            // Shrinking to inline secret leaves only the single root key, then remove empties the store.
            yield* secretStore.set("oauth", payloadV4Small);
            assert.deepEqual(
              Array.from(Option.getOrThrow(yield* secretStore.get("oauth"))),
              Array.from(payloadV4Small),
            );
            assert.equal(raw.size, 1);

            yield* secretStore.remove("oauth");
            assert.isTrue(Option.isNone(yield* secretStore.get("oauth")));
            assert.equal(raw.size, 0);
          }).pipe(Effect.provide(secretStoreLayer));
        }),
    );

    it.effect(
      "serializes concurrent multi-chunk updates and reads without torn payloads or leaked chunks",
      () =>
        Effect.gen(function* () {
          const { raw, store } = makeFakeRawKeyringStore();
          const chunkedBackend = ServerSecretStore.makeChunkedKeyringBackend(store);
          const secretStoreLayer = Layer.fresh(ServerSecretStore.layer).pipe(
            Layer.provideMerge(layerServerConfig()),
            Layer.provide(Layer.succeed(ServerSecretStore.SecretKeyringBackend, chunkedBackend)),
          );

          yield* Effect.gen(function* () {
            const secretStore = yield* ServerSecretStore.ServerSecretStore;
            const candidates = Array.from({ length: 8 }, (_, round) =>
              round % 3 === 0
                ? Uint8Array.from({ length: 48 }, (i) => (round * 13 + i) % 256)
                : Uint8Array.from({ length: 2400 + round * 100 }, (i) => (round * 29 + i) % 256),
            );
            const serializedCandidates = new Set(
              candidates.map((bytes) => Buffer.from(bytes).toString("hex")),
            );

            const [, readResults] = yield* Effect.all(
              [
                Effect.all(
                  candidates.map((payload) => secretStore.set("concurrent-oauth", payload)),
                  { concurrency: "unbounded" },
                ),
                Effect.all(
                  Array.from({ length: 6 }, () => secretStore.get("concurrent-oauth")),
                  { concurrency: "unbounded" },
                ),
              ],
              { concurrency: "unbounded" },
            );

            for (const observed of readResults) {
              if (Option.isSome(observed)) {
                assert.isTrue(
                  serializedCandidates.has(Buffer.from(observed.value).toString("hex")),
                );
              }
            }

            assert.isAbove(raw.size, 0);
            const finalBytes = Option.getOrThrow(yield* secretStore.get("concurrent-oauth"));
            assert.isTrue(serializedCandidates.has(Buffer.from(finalBytes).toString("hex")));

            yield* secretStore.remove("concurrent-oauth");
            assert.equal(raw.size, 0);
          }).pipe(Effect.provide(secretStoreLayer));
        }),
    );

    it.effect(
      "cleans live OS keyring multi-chunk entries completely on overwrite and removal, with cross-namespace isolation",
      () =>
        Effect.gen(function* () {
          const baseConfig = yield* ServerConfig.ServerConfig;
          const pathService = yield* Path.Path;
          const dirA = pathService.join(
            baseConfig.secretsDir,
            `iso-a-${globalThis.crypto.randomUUID()}`,
          );
          const dirB = pathService.join(
            baseConfig.secretsDir,
            `iso-b-${globalThis.crypto.randomUUID()}`,
          );
          const configA = {
            ...baseConfig,
            secretsDir: dirA,
            secretStorageBackend: "keyring" as const,
          };
          const configB = {
            ...baseConfig,
            secretsDir: dirB,
            secretStorageBackend: "keyring" as const,
          };
          const serviceA = expectedServiceName(dirA, pathService);
          const secretName = `zain-sec12-slot-verify-${globalThis.crypto.randomUUID()}`;

          const storeALayer = Layer.fresh(ServerSecretStore.layer).pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, configA)),
          );
          const storeBLayer = Layer.fresh(ServerSecretStore.layer).pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, configB)),
          );

          const largeA1 = new Uint8Array(2600).fill(0x41);
          const largeA2 = new Uint8Array(2600).fill(0x42);
          const smallB = new Uint8Array(32).fill(0x43);

          const readOsEntryOrNull = (account: string) =>
            Effect.promise(async () => {
              try {
                return (await new AsyncEntry(serviceA, account).getPassword()) ?? null;
              } catch (cause) {
                if (
                  ServerSecretStore.isMissingKeyringEntryError(
                    new ServerSecretStore.SecretKeyringBackendError({ cause }),
                  )
                ) {
                  return null;
                }
                throw cause;
              }
            });

          yield* Effect.gen(function* () {
            const storeA = yield* ServerSecretStore.ServerSecretStore;
            yield* Effect.gen(function* () {
              yield* storeA.set(secretName, largeA1);
              const slotA0 = yield* readOsEntryOrNull(`${secretName}#chunk:a:0`);
              assert.isString(slotA0);

              // Second multi-chunk write moves to slot b and removes slot a chunks from OS keyring.
              yield* storeA.set(secretName, largeA2);
              const slotB0 = yield* readOsEntryOrNull(`${secretName}#chunk:b:0`);
              const staleA0 = yield* readOsEntryOrNull(`${secretName}#chunk:a:0`);
              assert.isString(slotB0);
              assert.isNull(staleA0);

              // Distinct namespace config B cannot read or overwrite namespace A's secret of the same name.
              yield* Effect.gen(function* () {
                const storeB = yield* ServerSecretStore.ServerSecretStore;
                yield* Effect.gen(function* () {
                  assert.isTrue(Option.isNone(yield* storeB.get(secretName)));
                  yield* storeB.set(secretName, smallB);
                  assert.deepEqual(
                    Array.from(Option.getOrThrow(yield* storeB.get(secretName))),
                    Array.from(smallB),
                  );
                }).pipe(Effect.ensuring(storeB.remove(secretName).pipe(Effect.ignore)));
              }).pipe(Effect.provide(storeBLayer));

              assert.deepEqual(
                Array.from(Option.getOrThrow(yield* storeA.get(secretName))),
                Array.from(largeA2),
              );

              // Removing from namespace A deletes both root manifest and all OS keyring chunks.
              yield* storeA.remove(secretName);
              for (const account of [
                secretName,
                `${secretName}#chunk:a:0`,
                `${secretName}#chunk:b:0`,
                `${secretName}#chunk:b:3`,
              ]) {
                assert.isNull(yield* readOsEntryOrNull(account));
              }
            }).pipe(Effect.ensuring(storeA.remove(secretName).pipe(Effect.ignore)));
          }).pipe(Effect.provide(storeALayer));
        }).pipe(Effect.provide(layerServerConfig())),
    );
  },
);
