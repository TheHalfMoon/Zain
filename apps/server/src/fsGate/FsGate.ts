import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { resolveZainCorePath, ZainCorePathError } from "../coreBridge/resolveZainCorePath.ts";
import {
  type ContainedProcessHandle,
  ProcessHost,
  type ProcessHostError,
} from "../process/ProcessHost.ts";

export type FileObjectId = {
  readonly volumeSerial: string;
  readonly fileId: string;
  readonly linkCount: number;
};

export type FsGateWriteReceipt = {
  readonly preimageObjectId: FileObjectId | null;
  readonly stagedObjectId: FileObjectId;
  readonly postObjectId: FileObjectId;
};

export type FsGateMetadata = {
  readonly objectId: FileObjectId;
  readonly isDir: boolean;
  readonly isFile: boolean;
  readonly sizeBytes: number;
  readonly modifiedEpochMs: number | null;
};

export type FsGateDirEntry = {
  readonly name: string;
  readonly isDir: boolean;
  readonly isFile: boolean;
  readonly isReparsePoint: boolean;
  readonly sizeBytes: number;
};

export type FsGateBatchReadItem =
  | {
      readonly path: string;
      readonly ok: true;
      readonly bytes: Buffer;
      readonly objectId: FileObjectId;
    }
  | {
      readonly path: string;
      readonly ok: false;
      readonly code: string;
      readonly error: string;
    };

export class FsGateError extends Error {
  readonly code: string;
  override readonly cause?: unknown;

  constructor(code: string, message: string, cause?: unknown) {
    super(message);
    this.name = "FsGateError";
    this.code = code;
    this.cause = cause;
  }
}

export type DiskQuotaOverride = {
  readonly availableBytes: number;
  readonly totalBytes: number;
};

export type FsGateCallOptions = {
  readonly allowCloudReparse?: boolean;
  readonly quotaOverride?: DiskQuotaOverride;
};

/** Test-only quota override for isolating H-08 / R1 fixtures on constrained dev drives; zero production callers. */
export class FsGateTestQuotaService extends Context.Service<
  FsGateTestQuotaService,
  DiskQuotaOverride
>()("zain/fsGate/FsGate/FsGateTestQuotaService") {}

export type DiskReserveCheckResult = {
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly requiredReserveBytes: number;
};

