// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { VcsProcessExitError } from "@thehalfmoon/contracts";
import { decodeJsonResult, fromJsonStringPretty } from "@thehalfmoon/shared/schemaJson";
import { splitNullSeparatedGitStdoutPaths } from "./GitVcsDriverCore.ts";

type GitExecuteResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated?: boolean;
};

export const QUARANTINE_DIR_NAME = "zain-checkpoint-quarantine";
export const QUARANTINE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const QUARANTINE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export interface CheckpointQuarantineManifest {
  readonly createdAt: string;
  readonly workspaceCwd: string;
  readonly checkpointRef: string;
  readonly entries: ReadonlyArray<{
    readonly relativePath: string;
    readonly quarantinePath: string;
    readonly bytes: number;
  }>;
}

/** Manifest plus the stamp directory path used for restore RPCs. */
export interface CheckpointQuarantineListing extends CheckpointQuarantineManifest {
  readonly quarantineDirectory: string;
}

export interface QuarantineUntrackedInput<E = VcsProcessExitError> {
  readonly cwd: string;
  readonly gitCommonDir: string;
  readonly checkpointRef: string;
  readonly execute: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly allowNonZeroExit?: boolean;
  }) => Effect.Effect<GitExecuteResult, E>;
}

const CheckpointQuarantineEntrySchema = Schema.Struct({
  relativePath: Schema.String,
  quarantinePath: Schema.String,
  bytes: Schema.Number,
});

const CheckpointQuarantineManifestSchema = Schema.Struct({
  createdAt: Schema.String,
  workspaceCwd: Schema.String,
  checkpointRef: Schema.String,
  entries: Schema.Array(CheckpointQuarantineEntrySchema),
});

const CheckpointQuarantineManifestJson = fromJsonStringPretty(CheckpointQuarantineManifestSchema);
const encodeManifestJson = Schema.encodeEffect(CheckpointQuarantineManifestJson);
const decodeManifestJson = decodeJsonResult(CheckpointQuarantineManifestSchema);

const mapQuarantineFsError = (operation: string, command: string, cwd: string, prefix?: string) =>
  Effect.mapError(
    (cause: { readonly message: string }) =>
      new VcsProcessExitError({
        operation,
        command,
        cwd,
        exitCode: 1,
        detail: prefix ? `${prefix}: ${cause.message}` : cause.message,
      }),
  );

/**
 * Move untracked, non-ignored workspace files into
 * `{git-common-dir}/zain-checkpoint-quarantine/<stamp>/` before `git clean -fd`.
 * `.git` is never cleaned, so quarantined files survive restore.
 */
