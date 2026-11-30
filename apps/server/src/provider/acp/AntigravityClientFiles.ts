import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { recordAcpFsWriteThroughCore } from "../../coreBridge/recordAcpFsWriteThroughCore.ts";
import { CoreBridgeError } from "../../coreBridge/CoreBridge.ts";
import { FsGate } from "../../fsGate/FsGate.ts";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly requestPath: string;
  }) {
    const { path } = input;
    const resolved = path.resolve(input.requestPath);
    const outside = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.requestPath}' is outside the session workspace.`,
    );
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* input.fileSystem.realPath(candidate).pipe(Effect.option);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* input.fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => input.fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outside;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    const roots = yield* Effect.forEach(input.allowedRoots, (root) =>
      input.fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root)),
    );
    if (!roots.some((root) => isInsideRoot(path, root, real))) {
      return yield* outside;
    }
    return real;
  },
);

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    const info = yield* input.fileSystem
      .stat(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.resourceNotFound(
            `File '${input.request.path}' not found.`,
          ),
        ),
      );
    if (info.type !== "File" || Number(info.size) > CLIENT_FILE_MAX_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = yield* input.fileSystem
      .readFile(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.request.path}'.`),
        ),
      );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (line === undefined && limit === undefined) {
      return { content: text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join("\n") };
  },
);

export const writeAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.writeTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly request: EffectAcpSchema.WriteTextFileRequest;
  }): Effect.fn.Return<
    EffectAcpSchema.WriteTextFileResponse,
    EffectAcpErrors.AcpError,
    SecureRandom.SecureRandom
  > {
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    const contents = input.request.content;
    if (typeof contents !== "string") {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Write to '${input.request.path}' requires UTF-8 text content.`,
      );
    }
    if (Buffer.byteLength(contents, "utf8") > CLIENT_FILE_MAX_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Write to '${input.request.path}' exceeds ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    }

    const random = yield* SecureRandom.SecureRandom;
    const operationNonce = yield* random.uuidV4();
    const maybeFsGate = yield* Effect.serviceOption(FsGate);
    const fsGateTarget = yield* Effect.gen(function* () {
      if (Option.isNone(maybeFsGate)) {
        return null;
      }
      for (const root of input.allowedRoots) {
        const canonRoot = yield* input.fileSystem
          .realPath(root)
          .pipe(Effect.orElseSucceed(() => root));
        if (isInsideRoot(input.path, canonRoot, filePath)) {
          const relPath = input.path.relative(canonRoot, filePath);
          if (
            relPath !== "" &&
            relPath !== "." &&
            !relPath.startsWith("..") &&
            !input.path.isAbsolute(relPath)
          ) {
            return { fsGate: maybeFsGate.value, root: canonRoot, relPath };
          }
        }
      }
      return null;
    });

    yield* recordAcpFsWriteThroughCore({
      logicalOperationId: `acp-fs-write:${filePath}:${operationNonce}`,
      exactTarget: filePath,
      contents,
      principal: "antigravity-acp",
      performWrite: () =>
        fsGateTarget !== null
          ? fsGateTarget.fsGate.writeAtomic(fsGateTarget.root, fsGateTarget.relPath, contents).pipe(
              Effect.asVoid,
              Effect.mapError((error) =>
                EffectAcpErrors.AcpRequestError.internalError(
                  `Could not write '${input.request.path}' via FsGate: ${error.message}`,
                ),
              ),
            )
          : input.fileSystem
              .writeFileString(filePath, contents)
              .pipe(
                Effect.mapError(() =>
                  EffectAcpErrors.AcpRequestError.internalError(
                    `Could not write '${input.request.path}'.`,
                  ),
                ),
              ),
    }).pipe(
      Effect.mapError((error) =>
        error instanceof CoreBridgeError
          ? EffectAcpErrors.AcpRequestError.internalError(
              `Trusted Core refused ACP write for '${input.request.path}': ${error.message}`,
            )
          : EffectAcpErrors.AcpRequestError.internalError(
              `Could not write '${input.request.path}'.`,
            ),
      ),
    );

    return {};
  },
);
