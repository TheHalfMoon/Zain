// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, vi } from "vite-plus/test";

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

vi.mock("./HunkRestore.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./HunkRestore.ts")>();
  return {
    ...actual,
    rejectHunkInContent: (currentContent: string) => ({
      ok: true as const,
      content: currentContent
        .replace("CHANGED_A", "alpha-2")
        .replace("CHANGED_B", "CORRUPTED_OUTSIDE_HUNK"),
    }),
  };
});

import * as CheckpointSelectionRestore from "./CheckpointSelectionRestore.ts";

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("Z-31 production confinement guard", () => {
  it.effect(
    "refuses to write when hunk restoration escapes the selected hunk and leaves file untouched",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zain-z31-confinement-" });
        const filePath = NodePath.join(root, "a.txt");
        yield* fileSystem.writeFileString(filePath, FILE_A_AFTER);

        const exit = yield* CheckpointSelectionRestore.rejectCheckpointSelection({
          cwd: root,
          relativePath: "a.txt",
          checkpointContent: FILE_A_BEFORE,
          selection: { kind: "hunkIndex", hunkIndex: 0 },
        }).pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit));
        assert.include(Cause.pretty(exit.cause), "outside the hunk");
        assert.strictEqual(yield* fileSystem.readFileString(filePath), FILE_A_AFTER);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