export const quarantineUntrackedBeforeClean = Effect.fn("vcs.quarantineUntrackedBeforeClean")(
  function* <E = VcsProcessExitError>(input: QuarantineUntrackedInput<E>) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const operation = "GitVcsDriver.checkpoints.quarantineUntracked";

    const listed = yield* input.execute({
      operation,
      cwd: input.cwd,
      args: ["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
      allowNonZeroExit: true,
    });
    if (listed.exitCode !== 0) {
      return null;
    }

    const relativePaths = splitNullSeparatedGitStdoutPaths({
      stdout: listed.stdout ?? "",
      stdoutTruncated: listed.stdoutTruncated ?? false,
    }).filter((relativePath) => relativePath.length > 0 && !relativePath.endsWith("/"));
    if (relativePaths.length === 0) {
      return null;
    }

    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const stamp = `${createdAt.replaceAll(":", "").replaceAll(".", "")}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const quarantineRoot = path.join(input.gitCommonDir, QUARANTINE_DIR_NAME, stamp);
    yield* fileSystem
      .makeDirectory(quarantineRoot, { recursive: true })
      .pipe(
        mapQuarantineFsError(
          operation,
          "quarantine mkdir",
          input.cwd,
          "Could not create checkpoint quarantine",
        ),
      );

    const entries: Array<CheckpointQuarantineManifest["entries"][number]> = [];
    let totalBytes = 0;

    for (const relativePath of relativePaths) {
      const sourcePath = path.resolve(input.cwd, relativePath);
      const destinationPath = path.join(quarantineRoot, relativePath);
      const sourceStat = yield* fileSystem.stat(sourcePath).pipe(Effect.option);
      if (Option.isNone(sourceStat) || sourceStat.value.type === "Directory") {
        continue;
      }
      const bytes = Number(sourceStat.value.size);
      if (totalBytes + bytes > QUARANTINE_MAX_BYTES) {
        break;
      }
      yield* fileSystem
        .makeDirectory(path.dirname(destinationPath), { recursive: true })
        .pipe(
          mapQuarantineFsError(
            operation,
            "quarantine mkdir",
            input.cwd,
            `Could not prepare quarantine path for ${relativePath}`,
          ),
        );
      yield* fileSystem
        .rename(sourcePath, destinationPath)
        .pipe(
          mapQuarantineFsError(
            operation,
            "quarantine rename",
            input.cwd,
            `Could not quarantine ${relativePath}`,
          ),
        );
      entries.push({
        relativePath,
        quarantinePath: destinationPath,
        bytes,
      });
      totalBytes += bytes;
    }

    if (entries.length === 0) {
      yield* fileSystem.remove(quarantineRoot, { recursive: true }).pipe(Effect.ignore);
      return null;
    }

    const manifest: CheckpointQuarantineManifest = {
      createdAt,
      workspaceCwd: input.cwd,
      checkpointRef: input.checkpointRef,
      entries,
    };
    const encodedManifest = yield* encodeManifestJson(manifest).pipe(
      mapQuarantineFsError(
        operation,
        "quarantine manifest",
        input.cwd,
        "Could not encode quarantine manifest",
      ),
    );
    yield* fileSystem
      .writeFileString(path.join(quarantineRoot, "manifest.json"), `${encodedManifest}\n`)
      .pipe(
        mapQuarantineFsError(
          operation,
          "quarantine manifest",
          input.cwd,
          "Could not write quarantine manifest",
        ),
      );

    yield* pruneExpiredQuarantines({
      gitCommonDir: input.gitCommonDir,
      fileSystem,
      path,
    }).pipe(Effect.ignore);

    return manifest;
  },
);

const pruneExpiredQuarantines = Effect.fn("vcs.pruneExpiredQuarantines")(function* (input: {
  readonly gitCommonDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const root = input.path.join(input.gitCommonDir, QUARANTINE_DIR_NAME);
  const exists = yield* input.fileSystem.exists(root);
  if (!exists) return;
  const entries = yield* input.fileSystem.readDirectory(root);
  const cutoff = (yield* Clock.currentTimeMillis) - QUARANTINE_RETENTION_MS;
  for (const name of entries) {
    const candidate = input.path.join(root, name);
    const stat = yield* input.fileSystem.stat(candidate).pipe(Effect.option);
    if (Option.isNone(stat) || stat.value.type !== "Directory") continue;
    const mtime = stat.value.mtime;
    const mtimeMs = mtime instanceof Date ? mtime.getTime() : Number(mtime);
    if (Number.isFinite(mtimeMs) && mtimeMs < cutoff) {
      yield* input.fileSystem.remove(candidate, { recursive: true }).pipe(Effect.ignore);
    }
  }
});

export const listCheckpointQuarantines = Effect.fn("vcs.listCheckpointQuarantines")(function* (
  gitCommonDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const operation = "GitVcsDriver.checkpoints.listQuarantines";
  const root = path.join(gitCommonDir, QUARANTINE_DIR_NAME);
  if (
    !(yield* fileSystem
      .exists(root)
      .pipe(mapQuarantineFsError(operation, "quarantine exists", gitCommonDir)))
  ) {
    return [] as ReadonlyArray<CheckpointQuarantineListing>;
  }
  const stamps = yield* fileSystem
    .readDirectory(root)
    .pipe(mapQuarantineFsError(operation, "quarantine readdir", gitCommonDir));
  const listings: CheckpointQuarantineListing[] = [];
  for (const stamp of stamps) {
    const quarantineDirectory = path.join(root, stamp);
    const manifestPath = path.join(quarantineDirectory, "manifest.json");
    const hasManifest = yield* fileSystem
      .exists(manifestPath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasManifest) continue;
    const raw = yield* fileSystem.readFileString(manifestPath).pipe(Effect.option);
    if (Option.isNone(raw)) continue;
    const decoded = decodeManifestJson(raw.value);
    if (Result.isSuccess(decoded)) {
      listings.push({ ...decoded.success, quarantineDirectory });
    }
  }
  return listings;
});

const isPathInside = (pathApi: Path.Path, root: string, candidate: string): boolean => {
  const relative = pathApi.relative(root, candidate);
  return relative === "" || (!pathApi.isAbsolute(relative) && !relative.startsWith(".."));
};

/** Copy a quarantined relative path back into the workspace (does not delete the quarantine copy). */
export const restoreCheckpointQuarantineEntry = Effect.fn("vcs.restoreCheckpointQuarantineEntry")(
  function* (input: {
    readonly workspaceCwd: string;
    readonly quarantineDirectory: string;
    readonly relativePath: string;
    /** When set, refuse quarantine directories outside this repo's quarantine root. */
    readonly gitCommonDir?: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const operation = "GitVcsDriver.checkpoints.restoreQuarantineEntry";
    const quarantineDirectory = path.resolve(input.quarantineDirectory);
    if (input.gitCommonDir !== undefined) {
      const quarantineRoot = path.join(input.gitCommonDir, QUARANTINE_DIR_NAME);
      if (!isPathInside(path, quarantineRoot, quarantineDirectory)) {
        return yield* new VcsProcessExitError({
          operation,
          command: "quarantine restore",
          cwd: input.workspaceCwd,
          exitCode: 1,
          detail: `Refusing to restore from outside the checkpoint quarantine: ${input.quarantineDirectory}`,
        });
      }
    }
    const source = path.join(quarantineDirectory, input.relativePath);
    const destination = path.resolve(input.workspaceCwd, input.relativePath);
    if (
      !(yield* fileSystem
        .exists(source)
        .pipe(mapQuarantineFsError(operation, "quarantine restore exists", input.workspaceCwd)))
    ) {
      return yield* new VcsProcessExitError({
        operation,
        command: "quarantine restore",
        cwd: input.workspaceCwd,
        exitCode: 1,
        detail: `Quarantined file missing: ${input.relativePath}`,
      });
    }
    // Refuse path escape outside the workspace.
    if (!isPathInside(path, input.workspaceCwd, destination)) {
      return yield* new VcsProcessExitError({
        operation,
        command: "quarantine restore",
        cwd: input.workspaceCwd,
        exitCode: 1,
        detail: `Refusing to restore outside the workspace: ${input.relativePath}`,
      });
    }
    yield* fileSystem
      .makeDirectory(path.dirname(destination), { recursive: true })
      .pipe(mapQuarantineFsError(operation, "quarantine restore mkdir", input.workspaceCwd));
    yield* fileSystem
      .copyFile(source, destination)
      .pipe(mapQuarantineFsError(operation, "quarantine restore copy", input.workspaceCwd));
    return destination;
  },
);
