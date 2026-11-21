import { describe, expect, it } from "vite-plus/test";

import {
  acceptSelectionKey,
  buildRejectCheckpointRequest,
  hunkActionLabels,
  isAccepted,
  resolvePreTurnCheckpointRef,
  resolveRejectCheckpointRef,
  withAccepted,
} from "./checkpointSelectionActions.logic";

describe("Z-31 checkpointSelectionActions.logic", () => {
  it("rewrites post-turn ordinal refs to the pre-turn checkpoint", () => {
    expect(resolvePreTurnCheckpointRef("refs/zain/checkpoints/abc/ordinal/3", 2)).toBe(
      "refs/zain/checkpoints/abc/ordinal/2",
    );
    expect(resolvePreTurnCheckpointRef("refs/zain/checkpoints/abc/ordinal/1", 0)).toBe(
      "refs/zain/checkpoints/abc/ordinal/0",
    );
    expect(resolvePreTurnCheckpointRef("refs/zain/checkpoints/demo", 0)).toBeNull();
    expect(resolvePreTurnCheckpointRef("refs/zain/checkpoints/abc/ordinal/1", -1)).toBeNull();
  });

  it("prefers an explicit previous checkpoint ref when present", () => {
    expect(
      resolveRejectCheckpointRef({
        selectedCheckpointRef: "refs/zain/checkpoints/abc/ordinal/2",
        fromTurnCount: 1,
        previousCheckpointRef: "refs/zain/checkpoints/explicit/ordinal/1",
      }),
    ).toBe("refs/zain/checkpoints/explicit/ordinal/1");
    expect(
      resolveRejectCheckpointRef({
        selectedCheckpointRef: "refs/zain/checkpoints/abc/ordinal/2",
        fromTurnCount: 1,
        previousCheckpointRef: null,
      }),
    ).toBe("refs/zain/checkpoints/abc/ordinal/1");
  });

  it("builds file and hunk reject payloads and refuses path escape", () => {
    expect(
      buildRejectCheckpointRequest({
        cwd: "/repo",
        relativePath: "a.txt",
        checkpointRef: "refs/zain/checkpoints/abc/ordinal/0",
        selection: { kind: "file" },
      }),
    ).toEqual({
      cwd: "/repo",
      relativePath: "a.txt",
      checkpointRef: "refs/zain/checkpoints/abc/ordinal/0",
      selection: { kind: "file" },
    });
    expect(
      buildRejectCheckpointRequest({
        cwd: "/repo",
        relativePath: "a.txt",
        checkpointRef: "refs/zain/checkpoints/abc/ordinal/0",
        selection: { kind: "hunkIndex", hunkIndex: 1 },
      })?.selection,
    ).toEqual({ kind: "hunkIndex", hunkIndex: 1 });
    expect(
      buildRejectCheckpointRequest({
        cwd: "/repo",
        relativePath: "../escape.txt",
        checkpointRef: "refs/zain/checkpoints/abc/ordinal/0",
        selection: { kind: "file" },
      }),
    ).toBeNull();
    expect(
      buildRejectCheckpointRequest({
        cwd: "/repo",
        relativePath: "a.txt",
        checkpointRef: "refs/zain/checkpoints/abc/ordinal/0",
        selection: { kind: "hunkIndex", hunkIndex: -1 },
      }),
    ).toBeNull();
  });

  it("tracks accept-as-leave keys without implying a disk write", () => {
    const empty = new Set<string>();
    const afterHunk = withAccepted(empty, { kind: "hunk", relativePath: "a.txt", hunkIndex: 0 });
    expect(isAccepted(afterHunk, { kind: "hunk", relativePath: "a.txt", hunkIndex: 0 })).toBe(true);
    expect(isAccepted(afterHunk, { kind: "hunk", relativePath: "a.txt", hunkIndex: 1 })).toBe(
      false,
    );
    expect(isAccepted(afterHunk, { kind: "file", relativePath: "a.txt" })).toBe(false);

    const afterFile = withAccepted(afterHunk, { kind: "file", relativePath: "a.txt" });
    expect(isAccepted(afterFile, { kind: "hunk", relativePath: "a.txt", hunkIndex: 1 })).toBe(true);
    expect(acceptSelectionKey({ kind: "file", relativePath: "b.txt" })).toBe("file:b.txt");
  });

  it("labels per-hunk reject actions", () => {
    expect(hunkActionLabels(0)).toEqual([]);
    expect(hunkActionLabels(1)).toEqual([{ hunkIndex: 0, label: "Reject hunk" }]);
    expect(hunkActionLabels(2).map((entry) => entry.label)).toEqual([
      "Reject hunk 1",
      "Reject hunk 2",
    ]);
  });
});
