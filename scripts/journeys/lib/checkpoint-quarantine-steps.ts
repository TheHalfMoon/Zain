// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * GATE-J18 / Z-27: GitVcsDriver checkpoint restore → quarantine → list → restore entry.
 * Mirrors apps/server/src/vcs/GitVcsDriver.test.ts quarantine round-trip.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef } from "@thehalfmoon/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../../apps/server/src/config.ts";
import * as CheckpointQuarantine from "../../../apps/server/src/vcs/CheckpointQuarantine.ts";
import * as GitVcsDriver from "../../../apps/server/src/vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../apps/server/src/vcs/VcsProcess.ts";

export const J18_CHECKPOINT_REF = "refs/zain/checkpoints/j18-quarantine-fixture/ordinal/0";
export const J18_UNTRACKED_RELATIVE = "j18-keep-me.txt";
export const J18_UNTRACKED_CONTENTS = "j18 user work that must survive restore\n";

export type QuarantineAssertResult = {
  readonly ok: true;
  readonly detail: string;
  readonly quarantineDirectory: string;
  readonly relativePath: string;
};

function fail(message: string): never {
  throw new Error(message);
}

function git(cwd: string, args: ReadonlyArray<string>) {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Disposable git repo: empty commit + checkpoint ref (no tracked files required). */
export function seedJ18QuarantineWorkspace(root: string): {
  readonly checkpointRef: string;
  readonly relativePath: string;
} {
  NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  NodeFS.mkdirSync(root, { recursive: true });

  git(root, ["init"]);
  git(root, ["config", "user.email", "j18@zain.local"]);
  git(root, ["config", "user.name", "Zain J18 Fixture"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["commit", "--allow-empty", "-m", "j18 pre-checkpoint"]);
  git(root, ["update-ref", J18_CHECKPOINT_REF, "HEAD"]);

  return { checkpointRef: J18_CHECKPOINT_REF, relativePath: J18_UNTRACKED_RELATIVE };
}

function driverLayer(prefix: string) {
  return Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

/**
 * Create untracked file → GitVcsDriver.restoreCheckpoint (quarantines + cleans) →
 * listCheckpointQuarantines → restoreCheckpointQuarantineEntry → file bytes return.
 */
export async function assertQuarantineRestoreRoundTrip(
  cwd: string,
): Promise<QuarantineAssertResult> {
  const untrackedPath = NodePath.join(cwd, J18_UNTRACKED_RELATIVE);
  NodeFS.writeFileSync(untrackedPath, J18_UNTRACKED_CONTENTS, "utf8");
  if (!NodeFS.existsSync(untrackedPath)) {
    fail(`precondition: expected untracked file at ${untrackedPath}`);
  }

  const program = Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const checkpointRef = CheckpointRef.make(J18_CHECKPOINT_REF);

    const restored = yield* driver.checkpoints.restoreCheckpoint({
      cwd,
      checkpointRef,
      fallbackToHead: false,
    });
    if (!restored) {
      fail("GitVcsDriver.checkpoints.restoreCheckpoint returned false");
    }

    if (NodeFS.existsSync(untrackedPath)) {
      fail("untracked file still in workspace after restore — quarantine/clean did not run");
    }

    const gitCommonDir = NodePath.join(cwd, ".git");
    const listed = yield* CheckpointQuarantine.listCheckpointQuarantines(gitCommonDir);
    if (listed.length < 1) {
      fail("listCheckpointQuarantines returned no stamps after restore");
    }
    const listing = listed.find((entry) =>
      entry.entries.some((e) => e.relativePath === J18_UNTRACKED_RELATIVE),
    );
    if (!listing) {
      fail(
        `quarantine listing missing ${J18_UNTRACKED_RELATIVE}; stamps=${listed
          .map((l) => l.quarantineDirectory)
          .join(", ")}`,
      );
    }

    const quarantinedCopy = NodePath.join(listing.quarantineDirectory, J18_UNTRACKED_RELATIVE);
    if (!NodeFS.existsSync(quarantinedCopy)) {
      fail(`quarantined bytes missing at ${quarantinedCopy}`);
    }
    const quarantinedBody = NodeFS.readFileSync(quarantinedCopy, "utf8");
    if (quarantinedBody !== J18_UNTRACKED_CONTENTS) {
      fail(`quarantined contents mismatch: ${JSON.stringify(quarantinedBody)}`);
    }

    const restoredPath = yield* CheckpointQuarantine.restoreCheckpointQuarantineEntry({
      workspaceCwd: cwd,
      quarantineDirectory: listing.quarantineDirectory,
      relativePath: J18_UNTRACKED_RELATIVE,
      gitCommonDir,
    });

    if (!NodeFS.existsSync(restoredPath)) {
      fail(`restoreCheckpointQuarantineEntry did not write ${restoredPath}`);
    }
    const body = NodeFS.readFileSync(restoredPath, "utf8");
    if (body !== J18_UNTRACKED_CONTENTS) {
      fail(`restored contents mismatch: ${JSON.stringify(body)}`);
    }

    // Path-escape refusal (same negative as unit test) — proves restore guards stay wired.
    const escape = yield* CheckpointQuarantine.restoreCheckpointQuarantineEntry({
      workspaceCwd: cwd,
      quarantineDirectory: NodePath.join(cwd, "not-quarantine"),
      relativePath: J18_UNTRACKED_RELATIVE,
      gitCommonDir,
    }).pipe(Effect.exit);
    if (!Exit.isFailure(escape)) {
      fail("expected path-escape restore outside quarantine root to fail");
    }

    return {
      ok: true as const,
      detail: `quarantine round-trip ok; stamp=${listing.quarantineDirectory}; restored=${restoredPath}`,
      quarantineDirectory: listing.quarantineDirectory,
      relativePath: J18_UNTRACKED_RELATIVE,
    };
  }).pipe(Effect.provide(driverLayer("zain-j18-quarantine-")));

  const exit = await Effect.runPromise(program.pipe(Effect.exit));
  if (Exit.isFailure(exit)) {
    fail(`assertQuarantineRestoreRoundTrip failed: ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
}

/**
 * Quarantine only (leave file out of workspace) so Settings UI can list the stamp.
 * Caller restores via Node or UI afterward.
 */
export async function quarantineUntrackedOnly(cwd: string): Promise<{
  readonly quarantineDirectory: string;
  readonly relativePath: string;
}> {
  const untrackedPath = NodePath.join(cwd, J18_UNTRACKED_RELATIVE);
  NodeFS.writeFileSync(untrackedPath, J18_UNTRACKED_CONTENTS, "utf8");

  const program = Effect.gen(function* () {
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const checkpointRef = CheckpointRef.make(J18_CHECKPOINT_REF);
    const ok = yield* driver.checkpoints.restoreCheckpoint({
      cwd,
      checkpointRef,
      fallbackToHead: false,
    });
    if (!ok) fail("restoreCheckpoint returned false during quarantineUntrackedOnly");
    if (NodeFS.existsSync(untrackedPath)) {
      fail("file still present after quarantineUntrackedOnly");
    }
    const listed = yield* CheckpointQuarantine.listCheckpointQuarantines(
      NodePath.join(cwd, ".git"),
    );
    const listing = listed.find((entry) =>
      entry.entries.some((e) => e.relativePath === J18_UNTRACKED_RELATIVE),
    );
    if (!listing) fail("no quarantine listing after quarantineUntrackedOnly");
    return {
      quarantineDirectory: listing.quarantineDirectory,
      relativePath: J18_UNTRACKED_RELATIVE,
    };
  }).pipe(Effect.provide(driverLayer("zain-j18-quarantine-ui-")));

  const exit = await Effect.runPromise(program.pipe(Effect.exit));
  if (Exit.isFailure(exit)) {
    fail(`quarantineUntrackedOnly failed: ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
}

export async function restoreQuarantineEntryViaNode(input: {
  readonly cwd: string;
  readonly quarantineDirectory: string;
  readonly relativePath: string;
}): Promise<string> {
  const program = CheckpointQuarantine.restoreCheckpointQuarantineEntry({
    workspaceCwd: input.cwd,
    quarantineDirectory: input.quarantineDirectory,
    relativePath: input.relativePath,
    gitCommonDir: NodePath.join(input.cwd, ".git"),
  }).pipe(Effect.provide(NodeServices.layer));

  const exit = await Effect.runPromise(program.pipe(Effect.exit));
  if (Exit.isFailure(exit)) {
    fail(`restoreQuarantineEntryViaNode failed: ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
}
