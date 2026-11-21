// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/** Production CheckpointSelectionRestore path used by DiffPanel Reject (Z-31 / GATE-J06). */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";

import * as CheckpointSelectionRestore from "../../../apps/server/src/checkpointing/CheckpointSelectionRestore.ts";
import { FILE_A_AFTER, FILE_B_BEFORE, FILE_C_AFTER, readCheckpointBlob } from "./z31-fixture.ts";

export type RestoreAssertResult = {
  readonly ok: true;
  readonly detail: string;
};

function fail(message: string): never {
  throw new Error(message);
}

async function rejectSelection(input: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly selection:
    | { readonly kind: "file" }
    | { readonly kind: "hunkIndex"; readonly hunkIndex: number };
}): Promise<CheckpointSelectionRestore.RejectSelectionResult> {
  const checkpointContent = readCheckpointBlob(input.cwd, input.relativePath);
  const exit = await Effect.runPromise(
    CheckpointSelectionRestore.rejectCheckpointSelection({
      cwd: input.cwd,
      relativePath: input.relativePath,
      checkpointContent,
      selection: input.selection,
    }).pipe(Effect.exit, Effect.provide(NodeServices.layer)),
  );
  if (Exit.isFailure(exit)) {
    fail(`rejectCheckpointSelection failed: ${Cause.pretty(exit.cause)}`);
  }
  return exit.value;
}

/** Reject hunk 0 on a.txt — CHANGED_A undone, CHANGED_B remains (Z-31 fixture semantics). */
export async function assertPerHunkReject(cwd: string): Promise<RestoreAssertResult> {
  const before = NodeFS.readFileSync(NodePath.join(cwd, "a.txt"), "utf8");
  if (before !== FILE_A_AFTER) {
    fail(`a.txt precondition mismatch before hunk reject`);
  }
  const result = await rejectSelection({
    cwd,
    relativePath: "a.txt",
    selection: { kind: "hunkIndex", hunkIndex: 0 },
  });
  if (result.action !== "wrote") {
    fail(`expected hunk reject action=wrote, got ${result.action}`);
  }
  const after = NodeFS.readFileSync(NodePath.join(cwd, "a.txt"), "utf8");
  if (!after.includes("alpha-2") || after.includes("CHANGED_A")) {
    fail(`hunk reject did not restore first hunk: ${JSON.stringify(after)}`);
  }
  if (!after.includes("CHANGED_B")) {
    fail(`hunk reject incorrectly restored second hunk: ${JSON.stringify(after)}`);
  }
  return { ok: true, detail: `a.txt hunk0 rejected; action=${result.action}` };
}

/** Reject whole b.txt — restore pre-turn bytes; c.txt must stay accepted (dirty). */
export async function assertPerFileReject(cwd: string): Promise<RestoreAssertResult> {
  const result = await rejectSelection({
    cwd,
    relativePath: "b.txt",
    selection: { kind: "file" },
  });
  if (result.action !== "wrote") {
    fail(`expected file reject action=wrote, got ${result.action}`);
  }
  const b = NodeFS.readFileSync(NodePath.join(cwd, "b.txt"), "utf8");
  if (b !== FILE_B_BEFORE) {
    fail(`b.txt file reject mismatch: ${JSON.stringify(b)}`);
  }
  const c = NodeFS.readFileSync(NodePath.join(cwd, "c.txt"), "utf8");
  if (c !== FILE_C_AFTER) {
    fail(`c.txt should remain accepted/dirty after b.txt reject: ${JSON.stringify(c)}`);
  }
  const a = NodeFS.readFileSync(NodePath.join(cwd, "a.txt"), "utf8");
  if (!a.includes("CHANGED_B")) {
    fail(`a.txt second hunk should still be present after b.txt reject`);
  }
  return { ok: true, detail: `b.txt file rejected; c.txt left dirty; action=${result.action}` };
}
