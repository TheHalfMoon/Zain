// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { decodeJsonResult, fromJsonStringPretty } from "@thehalfmoon/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  canonicalizePathSync,
  isEqualOrNested,
  normalizePathForCompare,
} from "../security/ProviderContainmentFloor.ts";

export const WORKTREE_MANIFEST_FILENAME = "zain-worktrees-manifest.json";

const WORKTREE_MANIFEST_LOCK_FILENAME = "zain-worktrees-manifest.lock";

export class WorktreeManifestError extends Schema.TaggedError<WorktreeManifestError>()(
  "WorktreeManifestError",
  {
    reason: Schema.Literals(["corrupt_manifest", "lock_timeout", "io_error"]),
    manifestPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const manifestSemaphores = new Map<string, Semaphore.Semaphore>();

function getManifestSemaphore(normalizedCommonDir: string): Semaphore.Semaphore {
  let sem = manifestSemaphores.get(normalizedCommonDir);
  if (sem === undefined) {
    sem = Semaphore.makeUnsafe(1);
    manifestSemaphores.set(normalizedCommonDir, sem);
  }
  return sem;
}

export const WorktreeManifestEntrySchema = Schema.Struct({
  worktreePath: Schema.String,
  normalizedPath: Schema.String,
  branch: Schema.String,
  repoCwd: Schema.String,
  createdAt: Schema.String,
  status: Schema.Literals(["active", "removed"]),
  removedAt: Schema.optionalKey(Schema.String),
});

export type WorktreeManifestEntry = typeof WorktreeManifestEntrySchema.Type;

export const WorktreeManifestFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(WorktreeManifestEntrySchema),
});

export type WorktreeManifestFile = typeof WorktreeManifestFileSchema.Type;

const encodeManifestPretty = Schema.encodeEffect(fromJsonStringPretty(WorktreeManifestFileSchema));
const decodeManifest = decodeJsonResult(WorktreeManifestFileSchema);
const LockPayloadSchema = Schema.Struct({ pid: Schema.Number });
const decodeLockPayload = decodeJsonResult(LockPayloadSchema);

/** Normalize and canonicalize a path for worktree manifest comparison across callers. */
export function normalizeWorktreeManifestPath(
  _pathApi: Path.Path,
  targetPath: string,
  platform: NodeJS.Platform,
): string {
  return normalizePathForCompare(canonicalizePathSync(targetPath, platform), platform);
}

const manifestFilePath = (pathApi: Path.Path, gitCommonDir: string): string =>
  pathApi.join(gitCommonDir, WORKTREE_MANIFEST_FILENAME);

