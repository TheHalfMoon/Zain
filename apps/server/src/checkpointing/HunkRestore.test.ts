import { structuredPatch } from "diff";
import { describe, expect, it } from "vite-plus/test";

import {
  assertChangeConfinedToHunk,
  buggyRejectHunkWritingOutside,
  rejectFileContent,
  rejectHunkInContent,
} from "./HunkRestore.ts";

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

const FILE_C_AFTER = "charlie-1\ncharlie-2-edited\n";

describe("Z-31 HunkRestore", () => {
  it("rejects one hunk without touching the other hunk in the same file", () => {
    const patch = structuredPatch("a", "a", FILE_A_BEFORE, FILE_A_AFTER, undefined, undefined, {
      context: 1,
    });
    expect(patch.hunks.length).toBe(2);

    const rejected = rejectHunkInContent(FILE_A_AFTER, patch.hunks[0]!);
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;

    expect(rejected.content).toContain("alpha-2");
    expect(rejected.content).not.toContain("CHANGED_A");
    expect(rejected.content).toContain("CHANGED_B");

    const confined = assertChangeConfinedToHunk(FILE_A_AFTER, rejected.content, patch.hunks[0]!);
    expect(confined.ok).toBe(true);
  });

  it("keeps accepted file changes when another file is wholly rejected", () => {
    const files = {
      "a.txt": FILE_A_AFTER,
      "b.txt": FILE_B_AFTER,
      "c.txt": FILE_C_AFTER,
    };

    const plan = rejectFileContent(FILE_B_BEFORE);
    expect(plan.action).toBe("write");
    if (plan.action !== "write") return;
    files["b.txt"] = plan.content;

    expect(files["a.txt"]).toBe(FILE_A_AFTER);
    expect(files["b.txt"]).toBe(FILE_B_BEFORE);
    expect(files["c.txt"]).toBe(FILE_C_AFTER);
  });

  it("deletes a file that did not exist at the checkpoint", () => {
    expect(rejectFileContent(null)).toEqual({ action: "delete" });
  });

  it("negative: buggy outside-hunk write fails the confinement guard", () => {
    const patch = structuredPatch("a", "a", FILE_A_BEFORE, FILE_A_AFTER, undefined, undefined, {
      context: 1,
    });
    const poisoned = buggyRejectHunkWritingOutside(FILE_A_AFTER, patch.hunks[0]!);
    const guard = assertChangeConfinedToHunk(FILE_A_AFTER, poisoned, patch.hunks[0]!);
    expect(guard.ok).toBe(false);
    if (guard.ok) return;
    expect(guard.reason).toMatch(/outside the hunk/i);
  });
});
