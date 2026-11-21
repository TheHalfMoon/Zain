import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as CheckpointQuarantine from "./CheckpointQuarantine.ts";

const layerFs = NodeServices.layer;

it.effect("lists quarantine manifests with stamp directories and restores path-escape safely", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zain-quarantine-api-" });
    const gitCommonDir = path.join(root, ".git");
    const stampDir = path.join(gitCommonDir, CheckpointQuarantine.QUARANTINE_DIR_NAME, "stamp-1");
    yield* fileSystem.makeDirectory(stampDir, { recursive: true });
    yield* fileSystem.writeFileString(path.join(stampDir, "notes.txt"), "saved\n");
    const manifest = {
      createdAt: "2026-11-21T00:00:00.000Z",
      workspaceCwd: root,
      checkpointRef: "refs/zain/checkpoints/demo",
      entries: [
        {
          relativePath: "notes.txt",
          quarantinePath: path.join(stampDir, "notes.txt"),
          bytes: 6,
        },
      ],
    };
    yield* fileSystem.writeFileString(
      path.join(stampDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    const listed = yield* CheckpointQuarantine.listCheckpointQuarantines(gitCommonDir);
    assert.equal(listed.length, 1);
    assert.strictEqual(listed[0]?.quarantineDirectory, stampDir);
    assert.strictEqual(listed[0]?.checkpointRef, "refs/zain/checkpoints/demo");

    const restoredPath = yield* CheckpointQuarantine.restoreCheckpointQuarantineEntry({
      workspaceCwd: root,
      quarantineDirectory: stampDir,
      relativePath: "notes.txt",
      gitCommonDir,
    });
    assert.strictEqual(restoredPath, path.resolve(root, "notes.txt"));
    assert.strictEqual(yield* fileSystem.readFileString(restoredPath), "saved\n");

    const outsideQuarantine = yield* CheckpointQuarantine.restoreCheckpointQuarantineEntry({
      workspaceCwd: root,
      quarantineDirectory: path.join(root, "elsewhere"),
      relativePath: "notes.txt",
      gitCommonDir,
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(outsideQuarantine));

    const pathEscape = yield* CheckpointQuarantine.restoreCheckpointQuarantineEntry({
      workspaceCwd: root,
      quarantineDirectory: stampDir,
      relativePath: "../escape.txt",
      gitCommonDir,
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(pathEscape));
  }).pipe(Effect.scoped, Effect.provide(layerFs)),
);
