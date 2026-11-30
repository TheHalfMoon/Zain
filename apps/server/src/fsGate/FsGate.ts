import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveZainCorePath, ZainCorePathError } from "../coreBridge/resolveZainCorePath.ts";
import { ProcessHost, type ProcessHostError } from "../process/ProcessHost.ts";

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

export interface FsGateShape {
  readonly stat: (root: string, relPath: string) => Effect.Effect<FileObjectId | null, FsGateError>;
  readonly readBytes: (
    root: string,
    relPath: string,
    options?: { readonly rejectHardlinks?: boolean },
  ) => Effect.Effect<{ readonly bytes: Buffer; readonly objectId: FileObjectId }, FsGateError>;
  readonly writeAtomic: (
    root: string,
    relPath: string,
    bytes: Buffer | string,
    expectedPreimage?: FileObjectId | null,
  ) => Effect.Effect<FsGateWriteReceipt, FsGateError>;
  readonly writeInPlaceChecked: (
    root: string,
    relPath: string,
    bytes: Buffer | string,
  ) => Effect.Effect<FileObjectId, FsGateError>;
  readonly renameWithinRoot: (
    root: string,
    fromRelPath: string,
    toRelPath: string,
    replaceExisting?: boolean,
  ) => Effect.Effect<FileObjectId, FsGateError>;
  readonly deleteFile: (
    root: string,
    relPath: string,
    expectedPreimage?: FileObjectId | null,
  ) => Effect.Effect<void, FsGateError>;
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

      const invoke = Effect.fn("FsGate.invoke")(function* (
        root: string,
        request: Record<string, unknown>,
      ) {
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
          try: () => encodeUnknownJson(request),
          catch: (cause) =>
            new FsGateError(
              "malformed_request",
              `failed to encode fs-gate request: ${String(cause)}`,
              cause,
            ),
        });

        const runResult = yield* processHost
          .runBuffered({
            program: corePath,
            args: ["--fs-gate", root],
            stdin: stdinJson,
            timeoutMs: 15_000,
          })
          .pipe(
            Effect.mapError((err: ProcessHostError) => new FsGateError(err.code, err.message, err)),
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
        if (!isRecord(parsed) || parsed.ok !== true) {
          return yield* Effect.fail(
            new FsGateError("malformed_response", "zain-core --fs-gate returned malformed JSON"),
          );
        }
        return parsed;
      });

      const toBytes = (input: Buffer | string): Buffer =>
        typeof input === "string" ? Buffer.from(input, "utf8") : input;

      return {
        stat: (root, relPath) =>
          invoke(root, { op: "stat", path: relPath }).pipe(
            Effect.flatMap((resp) =>
              resp.exists === true ? decodeObjectId(resp.object_id) : Effect.succeed(null),
            ),
          ),
        readBytes: (root, relPath, options) =>
          invoke(root, {
            op: "read",
            path: relPath,
            ...(options?.rejectHardlinks !== undefined
              ? { reject_hardlinks: options.rejectHardlinks }
              : {}),
          }).pipe(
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
        writeAtomic: (root, relPath, bytes, expectedPreimage) => {
          const preimageWire = toWirePreimage(expectedPreimage);
          return invoke(root, {
            op: "write_atomic",
            path: relPath,
            content_base64: toBytes(bytes).toString("base64"),
            ...(preimageWire ? { expected_preimage: preimageWire } : {}),
          }).pipe(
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
        writeInPlaceChecked: (root, relPath, bytes) =>
          invoke(root, {
            op: "write_in_place_checked",
            path: relPath,
            content_base64: toBytes(bytes).toString("base64"),
          }).pipe(Effect.flatMap((resp) => decodeObjectId(resp.object_id))),
        renameWithinRoot: (root, fromRelPath, toRelPath, replaceExisting = false) =>
          invoke(root, {
            op: "rename",
            from_path: fromRelPath,
            to_path: toRelPath,
            replace_existing: replaceExisting,
          }).pipe(Effect.flatMap((resp) => decodeObjectId(resp.object_id))),
        deleteFile: (root, relPath, expectedPreimage) => {
          const preimageWire = toWirePreimage(expectedPreimage);
          return invoke(root, {
            op: "delete",
            path: relPath,
            ...(preimageWire ? { expected_preimage: preimageWire } : {}),
          }).pipe(Effect.asVoid);
        },
      } satisfies FsGateShape;
    }),
  );

  static readonly layerNoop: Layer.Layer<FsGate> = (() => {
    const noopFail = Effect.fail(new FsGateError("noop", "FsGate.layerNoop"));
    const noopCall = () => noopFail;
    return Layer.succeed(FsGate, {
      stat: noopCall,
      readBytes: noopCall,
      writeAtomic: noopCall,
      writeInPlaceChecked: noopCall,
      renameWithinRoot: noopCall,
      deleteFile: noopCall,
    });
  })();
}