function isProcessAliveSync(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

const acquireManifestFileLock = Effect.fn("WorktreeManifest.acquireManifestFileLock")(function* (
  gitCommonDir: string,
) {
  const pathApi = yield* Path.Path;
  const lockPath = pathApi.join(gitCommonDir, WORKTREE_MANIFEST_LOCK_FILENAME);
  yield* Effect.tryPromise({
    try: () => NodeFSP.mkdir(gitCommonDir, { recursive: true }),
    catch: (cause) =>
      new WorktreeManifestError({
        reason: "io_error",
        manifestPath: lockPath,
        detail: `Failed to prepare directory for worktree manifest lock '${lockPath}': ${String(cause)}`,
        cause,
      }),
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const acquired = yield* Effect.tryPromise({
      try: async () => {
        try {
          const handle = await NodeFSP.open(lockPath, "wx");
          try {
            await handle.writeFile(`{"pid":${String(process.pid)}}\n`, "utf8");
          } finally {
            await handle.close();
          }
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            return false;
          }
          throw err;
        }
      },
      catch: (cause) =>
        new WorktreeManifestError({
          reason: "io_error",
          manifestPath: lockPath,
          detail: `Failed to create worktree manifest lock '${lockPath}': ${String(cause)}`,
          cause,
        }),
    });
    if (acquired) {
      return lockPath;
    }
    // Evict stale lock only if holder PID is confirmed dead (`ESRCH`).
    yield* Effect.tryPromise({
      try: async () => {
        const raw = await NodeFSP.readFile(lockPath, "utf8");
        const parsed = decodeLockPayload(raw);
        if (Result.isSuccess(parsed) && !isProcessAliveSync(parsed.success.pid)) {
          await NodeFSP.unlink(lockPath).catch(() => {});
        }
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);
    yield* Effect.sleep("10 millis");
  }
  return yield* new WorktreeManifestError({
    reason: "lock_timeout",
    manifestPath: lockPath,
    detail: `Timed out waiting for cross-process lock '${lockPath}'.`,
  });
});

const withManifestFileLock = <A, E, R>(
  gitCommonDir: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | WorktreeManifestError, R | Path.Path> =>
  Effect.acquireUseRelease(
    acquireManifestFileLock(gitCommonDir),
    () => effect,
    (lockPath) => Effect.tryPromise(() => NodeFSP.unlink(lockPath)).pipe(Effect.ignore),
  );

/** Read `<gitCommonDir>/zain-worktrees-manifest.json`; fails closed on corrupt or unreadable manifests. */
export const readWorktreeManifest = Effect.fn("WorktreeManifest.readWorktreeManifest")(function* (
  gitCommonDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const filePath = manifestFilePath(pathApi, gitCommonDir);
  const raw = yield* fileSystem.readFileString(filePath).pipe(
    Effect.asSome,
    Effect.catch((err) =>
      err.reason._tag === "NotFound"
        ? Effect.succeed(Option.none<string>())
        : Effect.fail(
            new WorktreeManifestError({
              reason: "io_error",
              manifestPath: filePath,
              detail: `Failed to read worktree manifest '${filePath}': ${err.message}`,
              cause: err,
            }),
          ),
    ),
  );
  if (Option.isNone(raw)) {
    return { version: 1 as const, entries: [] as ReadonlyArray<WorktreeManifestEntry> };
  }
  const decoded = decodeManifest(raw.value);
  if (Result.isFailure(decoded)) {
    return yield* new WorktreeManifestError({
      reason: "corrupt_manifest",
      manifestPath: filePath,
      detail: `Refusing corrupt worktree manifest '${filePath}': schema validation failed.`,
      cause: decoded.failure,
    });
  }
  return decoded.success;
});

const writeWorktreeManifestAtomic = Effect.fn("WorktreeManifest.writeWorktreeManifestAtomic")(
  function* (gitCommonDir: string, manifest: WorktreeManifestFile) {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathApi = yield* Path.Path;
    const filePath = manifestFilePath(pathApi, gitCommonDir);
    const parent = pathApi.dirname(filePath);
    yield* fileSystem.makeDirectory(parent, { recursive: true });
    const serialized = yield* encodeManifestPretty(manifest);
    const nonce = (yield* randomUuidV4).slice(0, 8);
    const tmpPath = pathApi.join(parent, `${WORKTREE_MANIFEST_FILENAME}.${nonce}.tmp`);
    yield* fileSystem.writeFileString(tmpPath, `${serialized}\n`);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const renamed = yield* fileSystem.rename(tmpPath, filePath).pipe(Effect.exit);
      if (renamed._tag === "Success") {
        return;
      }
      if (attempt === 4) {
        yield* fileSystem.remove(tmpPath, { force: true }).pipe(Effect.ignore);
        return yield* Effect.failCause(renamed.cause);
      }
      yield* Effect.yieldNow;
    }
  },
);

/** Record a newly created agent/session worktree in the durable manifest (`Z-19` `R5`). */
export const recordCreatedWorktree = Effect.fn("WorktreeManifest.recordCreatedWorktree")(
  function* (input: {
    readonly gitCommonDir: string;
    readonly worktreePath: string;
    readonly branch: string;
    readonly repoCwd: string;
  }) {
    const pathApi = yield* Path.Path;
    const platform = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Platform), () =>
      HostProcess.Platform.defaultValue(),
    );
    const lockKey = normalizeWorktreeManifestPath(pathApi, input.gitCommonDir, platform);
    return yield* getManifestSemaphore(lockKey).withPermits(1)(
      withManifestFileLock(
        input.gitCommonDir,
        Effect.gen(function* () {
          const current = yield* readWorktreeManifest(input.gitCommonDir);
          const normalizedPath = normalizeWorktreeManifestPath(
            pathApi,
            input.worktreePath,
            platform,
          );
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          const filtered = current.entries.filter(
            (entry) =>
              normalizeWorktreeManifestPath(pathApi, entry.worktreePath, platform) !==
              normalizedPath,
          );
          const nextEntry: WorktreeManifestEntry = {
            worktreePath: canonicalizePathSync(input.worktreePath, platform),
            normalizedPath,
            branch: input.branch,
            repoCwd: canonicalizePathSync(input.repoCwd, platform),
            createdAt,
            status: "active",
          };
          const nextManifest: WorktreeManifestFile = {
            version: 1,
            entries: [...filtered, nextEntry],
          };
          yield* writeWorktreeManifestAtomic(input.gitCommonDir, nextManifest);
          return nextEntry;
        }),
      ),
    );
  },
);

/** Mark a worktree removed after `git worktree remove` completes (`Z-19` `R5`). */
export const recordRemovedWorktree = Effect.fn("WorktreeManifest.recordRemovedWorktree")(
  function* (input: { readonly gitCommonDir: string; readonly worktreePath: string }) {
    const pathApi = yield* Path.Path;
    const platform = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Platform), () =>
      HostProcess.Platform.defaultValue(),
    );
    const lockKey = normalizeWorktreeManifestPath(pathApi, input.gitCommonDir, platform);
    return yield* getManifestSemaphore(lockKey).withPermits(1)(
      withManifestFileLock(
        input.gitCommonDir,
        Effect.gen(function* () {
          const current = yield* readWorktreeManifest(input.gitCommonDir);
          if (current.entries.length === 0) {
            return false;
          }
          const normalizedPath = normalizeWorktreeManifestPath(
            pathApi,
            input.worktreePath,
            platform,
          );
          const removedAt = DateTime.formatIso(yield* DateTime.now);
          let updated = false;
          const nextEntries = current.entries.map((entry) => {
            const entryNorm = normalizeWorktreeManifestPath(pathApi, entry.worktreePath, platform);
            if (entryNorm !== normalizedPath && entry.normalizedPath !== normalizedPath) {
              return entry;
            }
            updated = true;
            return {
              ...entry,
              status: "removed" as const,
              removedAt,
            };
          });
          if (!updated) {
            return false;
          }
          yield* writeWorktreeManifestAtomic(input.gitCommonDir, {
            version: 1,
            entries: nextEntries,
          });
          return true;
        }),
      ),
    );
  },
);

/** Check whether `targetPath` is an active managed worktree or encloses one (raw deletion forbidden per `R5`). */
export const isRegisteredActiveWorktreePath = Effect.fn(
  "WorktreeManifest.isRegisteredActiveWorktreePath",
)(function* (input: { readonly gitCommonDir: string; readonly targetPath: string }) {
  const pathApi = yield* Path.Path;
  const platform = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Platform), () =>
    HostProcess.Platform.defaultValue(),
  );
  const current = yield* readWorktreeManifest(input.gitCommonDir);
  const targetVariants = [
    normalizePathForCompare(input.targetPath, platform),
    normalizeWorktreeManifestPath(pathApi, input.targetPath, platform),
  ];
  return current.entries.some((entry) => {
    if (entry.status !== "active") return false;
    const entryNorms = [
      normalizePathForCompare(entry.normalizedPath, platform),
      normalizeWorktreeManifestPath(pathApi, entry.worktreePath, platform),
    ];
    return targetVariants.some((tNorm) =>
      entryNorms.some((eNorm) => tNorm === eNorm || isEqualOrNested(tNorm, eNorm)),
    );
  });
});
