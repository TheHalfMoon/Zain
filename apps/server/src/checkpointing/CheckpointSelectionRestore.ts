/**
 * Z-31: restore a rejected hunk or file from pre-turn checkpoint bytes into the worktree.
 * Writes only under `cwd`; path escape is refused. Caller supplies checkpoint blob contents
 * (via `git show`) so this module stays FileSystem/Path-only like quarantine restore.
 */
import { structuredPatch } from "diff";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { VcsProcessExitError } from "@thehalfmoon/contracts";

import {
  assertChangeConfinedToHunk,
  rejectFileContent,
  rejectHunkInContent,
  type DiffHunk,
} from "./HunkRestore.ts";
import { quarantineAndDeletePath } from "../security/DestructiveOperationGuards.ts";

const OPERATION = "CheckpointSelectionRestore";

export type RejectSelectionInput = {
  readonly cwd: string;
  readonly relativePath: string;
  readonly gitCommonDir?: string | undefined;
  /** File bytes at the pre-turn checkpoint, or `null` if the path did not exist then. */
  readonly checkpointContent: string | null;
  readonly selection:
    | { readonly kind: "file" }
    | { readonly kind: "hunkIndex"; readonly hunkIndex: number }
    | { readonly kind: "hunk"; readonly hunk: DiffHunk };
};

export type RejectSelectionResult = {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly action: "wrote" | "deleted" | "unchanged";
};

const isPathInside = (pathApi: Path.Path, root: string, candidate: string): boolean => {
  const relative = pathApi.relative(root, candidate);
  return relative === "" || (!pathApi.isAbsolute(relative) && !relative.startsWith(".."));
};

const fail = (cwd: string, detail: string) =>
  new VcsProcessExitError({
    operation: OPERATION,
    command: "checkpoint selection restore",
    cwd,
    exitCode: 1,
    detail,
  });

const mapVcsFileError = (cwd: string, command: string) =>
  Effect.mapError(
    (cause: { readonly message: string }) =>
      new VcsProcessExitError({
        operation: OPERATION,
        command,
        cwd,
        exitCode: 1,
        detail: cause.message,
      }),
  );

const statFileExists = Effect.fn("CheckpointSelectionRestore.statFileExists")(function* (
  cwd: string,
  absolutePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.exists(absolutePath).pipe(mapVcsFileError(cwd, "stat worktree file"));
});

const resolveWorktreePath = Effect.fn("CheckpointSelectionRestore.resolveWorktreePath")(function* (
  cwd: string,
  relativePath: string,
) {
  const path = yield* Path.Path;
  if (relativePath.length === 0 || relativePath.includes("\0")) {
    return yield* fail(cwd, "Relative path is empty or invalid.");
  }
  if (path.isAbsolute(relativePath) || relativePath.split(/[/\\]/).includes("..")) {
    return yield* fail(cwd, `Refusing to restore outside the worktree: ${relativePath}`);
  }
  const absolutePath = path.resolve(cwd, relativePath);
  if (!isPathInside(path, cwd, absolutePath)) {
    return yield* fail(cwd, `Refusing to restore outside the worktree: ${relativePath}`);
  }
  return absolutePath;
});

const readCurrentText = Effect.fn("CheckpointSelectionRestore.readCurrentText")(function* (
  cwd: string,
  absolutePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (!(yield* statFileExists(cwd, absolutePath))) return null;
  return yield* fileSystem
    .readFileString(absolutePath)
    .pipe(mapVcsFileError(cwd, "read worktree file"));
});

const writeText = Effect.fn("CheckpointSelectionRestore.writeText")(function* (
  cwd: string,
  absolutePath: string,
  content: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(mapVcsFileError(cwd, "mkdir for restore"));
  yield* fileSystem
    .writeFileString(absolutePath, content)
    .pipe(mapVcsFileError(cwd, "write restored file"));
});