export interface FsGateShape {
  readonly stat: (
    root: string,
    relPath: string,
    options?: FsGateCallOptions,
  ) => Effect.Effect<FileObjectId | null, FsGateError>;
  readonly statMetadata: (
    root: string,
    relPath: string,
    options?: FsGateCallOptions,
  ) => Effect.Effect<FsGateMetadata | null, FsGateError>;
  readonly createDirectory: (
    root: string,
    relPath: string,
    options?: FsGateCallOptions,
  ) => Effect.Effect<FileObjectId, FsGateError>;
  readonly listDirectory: (
    root: string,
    relPath: string,
    options?: FsGateCallOptions,
  ) => Effect.Effect<ReadonlyArray<FsGateDirEntry>, FsGateError>;
  readonly batchReadBytes: (
    root: string,
    relPaths: ReadonlyArray<string>,
    options?: FsGateCallOptions & { readonly rejectHardlinks?: boolean },
  ) => Effect.Effect<ReadonlyArray<FsGateBatchReadItem>, FsGateError>;
  readonly readBytes: (
    root: string,
    relPath: string,
    options?: FsGateCallOptions & { readonly rejectHardlinks?: boolean },
  ) => Effect.Effect<{ readonly bytes: Buffer; readonly objectId: FileObjectId }, FsGateError>;
  readonly writeAtomic: (
    root: string,
    relPath: string,
    bytes: Buffer | string,
    expectedPreimage?: FileObjectId | null,
    options?: FsGateCallOptions,
  ) => Effect.Effect<FsGateWriteReceipt, FsGateError>;
  readonly writeInPlaceChecked: (
    root: string,
    relPath: string,
    bytes: Buffer | string,
    options?: FsGateCallOptions,
  ) => Effect.Effect<FileObjectId, FsGateError>;
  readonly renameWithinRoot: (
    root: string,
    fromRelPath: string,
    toRelPath: string,
    replaceExisting?: boolean,
    options?: FsGateCallOptions,
  ) => Effect.Effect<FileObjectId, FsGateError>;
  readonly deleteFile: (
    root: string,
    relPath: string,
    expectedPreimage?: FileObjectId | null,
    options?: FsGateCallOptions,
  ) => Effect.Effect<void, FsGateError>;
  readonly checkDiskReserve: (input: {
    readonly root: string;
    readonly writeBytes?: number;
    readonly quotaOverride?: DiskQuotaOverride;
  }) => Effect.Effect<DiskReserveCheckResult, FsGateError>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeObjectId = (raw: unknown): Effect.Effect<FileObjectId, FsGateError> => {
  if (!isRecord(raw)) {
    return Effect.fail(new FsGateError("malformed_response", "expected object for file object id"));
  }
  const volumeSerial = raw.volume_serial;
  const fileId = raw.file_id;
  const linkCount = raw.link_count;
  if (
    typeof volumeSerial !== "string" ||
    typeof fileId !== "string" ||
    typeof linkCount !== "number"
  ) {
    return Effect.fail(
      new FsGateError("malformed_response", "invalid FileObjectId fields in fs-gate output"),
    );
  }
  return Effect.succeed({ volumeSerial, fileId, linkCount });
};

const toWirePreimage = (
  preimage: FileObjectId | null | undefined,
): Record<string, unknown> | undefined =>
  preimage
    ? {
        volume_serial: preimage.volumeSerial,
        file_id: preimage.fileId,
        link_count: preimage.linkCount,
      }
    : undefined;

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const parseJsonSafe = (text: string): unknown => Option.getOrNull(decodeUnknownJson(text.trim()));

export class FsGate extends Context.Service<FsGate, FsGateShape>()("zain/fsGate/FsGate") {
  static readonly layer = Layer.effect(
    FsGate,
    Effect.gen(function* () {
      const processHost = yield* ProcessHost;
      const env = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const layerQuota = Option.getOrUndefined(yield* Effect.serviceOption(FsGateTestQuotaService));

      interface PersistentFsGateWorker {
        readonly semaphore: Semaphore.Semaphore;
        readonly handle: ContainedProcessHandle;
        readonly sendLine: (lineJson: string) => Effect.Effect<string, FsGateError>;
        readonly shutdown: Effect.Effect<void>;
      }

      const workers = new Map<string, PersistentFsGateWorker>();

      const createPersistentWorker = Effect.fn("FsGate.createPersistentWorker")(function* (
        workerKey: string,
        corePath: string,
        allowCloudReparse: boolean,
        quota: DiskQuotaOverride | undefined,
      ): Effect.fn.Return<PersistentFsGateWorker, FsGateError> {
        const serveArgs: Array<string> = ["--fs-gate-serve"];
        if (process.pid > 0) {
          serveArgs.push("--parent-pid", String(process.pid));
        }
        if (allowCloudReparse) {
          serveArgs.push("--allow-cloud-reparse");
        }
        if (quota !== undefined) {
          serveArgs.push(
            "--quota-available-bytes",
            String(Math.max(0, Math.floor(quota.availableBytes))),
            "--quota-total-bytes",
            String(Math.max(0, Math.floor(quota.totalBytes))),
          );
        }

        let stdoutChunks: Array<Buffer> = [];
        let stderrTail = "";
        let pendingWaiter: {
          readonly resolve: (line: string) => void;
          readonly reject: (err: FsGateError) => void;
        } | null = null;
        let closed = false;

        const failPending = (err: FsGateError) => {
          if (pendingWaiter !== null) {
            const w = pendingWaiter;
            pendingWaiter = null;
            w.reject(err);
          }
        };

        const onStdout = (chunk: Buffer) => {
          if (chunk.length === 0 || closed) return;
          let cursor = 0;
          while (cursor < chunk.length) {
            const nlOffset = chunk.indexOf(0x0a, cursor);
            if (nlOffset === -1) {
              stdoutChunks.push(cursor === 0 ? chunk : chunk.subarray(cursor));
              return;
            }
            const part = chunk.subarray(cursor, nlOffset);
            const lineBuf =
              stdoutChunks.length === 0 ? part : Buffer.concat([...stdoutChunks, part]);
            stdoutChunks = [];
            cursor = nlOffset + 1;
            const lineStr = lineBuf.toString("utf8").replace(/\r$/u, "");
            if (pendingWaiter !== null) {
              const w = pendingWaiter;
              pendingWaiter = null;
              w.resolve(lineStr);
            }
          }
        };

        const handle = yield* processHost
          .spawnContained({
            program: corePath,
            args: serveArgs,
            streamEvents: true,
            onStdout,
            onStderr: (chunk) => {
              if (stderrTail.length < 4096) {
                stderrTail += chunk.toString("utf8");
              }
            },
          })
          .pipe(
            Effect.mapError((err: ProcessHostError) => new FsGateError(err.code, err.message, err)),
          );

        const semaphore = Semaphore.makeUnsafe(1);

        const shutdown = Effect.sync(() => {
          closed = true;
          if (workers.get(workerKey)?.handle === handle) {
            workers.delete(workerKey);
          }
          failPending(new FsGateError("ipc_closed", "zain-core --fs-gate-serve worker closed"));
        }).pipe(
          Effect.andThen(handle.terminate.pipe(Effect.ignore)),
          Effect.andThen(handle.close.pipe(Effect.ignore)),
        );

        const sendLine = (lineJson: string): Effect.Effect<string, FsGateError> =>
          semaphore.withPermits(1)(
            Effect.gen(function* () {
              if (closed) {
                return yield* Effect.fail(
                  new FsGateError("ipc_closed", "zain-core --fs-gate-serve worker already closed"),
                );
              }
              const responsePromise = new Promise<string>((resolve, reject) => {
                pendingWaiter = { resolve, reject };
              });
              const writeExit = yield* Effect.exit(handle.writeStdin(`${lineJson}\n`, false));
              if (writeExit._tag === "Failure") {
                yield* shutdown;
                return yield* Effect.fail(
                  new FsGateError(
                    "ipc_write_failed",
                    `failed writing request to zain-core --fs-gate-serve${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
                  ),
                );
              }
              const maybeLine = yield* Effect.tryPromise({
                try: () => responsePromise,
                catch: (cause) =>
                  cause instanceof FsGateError
                    ? cause
                    : new FsGateError(
                        "ipc_read_failed",
                        `failed reading zain-core --fs-gate-serve response${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
                        cause,
                      ),
              }).pipe(
                Effect.timeoutOption(Duration.millis(15_000)),
                Effect.tapError(() => shutdown),
              );
              if (Option.isNone(maybeLine)) {
                yield* shutdown;
                return yield* Effect.fail(
                  new FsGateError(
                    "timeout",
                    `zain-core --fs-gate-serve timed out${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
                  ),
                );
              }
              return maybeLine.value;
            }),
          );

        return { semaphore, handle, sendLine, shutdown };
      });

      const workerLaunchMutex = Semaphore.makeUnsafe(1);

      const getOrSpawnWorker = (
        corePath: string,
        allowCloudReparse: boolean,
        quota: DiskQuotaOverride | undefined,
      ): Effect.Effect<PersistentFsGateWorker, FsGateError> => {
        const quotaKey =
          quota !== undefined
            ? `${Math.max(0, Math.floor(quota.availableBytes))}:${Math.max(0, Math.floor(quota.totalBytes))}`
            : "none";
        const workerKey = `${corePath}|${allowCloudReparse ? "1" : "0"}|${quotaKey}`;
        const existing = workers.get(workerKey);
        if (existing !== undefined) {
          return Effect.succeed(existing);
        }
        return workerLaunchMutex.withPermits(1)(
          Effect.gen(function* () {
            const doubleChecked = workers.get(workerKey);
            if (doubleChecked !== undefined) {
              return doubleChecked;
            }
            const created = yield* createPersistentWorker(
              workerKey,
              corePath,
              allowCloudReparse,
              quota,
            );
            workers.set(workerKey, created);
            return created;
          }),
        );
      };

      yield* Effect.addFinalizer(() =>
        Effect.forEach(Array.from(workers.values()), (w) => w.shutdown, { discard: true }).pipe(
          Effect.andThen(Effect.sync(() => workers.clear())),
        ),
      );

      const READ_ONLY_FS_GATE_OPS = new Set([
        "stat",
        "stat_metadata",
        "list_directory",
        "read",
        "batch_read",
      ]);

      const invoke = Effect.fn("FsGate.invoke")(function* (
        root: string,
        request: Record<string, unknown>,
        options?: FsGateCallOptions,
      ) {
        if (
          options?.allowCloudReparse !== true &&
          typeof request.op === "string" &&
          READ_ONLY_FS_GATE_OPS.has(request.op)
        ) {
          return yield* processHost
            .fsGateRead(root, request)
            .pipe(
              Effect.mapError(
                (err: ProcessHostError) => new FsGateError(err.code, err.message, err),
              ),
            );
        }

        const runtimeQuota = Option.getOrUndefined(
          yield* Effect.serviceOption(FsGateTestQuotaService),
        );
        const effectiveQuota = options?.quotaOverride ?? runtimeQuota ?? layerQuota;
        const corePath = yield* Effect.try({
          try: () => resolveZainCorePath({ env, platform }),
          catch: (cause) => {
            const code =
              cause instanceof ZainCorePathError ? `core_${cause.reason}` : "core_missing";
            return new FsGateError(
              code,
              cause instanceof Error ? cause.message : String(cause),
              cause,
            );
          },
        });

        const stdinJson = yield* Effect.try({
          try: () => encodeUnknownJson({ ...request, root }),
          catch: (cause) =>
            new FsGateError(
              "malformed_request",
              `failed to encode fs-gate request: ${String(cause)}`,
              cause,
            ),
        });

        const worker = yield* getOrSpawnWorker(
          corePath,
          options?.allowCloudReparse === true,
          effectiveQuota,
        );
        const line = yield* worker.sendLine(stdinJson);

        const parsed = parseJsonSafe(line);
        if (!isRecord(parsed)) {
          yield* worker.shutdown;
          return yield* Effect.fail(
            new FsGateError(
              "malformed_response",
              "zain-core --fs-gate-serve returned malformed JSON",
            ),
          );
        }
        if (parsed.ok !== true) {
          const code = typeof parsed.code === "string" ? parsed.code : "fs_gate_failed";
          const msg =
            typeof parsed.error === "string"
              ? parsed.error
              : "zain-core --fs-gate-serve request failed";
          return yield* Effect.fail(new FsGateError(code, msg));
        }
        return parsed;
      });

      const toBytes = (input: Buffer | string): Buffer =>
        typeof input === "string" ? Buffer.from(input, "utf8") : input;

      return {
        stat: (root, relPath, options) =>
          invoke(root, { op: "stat", path: relPath }, options).pipe(
            Effect.flatMap((resp) =>
              resp.exists === true ? decodeObjectId(resp.object_id) : Effect.succeed(null),
            ),
          ),
        statMetadata: (root, relPath, options) =>
          invoke(root, { op: "stat_metadata", path: relPath }, options).pipe(
            Effect.flatMap((resp) => {
              if (resp.exists !== true) {
                return Effect.succeed(null);
              }
              return decodeObjectId(resp.object_id).pipe(
                Effect.map((objectId) => ({
                  objectId,
                  isDir: resp.is_dir === true,
                  isFile: resp.is_file === true,
                  sizeBytes: typeof resp.size_bytes === "number" ? resp.size_bytes : 0,
                  modifiedEpochMs:
                    typeof resp.modified_epoch_ms === "number" ? resp.modified_epoch_ms : null,
                })),
              );
            }),
          ),
        createDirectory: (root, relPath, options) =>
          invoke(root, { op: "create_directory", path: relPath }, options).pipe(
            Effect.flatMap((resp) => decodeObjectId(resp.object_id)),
          ),
        listDirectory: (root, relPath, options) =>
          invoke(root, { op: "list_directory", path: relPath }, options).pipe(
            Effect.flatMap((resp) => {
              if (!Array.isArray(resp.entries)) {
                return Effect.fail(
                  new FsGateError(
                    "malformed_response",
                    "missing `entries` array in list_directory",
                  ),
                );
              }
              const parsed: Array<FsGateDirEntry> = [];
              for (const raw of resp.entries) {
                if (!isRecord(raw) || typeof raw.name !== "string") {
                  return Effect.fail(
                    new FsGateError("malformed_response", "invalid entry in list_directory output"),
                  );
                }
                parsed.push({
                  name: raw.name,
                  isDir: raw.is_dir === true,
                  isFile: raw.is_file === true,
                  isReparsePoint: raw.is_reparse_point === true,
                  sizeBytes: typeof raw.size_bytes === "number" ? raw.size_bytes : 0,
                });
              }
              return Effect.succeed(parsed);
            }),
          ),
        batchReadBytes: (root, relPaths, options) =>
          invoke(
            root,
            {
              op: "batch_read",
              paths: [...relPaths],
              ...(options?.rejectHardlinks !== undefined
                ? { reject_hardlinks: options.rejectHardlinks }
                : {}),
            },
            options,
          ).pipe(
            Effect.flatMap((resp) =>
              Effect.gen(function* () {
                if (!Array.isArray(resp.results)) {
                  return yield* Effect.fail(
                    new FsGateError("malformed_response", "missing `results` array in batch_read"),
                  );
                }
                const items: Array<FsGateBatchReadItem> = [];
                for (const raw of resp.results) {
                  if (!isRecord(raw) || typeof raw.path !== "string") {
                    return yield* Effect.fail(
                      new FsGateError("malformed_response", "invalid item in batch_read output"),
                    );
                  }
                  if (raw.ok === true) {
                    const objectId = yield* decodeObjectId(raw.object_id);
                    items.push({
                      path: raw.path,
                      ok: true,
                      bytes: Buffer.from(
                        typeof raw.content_base64 === "string" ? raw.content_base64 : "",
                        "base64",
                      ),
                      objectId,
                    });
                  } else {
                    items.push({
                      path: raw.path,
                      ok: false,
                      code: typeof raw.code === "string" ? raw.code : "fs_gate_failed",
                      error:
                        typeof raw.error === "string"
                          ? raw.error
                          : "fs-gate batch read item failed",
                    });
                  }
                }
                return items;
              }),
            ),
          ),
        readBytes: (root, relPath, options) =>
          invoke(
            root,
            {
              op: "read",
              path: relPath,
              ...(options?.rejectHardlinks !== undefined
                ? { reject_hardlinks: options.rejectHardlinks }
                : {}),
            },
            options,
          ).pipe(
            Effect.flatMap((resp) =>
              decodeObjectId(resp.object_id).pipe(
                Effect.map((objectId) => ({
                  bytes: Buffer.from(
                    typeof resp.content_base64 === "string" ? resp.content_base64 : "",
                    "base64",
                  ),
                  objectId,
                })),
              ),
            ),
          ),
        writeAtomic: (root, relPath, bytes, expectedPreimage, options) => {
          const preimageWire = toWirePreimage(expectedPreimage);
          return invoke(
            root,
            {
              op: "write_atomic",
              path: relPath,
              content_base64: toBytes(bytes).toString("base64"),
              ...(preimageWire ? { expected_preimage: preimageWire } : {}),
            },
            options,
          ).pipe(
            Effect.flatMap((resp) => {
              if (!isRecord(resp.receipt)) {
                return Effect.fail(
                  new FsGateError("malformed_response", "missing write_atomic receipt"),
                );
              }
              const rec = resp.receipt;
              return Effect.gen(function* () {
                const preimageObjectId =
                  rec.preimage_object_id === null || rec.preimage_object_id === undefined
                    ? null
                    : yield* decodeObjectId(rec.preimage_object_id);
                const stagedObjectId = yield* decodeObjectId(rec.staged_object_id);
                const postObjectId = yield* decodeObjectId(rec.post_object_id);
                return { preimageObjectId, stagedObjectId, postObjectId };
              });
            }),
          );
        },
        writeInPlaceChecked: (root, relPath, bytes, options) =>
          invoke(
            root,
            {
              op: "write_in_place_checked",
              path: relPath,
              content_base64: toBytes(bytes).toString("base64"),
            },
            options,
          ).pipe(Effect.flatMap((resp) => decodeObjectId(resp.object_id))),
        renameWithinRoot: (root, fromRelPath, toRelPath, replaceExisting = false, options) =>
          invoke(
            root,
            {
              op: "rename",
              from_path: fromRelPath,
              to_path: toRelPath,
              replace_existing: replaceExisting,
            },
            options,
          ).pipe(Effect.flatMap((resp) => decodeObjectId(resp.object_id))),
        deleteFile: (root, relPath, expectedPreimage, options) => {
          const preimageWire = toWirePreimage(expectedPreimage);
          return invoke(
            root,
            {
              op: "delete",
              path: relPath,
              ...(preimageWire ? { expected_preimage: preimageWire } : {}),
            },
            options,
          ).pipe(Effect.asVoid);
        },
        checkDiskReserve: Effect.fn("FsGate.checkDiskReserve")(function* (input) {
          const runtimeQuota = Option.getOrUndefined(
            yield* Effect.serviceOption(FsGateTestQuotaService),
          );
          const effectiveQuota = input.quotaOverride ?? runtimeQuota ?? layerQuota;
          const corePath = yield* Effect.try({
            try: () => resolveZainCorePath({ env, platform }),
            catch: (cause) => {
              const code =
                cause instanceof ZainCorePathError ? `core_${cause.reason}` : "core_missing";
              return new FsGateError(
                code,
                cause instanceof Error ? cause.message : String(cause),
                cause,
              );
            },
          });
          const args = [
            "--fs-gate",
            "check-disk-reserve",
            "--root",
            input.root,
            ...(input.writeBytes !== undefined
              ? ["--write-bytes", String(Math.max(0, Math.floor(input.writeBytes)))]
              : []),
            ...(effectiveQuota !== undefined
              ? [
                  "--quota-available-bytes",
                  String(Math.max(0, Math.floor(effectiveQuota.availableBytes))),
                  "--quota-total-bytes",
                  String(Math.max(0, Math.floor(effectiveQuota.totalBytes))),
                ]
              : []),
          ];
          const runResult = yield* processHost
            .runBuffered({
              program: corePath,
              args,
              timeoutMs: 15_000,
            })
            .pipe(
              Effect.mapError(
                (err: ProcessHostError) => new FsGateError(err.code, err.message, err),
              ),
            );
          if (runResult.exitCode !== 0) {
            const errJson = parseJsonSafe(runResult.stderr.toString("utf8"));
            if (isRecord(errJson)) {
              const code = typeof errJson.code === "string" ? errJson.code : "fs_gate_failed";
              const msg =
                typeof errJson.error === "string"
                  ? errJson.error
                  : `zain-core --fs-gate exited with ${runResult.exitCode}`;
              return yield* Effect.fail(new FsGateError(code, msg));
            }
            return yield* Effect.fail(
              new FsGateError(
                "fs_gate_failed",
                runResult.stderr.toString("utf8").trim() ||
                  `zain-core --fs-gate exited with ${runResult.exitCode}`,
              ),
            );
          }
          const parsed = parseJsonSafe(runResult.stdout.toString("utf8"));
          if (
            !isRecord(parsed) ||
            parsed.ok !== true ||
            typeof parsed.available_bytes !== "number" ||
            typeof parsed.total_bytes !== "number" ||
            typeof parsed.required_reserve_bytes !== "number"
          ) {
            return yield* Effect.fail(
              new FsGateError(
                "malformed_response",
                "zain-core --fs-gate check-disk-reserve returned malformed JSON",
              ),
            );
          }
          return {
            availableBytes: parsed.available_bytes,
            totalBytes: parsed.total_bytes,
            requiredReserveBytes: parsed.required_reserve_bytes,
          };
        }),
      } satisfies FsGateShape;
    }),
  );

  static readonly layerNoop: Layer.Layer<FsGate> = (() => {
    const noopFail = Effect.fail(new FsGateError("noop", "FsGate.layerNoop"));
    const noopCall = () => noopFail;
    return Layer.succeed(FsGate, {
      stat: noopCall,
      statMetadata: noopCall,
      createDirectory: noopCall,
      listDirectory: noopCall,
      batchReadBytes: noopCall,
      readBytes: noopCall,
      writeAtomic: noopCall,
      writeInPlaceChecked: noopCall,
      renameWithinRoot: noopCall,
      deleteFile: noopCall,
      checkDiskReserve: noopCall,
    });
  })();
}
