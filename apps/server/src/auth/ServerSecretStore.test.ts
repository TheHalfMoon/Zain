import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerSecretStore.layer", (it) => {
  it.effect("reuses an existing secret instead of regenerating it and creates no .bin files", () =>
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
});
