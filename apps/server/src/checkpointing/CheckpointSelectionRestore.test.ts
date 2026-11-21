// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { structuredPatch } from "diff";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";

import * as CheckpointSelectionRestore from "./CheckpointSelectionRestore.ts";
import { assertChangeConfinedToHunk, buggyRejectHunkWritingOutside } from "./HunkRestore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const layerTest = Layer.mergeAll(
  VcsProcess.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
);

const CHECKPOINT_REF = "refs/zain/checkpoints/z31-fixture/turn/0";

const FILE_A_BEFORE = [
  "alpha-1",
  "alpha-2",
  "alpha-3",
  "alpha-4",
  "alpha-5",
  "alpha-6",
  "alpha-7",
  "alpha-8",
  "alpha-9",
  "alpha-10",
  "alpha-11",
  "alpha-12",
].join("\n");

const FILE_A_AFTER = [
  "alpha-1",
  "CHANGED_A",
  "alpha-3",
  "alpha-4",
  "alpha-5",
  "alpha-6",
  "alpha-7",
  "alpha-8",
  "alpha-9",
  "CHANGED_B",
  "alpha-11",
  "alpha-12",
].join("\n");

const FILE_B_BEFORE = "bravo kept\n";
const FILE_B_AFTER = "bravo rewritten\n";

const FILE_C_BEFORE = "charlie-1\ncharlie-2\n";
const FILE_C_AFTER = "charlie-1\ncharlie-2-edited\n";

function git(
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly allowNonZeroExit?: boolean } = {},
) {
  return Effect.gen(function* () {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    return yield* vcsProcess.run({
      operation: "CheckpointSelectionRestore.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 30_000,
      ...(options.allowNonZeroExit === undefined
        ? {}
        : { allowNonZeroExit: options.allowNonZeroExit }),
    });
  });
}

const readCheckpointBlob = (cwd: string, relativePath: string) =>
  Effect.gen(function* () {
    const shown = yield* git(cwd, ["show", `${CHECKPOINT_REF}:${relativePath}`], {
      allowNonZeroExit: true,
    });
    return shown.exitCode === 0 ? shown.stdout : null;
  });

const seedFixtureRepo = Effect.fn("seedZ31Fixture")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zain-z31-hunk-" });
  yield* git(root, ["init"]);
  yield* git(root, ["config", "user.email", "z31@zain.local"]);
  yield* git(root, ["config", "user.name", "Z31 Fixture"]);

  yield* fileSystem.writeFileString(NodePath.join(root, "a.txt"), FILE_A_BEFORE);
  yield* fileSystem.writeFileString(NodePath.join(root, "b.txt"), FILE_B_BEFORE);
  yield* fileSystem.writeFileString(NodePath.join(root, "c.txt"), FILE_C_BEFORE);
  yield* git(root, ["add", "a.txt", "b.txt", "c.txt"]);
  yield* git(root, ["commit", "-m", "pre-turn"]);
  yield* git(root, ["update-ref", CHECKPOINT_REF, "HEAD"]);

  yield* fileSystem.writeFileString(NodePath.join(root, "a.txt"), FILE_A_AFTER);
  yield* fileSystem.writeFileString(NodePath.join(root, "b.txt"), FILE_B_AFTER);
  yield* fileSystem.writeFileString(NodePath.join(root, "c.txt"), FILE_C_AFTER);

  return root;
});

describe("Z-31 CheckpointSelectionRestore", () => {
  it.effect(
    "fixture turn: reject one hunk, reject one file, accepted stay; path escape refused",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* seedFixtureRepo();

        const hunkReject = yield* CheckpointSelectionRestore.rejectCheckpointSelection({
          cwd: root,
          relativePath: "a.txt",
          checkpointContent: yield* readCheckpointBlob(root, "a.txt"),
          selection: { kind: "hunkIndex", hunkIndex: 0 },
        });
        assert.strictEqual(hunkReject.action, "wrote");

        const aAfterHunk = yield* fileSystem.readFileString(NodePath.join(root, "a.txt"));
        assert.isTrue(aAfterHunk.includes("alpha-2"));
        assert.isFalse(aAfterHunk.includes("CHANGED_A"));
        assert.isTrue(aAfterHunk.includes("CHANGED_B"));

        const fileReject = yield* CheckpointSelectionRestore.rejectCheckpointSelection({
          cwd: root,
          relativePath: "b.txt",
          checkpointContent: yield* readCheckpointBlob(root, "b.txt"),
          selection: { kind: "file" },
        });
        assert.strictEqual(fileReject.action, "wrote");

        assert.strictEqual(
          yield* fileSystem.readFileString(NodePath.join(root, "b.txt")),
          FILE_B_BEFORE,
        );
        assert.strictEqual(
          yield* fileSystem.readFileString(NodePath.join(root, "c.txt")),
          FILE_C_AFTER,
        );
        assert.isTrue(
          (yield* fileSystem.readFileString(NodePath.join(root, "a.txt"))).includes("CHANGED_B"),
        );

        const escape = yield* CheckpointSelectionRestore.rejectCheckpointSelection({
          cwd: root,
          relativePath: "../escape.txt",
          checkpointContent: "nope\n",
          selection: { kind: "file" },
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(escape));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it("negative: confinement guard fails when a restore would write outside the hunk", () => {
    const patch = structuredPatch("a", "a", FILE_A_BEFORE, FILE_A_AFTER, undefined, undefined, {
      context: 1,
    });
    const poisoned = buggyRejectHunkWritingOutside(FILE_A_AFTER, patch.hunks[0]!);
    const guard = assertChangeConfinedToHunk(FILE_A_AFTER, poisoned, patch.hunks[0]!);
    expect(guard.ok).toBe(false);
  });
});