const deleteFile = Effect.fn("CheckpointSelectionRestore.deleteFile")(function* (
  cwd: string,
  absolutePath: string,
  gitCommonDir?: string | undefined,
) {
  if (!(yield* statFileExists(cwd, absolutePath))) return;
  yield* quarantineAndDeletePath({
    targetPath: absolutePath,
    activeWorkspaceRoot: cwd,
    ...(gitCommonDir !== undefined ? { gitCommonDir } : {}),
  }).pipe(mapVcsFileError(cwd, "delete restored file"));
});

type HunkLookupResult =
  | { readonly ok: true; readonly hunk: DiffHunk }
  | { readonly ok: false; readonly reason: string };

const resolveHunk = (
  checkpointContent: string,
  currentContent: string,
  selection: Exclude<RejectSelectionInput["selection"], { kind: "file" }>,
): HunkLookupResult => {
  if (selection.kind === "hunk") return { ok: true, hunk: selection.hunk };
  const hunkIndex = selection.hunkIndex;
  const patch = structuredPatch(
    "file",
    "file",
    checkpointContent,
    currentContent,
    undefined,
    undefined,
    { context: 3 },
  );
  const hunk = patch.hunks[hunkIndex];
  if (hunk === undefined) {
    return {
      ok: false,
      reason: `Hunk index ${hunkIndex} is out of range (0..${Math.max(0, patch.hunks.length - 1)}).`,
    };
  }
  return {
    ok: true,
    hunk: {
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      lines: hunk.lines,
    },
  };
};

/** Reject one file or one hunk using caller-supplied checkpoint bytes. */
export const rejectCheckpointSelection = Effect.fn("CheckpointSelectionRestore.reject")(function* (
  input: RejectSelectionInput,
) {
  const absolutePath = yield* resolveWorktreePath(input.cwd, input.relativePath);
  const currentContent = yield* readCurrentText(input.cwd, absolutePath);

  if (input.selection.kind === "file") {
    const plan = rejectFileContent(input.checkpointContent);
    if (plan.action === "delete") {
      yield* deleteFile(input.cwd, absolutePath, input.gitCommonDir);
      return {
        relativePath: input.relativePath,
        absolutePath,
        action: "deleted",
      } satisfies RejectSelectionResult;
    }
    if (currentContent === plan.content) {
      return {
        relativePath: input.relativePath,
        absolutePath,
        action: "unchanged",
      } satisfies RejectSelectionResult;
    }
    yield* writeText(input.cwd, absolutePath, plan.content);
    return {
      relativePath: input.relativePath,
      absolutePath,
      action: "wrote",
    } satisfies RejectSelectionResult;
  }

  const before = input.checkpointContent ?? "";
  const after = currentContent ?? "";
  const hunkOrErr = resolveHunk(before, after, input.selection);
  if (!hunkOrErr.ok) return yield* fail(input.cwd, hunkOrErr.reason);
  const hunk = hunkOrErr.hunk;
  const restored = rejectHunkInContent(after, hunk);
  if (!restored.ok) return yield* fail(input.cwd, restored.reason);

  const confined = assertChangeConfinedToHunk(after, restored.content, hunk);
  if (!confined.ok) return yield* fail(input.cwd, confined.reason);

  if (restored.content.length === 0 && input.checkpointContent === null) {
    yield* deleteFile(input.cwd, absolutePath, input.gitCommonDir);
    return {
      relativePath: input.relativePath,
      absolutePath,
      action: "deleted",
    } satisfies RejectSelectionResult;
  }

  if (currentContent === restored.content) {
    return {
      relativePath: input.relativePath,
      absolutePath,
      action: "unchanged",
    } satisfies RejectSelectionResult;
  }

  yield* writeText(input.cwd, absolutePath, restored.content);
  return {
    relativePath: input.relativePath,
    absolutePath,
    action: "wrote",
  } satisfies RejectSelectionResult;
});
