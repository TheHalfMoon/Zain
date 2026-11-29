// @effect-diagnostics nodeBuiltinImport:off - OS keyring adapter loads @napi-rs/keyring via createRequire and scopes namespace with SHA-256.

import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export const REPLAY_MARKER_PREFIXES = [
  "dpop-proof-",
  "cloud-mint-nonce-",
  "cloud-mint-jti-",
  "cloud-health-nonce-",
  "cloud-health-jti-",
] as const;

const SAFE_REPLAY_MARKER_NAME_RE = /^[A-Za-z0-9_=-]+$/;

export const isReplayMarkerName = (name: string): boolean =>
  SAFE_REPLAY_MARKER_NAME_RE.test(name) &&
  REPLAY_MARKER_PREFIXES.some((prefix) => name.startsWith(prefix));

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
export const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

export const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class SecretKeyringBackendError extends Schema.TaggedError<SecretKeyringBackendError>()(
  "SecretKeyringBackendError",
  { cause: Schema.Defect() },
) {}

export class CorruptKeyringPayloadError extends Schema.TaggedError<CorruptKeyringPayloadError>()(
  "CorruptKeyringPayloadError",
  {
    resource: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Corrupt keyring payload encoding for ${this.resource}: ${this.detail}.`;
  }
}

export type SecretKeyringFailure = SecretKeyringBackendError | PlatformError.PlatformError;

const isSecretKeyringBackendError = Schema.is(SecretKeyringBackendError);
const isCorruptKeyringPayloadError = Schema.is(CorruptKeyringPayloadError);

const unwrapBackendFailure = (error: SecretKeyringFailure): unknown =>
  isSecretKeyringBackendError(error) ? error.cause : error;

export class SecretKeyringBackend extends Context.Service<
  SecretKeyringBackend,
  {
    readonly get: (
      service: string,
      account: string,
    ) => Effect.Effect<Option.Option<Uint8Array>, SecretKeyringFailure>;
    readonly set: (
      service: string,
      account: string,
      value: Uint8Array,
    ) => Effect.Effect<void, SecretKeyringFailure>;
    readonly remove: (
      service: string,
      account: string,
    ) => Effect.Effect<void, SecretKeyringFailure>;
  }
>()("zain/auth/ServerSecretStore/SecretKeyringBackend") {}

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
// Windows Credential Manager enforces CRED_MAX_CREDENTIAL_BLOB_SIZE = 2560 UTF-16LE bytes (1280 chars).
// Encoding 768 raw bytes as base64url produces <= 1024 ASCII chars (2048 UTF-16LE bytes), staying well under limit.
const KEYRING_CHUNK_RAW_BYTES = 768;
const KEYRING_CHUNK_MANIFEST_PREFIX = "zain-keyring-chunks-v1:";

export const isMissingKeyringEntryError = (error: SecretKeyringBackendError): boolean => {
  if (isCorruptKeyringPayloadError(error.cause)) {
    return false;
  }
  const raw = error.cause;
  const message = raw instanceof Error ? raw.message : String(raw);
  return /\bno matching entry\b|\belement not found\b|\bnoentry\b|\berrsecitemnotfound\b|\bitem not found\b/i.test(
    message,
  );
};

const chunkAccountName = (account: string, index: number): string => `${account}#chunk:${index}`;

function parseChunkManifest(account: string, encoded: string): number | null {
  if (!encoded.startsWith(KEYRING_CHUNK_MANIFEST_PREFIX)) {
    return null;
  }
  const countText = encoded.slice(KEYRING_CHUNK_MANIFEST_PREFIX.length);
  if (!/^[1-9][0-9]*$/.test(countText)) {
    throw new CorruptKeyringPayloadError({
      resource: account,
      detail: "invalid chunk manifest header",
    });
  }
  return Number.parseInt(countText, 10);
}

function decodeBase64UrlChunk(resource: string, encoded: string): Uint8Array {
  if (!BASE64URL_RE.test(encoded)) {
    throw new CorruptKeyringPayloadError({
      resource,
      detail: "invalid base64url characters",
    });
  }
  return Uint8Array.from(Buffer.from(encoded, "base64url"));
}

export function makeOsKeyringBackend(): SecretKeyringBackend["Service"] {
  const require = NodeModule.createRequire(import.meta.url);
  const { AsyncEntry } = require("@napi-rs/keyring") as typeof import("@napi-rs/keyring");

  const deleteOptionalEntry = async (service: string, account: string): Promise<void> => {
    try {
      await new AsyncEntry(service, account).deleteCredential();
    } catch (cause) {
      const wrapped = new SecretKeyringBackendError({ cause });
      if (!isMissingKeyringEntryError(wrapped)) {
        throw cause;
      }
    }
  };

  return {
    get: (service, account) =>
      Effect.tryPromise({
        try: async () => {
          const entry = new AsyncEntry(service, account);
          const encoded = await entry.getPassword();
          if (encoded === undefined || encoded === null) {
            return Option.none<Uint8Array>();
          }
          const chunkCount = parseChunkManifest(account, encoded);
          if (chunkCount === null) {
            return Option.some(decodeBase64UrlChunk(account, encoded));
          }
          const parts: Uint8Array[] = [];
          let totalBytes = 0;
          for (let index = 0; index < chunkCount; index++) {
            const chunkName = chunkAccountName(account, index);
            const chunkEncoded = await new AsyncEntry(service, chunkName).getPassword();
            if (chunkEncoded === undefined || chunkEncoded === null) {
              throw new CorruptKeyringPayloadError({
                resource: account,
                detail: `missing chunk ${index + 1}/${chunkCount}`,
              });
            }
            const chunkBytes = decodeBase64UrlChunk(chunkName, chunkEncoded);
            parts.push(chunkBytes);
            totalBytes += chunkBytes.byteLength;
          }
          const merged = new Uint8Array(totalBytes);
          let offset = 0;
          for (const part of parts) {
            merged.set(part, offset);
            offset += part.byteLength;
          }
          return Option.some(merged);
        },
        catch: (cause) => new SecretKeyringBackendError({ cause }),
      }).pipe(Effect.catchIf(isMissingKeyringEntryError, () => Effect.succeedNone)),
    set: (service, account, value) =>
      Effect.tryPromise({
        try: async () => {
          const entry = new AsyncEntry(service, account);
          const existingManifest = await entry.getPassword().catch((cause) => {
            const wrapped = new SecretKeyringBackendError({ cause });
            if (isMissingKeyringEntryError(wrapped)) return null;
            throw cause;
          });
          let previousChunkCount = 0;
          if (typeof existingManifest === "string") {
            try {
              previousChunkCount = parseChunkManifest(account, existingManifest) ?? 0;
            } catch {
              previousChunkCount = 0;
            }
          }

          if (value.byteLength <= KEYRING_CHUNK_RAW_BYTES) {
            await entry.setPassword(Buffer.from(value).toString("base64url"));
            for (let index = 0; index < previousChunkCount; index++) {
              await deleteOptionalEntry(service, chunkAccountName(account, index));
            }
            return;
          }

          const newChunkCount = Math.ceil(value.byteLength / KEYRING_CHUNK_RAW_BYTES);
          // Write data chunks before updating the manifest pointer so readers never observe torn manifests.
          for (let index = 0; index < newChunkCount; index++) {
            const slice = value.subarray(
              index * KEYRING_CHUNK_RAW_BYTES,
              (index + 1) * KEYRING_CHUNK_RAW_BYTES,
            );
            await new AsyncEntry(service, chunkAccountName(account, index)).setPassword(
              Buffer.from(slice).toString("base64url"),
            );
          }
          await entry.setPassword(`${KEYRING_CHUNK_MANIFEST_PREFIX}${newChunkCount}`);
          for (let index = newChunkCount; index < previousChunkCount; index++) {
            await deleteOptionalEntry(service, chunkAccountName(account, index));
          }
        },
        catch: (cause) => new SecretKeyringBackendError({ cause }),
      }),
    remove: (service, account) =>
      Effect.tryPromise({
        try: async () => {
          const entry = new AsyncEntry(service, account);
          const existingManifest = await entry.getPassword().catch((cause) => {
            const wrapped = new SecretKeyringBackendError({ cause });
            if (isMissingKeyringEntryError(wrapped)) return null;
            throw cause;
          });
          if (typeof existingManifest === "string") {
            let chunkCount = 0;
            try {
              chunkCount = parseChunkManifest(account, existingManifest) ?? 0;
            } catch {
              chunkCount = 0;
            }
            for (let index = 0; index < chunkCount; index++) {
              await deleteOptionalEntry(service, chunkAccountName(account, index));
            }
          }
          await entry.deleteCredential();
        },
        catch: (cause) => new SecretKeyringBackendError({ cause }),
      }).pipe(Effect.catchIf(isMissingKeyringEntryError, () => Effect.void)),
  };
}

const memoryStoresByNamespace = new Map<string, Map<string, Uint8Array>>();

export function makeMemoryKeyringBackend(namespaceKey: string): SecretKeyringBackend["Service"] {
  let namespaceStore = memoryStoresByNamespace.get(namespaceKey);
  if (namespaceStore === undefined) {
    namespaceStore = new Map<string, Uint8Array>();
    memoryStoresByNamespace.set(namespaceKey, namespaceStore);
  }
  const store = namespaceStore;

  return {
    get: (_service, account) =>
      Effect.sync(() =>
        Option.map(Option.fromUndefinedOr(store.get(account)), (bytes) => Uint8Array.from(bytes)),
      ),
    set: (_service, account, value) =>
      Effect.sync(() => {
        store.set(account, Uint8Array.from(value));
      }),
    remove: (_service, account) =>
      Effect.sync(() => {
        store.delete(account);
      }),
  };
}

const keyCreateSemaphores = new Map<string, Semaphore.Semaphore>();

function semaphoreForKey(serviceName: string, account: string): Semaphore.Semaphore {
  const key = `${serviceName}\u0000${account}`;
  let semaphore = keyCreateSemaphores.get(key);
  if (semaphore === undefined) {
    semaphore = Semaphore.makeUnsafe(1);
    keyCreateSemaphores.set(key, semaphore);
  }
  return semaphore;
}

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    readonly directory?: string;
    readonly get: (name: string) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    readonly set: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
  }
>()("zain/auth/ServerSecretStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const crypto = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;

  const resolvedSecretsDir = path.resolve(serverConfig.secretsDir);
  const serviceName = `zain-server-${NodeCrypto.createHash("sha256")
    .update(resolvedSecretsDir)
    .digest("hex")
    .slice(0, 24)}`;
  const replayMarkersDir = path.join(serverConfig.stateDir, "replay-markers");

  const explicitBackend = yield* Effect.serviceOption(SecretKeyringBackend);
  const backend = Option.getOrElse(explicitBackend, () =>
    serverConfig.secretStorageBackend === "memory"
      ? makeMemoryKeyringBackend(resolvedSecretsDir)
      : makeOsKeyringBackend(),
  );

  const ensureReplayMarkersDir = fileSystem
    .makeDirectory(replayMarkersDir, { recursive: true, mode: 0o700 })
    .pipe(
      Effect.andThen(fileSystem.chmod(replayMarkersDir, 0o700)),
      Effect.mapError(
        (cause) =>
          new SecretStoreSecureError({
            resource: `replay markers directory ${replayMarkersDir}`,
            cause,
          }),
      ),
    );

  const resolveMarkerPath = (name: string) => path.join(replayMarkersDir, `${name}.marker`);

  const getMarker: ServerSecretStore["Service"]["get"] = (name) =>
    fileSystem.readFile(resolveMarkerPath(name)).pipe(
      Effect.map((bytes) => Option.some(Uint8Array.from(bytes))),
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeedNone
          : Effect.fail(
              new SecretStoreReadError({
                resource: `replay marker ${name}`,
                cause,
              }),
            ),
      ),
    );

  const setMarker: ServerSecretStore["Service"]["set"] = (name, value) => {
    const markerPath = resolveMarkerPath(name);
    return ensureReplayMarkersDir.pipe(
      Effect.andThen(
        crypto.uuidV4().pipe(
          Effect.mapError(
            (cause) =>
              new SecretStoreTemporaryPathError({
                resource: `replay marker ${name}`,
                cause,
              }),
          ),
          Effect.flatMap((uuid) => {
            const tempPath = `${markerPath}.${uuid}.tmp`;
            return Effect.gen(function* () {
              yield* fileSystem.writeFile(tempPath, value);
              yield* fileSystem.chmod(tempPath, 0o600);
              yield* fileSystem.rename(tempPath, markerPath);
              yield* fileSystem.chmod(markerPath, 0o600);
            }).pipe(
              Effect.catch((cause) =>
                fileSystem.remove(tempPath).pipe(
                  Effect.ignore,
                  Effect.flatMap(() =>
                    Effect.fail(
                      new SecretStorePersistError({
                        resource: `replay marker ${name}`,
                        cause,
                      }),
                    ),
                  ),
                ),
              ),
            );
          }),
        ),
      ),
    );
  };

  const createMarker: ServerSecretStore["Service"]["create"] = (name, value) => {
    const markerPath = resolveMarkerPath(name);
    return ensureReplayMarkersDir.pipe(
      Effect.andThen(
        crypto.uuidV4().pipe(
          Effect.mapError(
            (cause) =>
              new SecretStoreTemporaryPathError({
                resource: `replay marker ${name}`,
                cause,
              }),
          ),
          Effect.flatMap((uuid) => {
            const tempPath = `${markerPath}.${uuid}.tmp`;
            return Effect.gen(function* () {
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
                  yield* file.writeAll(value);
                  yield* file.sync;
                }),
              );
              yield* fileSystem.chmod(tempPath, 0o600);
              yield* fileSystem.link(tempPath, markerPath);
            }).pipe(
              Effect.ensuring(fileSystem.remove(tempPath).pipe(Effect.ignore)),
              Effect.mapError(
                (cause) =>
                  new SecretStorePersistError({
                    resource: `replay marker ${name}`,
                    cause,
                  }),
              ),
            );
          }),
        ),
      ),
    );
  };

  const removeMarker: ServerSecretStore["Service"]["remove"] = (name) =>
    fileSystem.remove(resolveMarkerPath(name)).pipe(
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.void
          : Effect.fail(
              new SecretStoreRemoveError({
                resource: `replay marker ${name}`,
                cause,
              }),
            ),
      ),
    );

  const getKeyring: ServerSecretStore["Service"]["get"] = (name) =>
    backend.get(serviceName, name).pipe(
      Effect.map((found) => Option.map(found, (bytes) => Uint8Array.from(bytes))),
      Effect.mapError(
        (cause) =>
          new SecretStoreReadError({
            resource: `secret ${name}`,
            cause: unwrapBackendFailure(cause),
          }),
      ),
    );

  const setKeyringUnlocked: ServerSecretStore["Service"]["set"] = (name, value) =>
    backend.set(serviceName, name, Uint8Array.from(value)).pipe(
      Effect.mapError(
        (cause) =>
          new SecretStorePersistError({
            resource: `secret ${name}`,
            cause: unwrapBackendFailure(cause),
          }),
      ),
    );

  const setKeyring: ServerSecretStore["Service"]["set"] = (name, value) =>
    semaphoreForKey(serviceName, name).withPermits(1)(setKeyringUnlocked(name, value));

  const createKeyring: ServerSecretStore["Service"]["create"] = (name, value) =>
    semaphoreForKey(serviceName, name).withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* backend.get(serviceName, name).pipe(
          Effect.mapError(
            (cause) =>
              new SecretStorePersistError({
                resource: `secret ${name}`,
                cause: unwrapBackendFailure(cause),
              }),
          ),
        );
        if (Option.isSome(existing)) {
          return yield* new SecretStorePersistError({
            resource: `secret ${name}`,
            cause: PlatformError.systemError({
              _tag: "AlreadyExists",
              module: "FileSystem",
              method: "open",
              pathOrDescriptor: name,
              description: "Secret already exists.",
            }),
          });
        }
        yield* setKeyringUnlocked(name, value);
      }),
    );

  const removeKeyring: ServerSecretStore["Service"]["remove"] = (name) =>
    semaphoreForKey(serviceName, name).withPermits(1)(
      backend.remove(serviceName, name).pipe(
        Effect.mapError(
          (cause) =>
            new SecretStoreRemoveError({
              resource: `secret ${name}`,
              cause: unwrapBackendFailure(cause),
            }),
        ),
      ),
    );

  const get: ServerSecretStore["Service"]["get"] = (name) =>
    (isReplayMarkerName(name) ? getMarker(name) : getKeyring(name)).pipe(
      Effect.withSpan("ServerSecretStore.get"),
    );

  const set: ServerSecretStore["Service"]["set"] = (name, value) =>
    (isReplayMarkerName(name) ? setMarker(name, value) : setKeyring(name, value)).pipe(
      Effect.withSpan("ServerSecretStore.set"),
    );

  const create: ServerSecretStore["Service"]["create"] = (name, value) =>
    isReplayMarkerName(name) ? createMarker(name, value) : createKeyring(name, value);

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: `secret ${name}`,
                    cause,
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? get(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: `secret ${name}`,
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  const remove: ServerSecretStore["Service"]["remove"] = (name) =>
    (isReplayMarkerName(name) ? removeMarker(name) : removeKeyring(name)).pipe(
      Effect.withSpan("ServerSecretStore.remove"),
    );

  return ServerSecretStore.of({
    directory: serverConfig.secretsDir,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
  });
});

export const layer = Layer.effect(ServerSecretStore, make);
