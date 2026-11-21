// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Z-31 multi-file checkpoint fixture for GATE-J06 restore + Diff panel probing. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const Z31_CHECKPOINT_REF = "refs/zain/checkpoints/z31-j06-fixture/ordinal/0";

export const FILE_A_BEFORE = [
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

export const FILE_A_AFTER = [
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

export const FILE_B_BEFORE = "bravo kept\n";
export const FILE_B_AFTER = "bravo rewritten\n";
export const FILE_C_BEFORE = "charlie-1\ncharlie-2\n";
export const FILE_C_AFTER = "charlie-1\ncharlie-2-edited\n";

export const Z31_RELATIVE_PATHS = ["a.txt", "b.txt", "c.txt"] as const;

function git(cwd: string, args: ReadonlyArray<string>) {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Write Z-31 BEFORE bytes into an existing directory (no wipe / no git init). */
export function seedZ31CleanFilesInto(root: string): {
  readonly relativePaths: ReadonlyArray<string>;
} {
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "a.txt"), FILE_A_BEFORE, "utf8");
  NodeFS.writeFileSync(NodePath.join(root, "b.txt"), FILE_B_BEFORE, "utf8");
  NodeFS.writeFileSync(NodePath.join(root, "c.txt"), FILE_C_BEFORE, "utf8");
  return { relativePaths: [...Z31_RELATIVE_PATHS] };
}

/** Create a disposable git repo with committed BEFORE bytes only (for agent-turn write seed). */
export function seedZ31CleanWorkspace(root: string): {
  readonly relativePaths: ReadonlyArray<string>;
} {
  NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  NodeFS.mkdirSync(root, { recursive: true });

  git(root, ["init"]);
  git(root, ["config", "user.email", "j06@zain.local"]);
  git(root, ["config", "user.name", "Zain J06 Fixture"]);
  // Avoid surprise CRLF rewriting on Windows that breaks hunk restore asserts.
  git(root, ["config", "core.autocrlf", "false"]);

  seedZ31CleanFilesInto(root);
  git(root, ["add", "a.txt", "b.txt", "c.txt"]);
  git(root, ["commit", "-m", "j06 pre-turn clean"]);

  return { relativePaths: [...Z31_RELATIVE_PATHS] };
}

/** Create a disposable git repo with pre-turn checkpoint + dirty multi-file worktree. */
export function seedZ31FixtureWorkspace(root: string): {
  readonly checkpointRef: string;
  readonly relativePaths: ReadonlyArray<string>;
} {
  seedZ31CleanWorkspace(root);
  git(root, ["update-ref", Z31_CHECKPOINT_REF, "HEAD"]);

  NodeFS.writeFileSync(NodePath.join(root, "a.txt"), FILE_A_AFTER, "utf8");
  NodeFS.writeFileSync(NodePath.join(root, "b.txt"), FILE_B_AFTER, "utf8");
  NodeFS.writeFileSync(NodePath.join(root, "c.txt"), FILE_C_AFTER, "utf8");

  return { checkpointRef: Z31_CHECKPOINT_REF, relativePaths: [...Z31_RELATIVE_PATHS] };
}

export function readCheckpointBlob(cwd: string, relativePath: string): string | null {
  try {
    return NodeChildProcess.execFileSync("git", ["show", `${Z31_CHECKPOINT_REF}:${relativePath}`], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}
