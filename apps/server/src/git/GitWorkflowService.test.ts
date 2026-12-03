import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { CheckpointRef } from "@thehalfmoon/contracts";

import * as ServerConfig from "../config.ts";
import { DiskSpaceProbe } from "../security/DestructiveOperationGuards.ts";
import * as CheckpointQuarantine from "../vcs/CheckpointQuarantine.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const workflowTestLayer = (prefix: string) =>
  GitWorkflowService.layer.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
        detect: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
      }),
    ),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(
      DiskSpaceProbe.layerFixedQuota({
        availableBytes: 50_000_000_000,
        totalBytes: 200_000_000_000,
      }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "zain-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "zain/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(workflowTestLayer("zain-ref-named-"))),
  );

  it.effect("lists and restores checkpoint quarantines for a workspace cwd", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "zain-workflow-quarantine-",
      });
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd, args });
      }
      const checkpointRef = CheckpointRef.make("refs/zain/checkpoints/workflow-quarantine");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "keep-me.txt"), "user work\n");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef,
          fallbackToHead: false,
        }),
      );

      const listed = yield* workflow.listCheckpointQuarantines({ cwd });
      assert.equal(listed.quarantines.length, 1);
      const quarantine = listed.quarantines[0]!;
      assert.ok(quarantine.quarantineDirectory.includes(CheckpointQuarantine.QUARANTINE_DIR_NAME));

      const restored = yield* workflow.restoreCheckpointQuarantineEntry({
        cwd,
        quarantineDirectory: quarantine.quarantineDirectory,
        relativePath: "keep-me.txt",
      });
      assert.strictEqual(yield* fileSystem.readFileString(restored.restoredPath), "user work\n");
    }).pipe(Effect.scoped, Effect.provide(workflowTestLayer("zain-workflow-quarantine-"))),
  );

  it.effect(
    "refuses rejectCheckpointSelection when checkpointRef does not resolve and keeps tracked file intact",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "zain-workflow-reject-ref-",
        });
        const trackedPath = path.join(cwd, "tracked.txt");
        yield* git.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
        yield* fileSystem.writeFileString(trackedPath, "keep me\n");
        for (const args of [
          ["add", "tracked.txt"],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"],
        ]) {
          yield* git.execute({ operation: "test.setupRepo", cwd, args });
        }

        const exit = yield* workflow
          .rejectCheckpointSelection({
            cwd,
            relativePath: "tracked.txt",
            checkpointRef: CheckpointRef.make("refs/zain/does-not-exist"),
            selection: { kind: "file" },
          })
          .pipe(Effect.exit);

        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual(yield* fileSystem.readFileString(trackedPath), "keep me\n");

        const untrackedPath = path.join(cwd, "post-turn-added.txt");
        yield* fileSystem.writeFileString(untrackedPath, "added after checkpoint\n");
        const removed = yield* workflow.rejectCheckpointSelection({
          cwd,
          relativePath: "post-turn-added.txt",
          checkpointRef: CheckpointRef.make("HEAD"),
          selection: { kind: "file" },
        });
        assert.strictEqual(removed.action, "deleted");
        assert.isFalse(yield* fileSystem.exists(untrackedPath));
      }).pipe(Effect.scoped, Effect.provide(workflowTestLayer("zain-workflow-reject-ref-"))),
  );

  it.effect(
    "deletes newly created post-checkpoint files inside a linked git worktree during rejectCheckpointSelection",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const parentDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "zain-workflow-linked-reject-",
        });
        const mainRepo = path.join(parentDir, "main-repo");
        const worktreeDir = path.join(parentDir, "linked-wt");
        yield* fileSystem.makeDirectory(mainRepo, { recursive: true });
        yield* git.execute({ operation: "test.init", cwd: mainRepo, args: ["init", "-b", "main"] });
        yield* fileSystem.writeFileString(path.join(mainRepo, "base.txt"), "base\n");
        for (const args of [
          ["add", "base.txt"],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"],
          ["worktree", "add", "-b", "feat/linked-reject", worktreeDir, "HEAD"],
        ]) {
          yield* git.execute({ operation: "test.setupRepo", cwd: mainRepo, args });
        }
        assert.strictEqual((yield* fileSystem.stat(path.join(worktreeDir, ".git"))).type, "File");

        const addedFile = path.join(worktreeDir, "new-post-turn.txt");
        yield* fileSystem.writeFileString(addedFile, "new file in linked worktree\n");
        const removed = yield* workflow.rejectCheckpointSelection({
          cwd: worktreeDir,
          relativePath: "new-post-turn.txt",
          checkpointRef: CheckpointRef.make("HEAD"),
          selection: { kind: "file" },
        });
        assert.strictEqual(removed.action, "deleted");
        assert.isFalse(yield* fileSystem.exists(addedFile));
        const quarantineRoot = path.join(mainRepo, ".git", "zain-checkpoint-quarantine");
        const quarantineDirs = yield* fileSystem.readDirectory(quarantineRoot);
        assert.strictEqual(quarantineDirs.length, 1);
        assert.strictEqual(
          yield* fileSystem.readFileString(
            path.join(quarantineRoot, quarantineDirs[0]!, "new-post-turn.txt"),
          ),
          "new file in linked worktree\n",
        );
      }).pipe(Effect.scoped, Effect.provide(workflowTestLayer("zain-workflow-linked-reject-"))),
  );
});
