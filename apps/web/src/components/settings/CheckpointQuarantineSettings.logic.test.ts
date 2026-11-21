import { expect, it } from "vite-plus/test";
import type { CheckpointQuarantineListing } from "@thehalfmoon/contracts";

import {
  parseQuarantineEntryKey,
  quarantineEntryKey,
  quarantineListingSummary,
  totalQuarantineEntryCount,
} from "./CheckpointQuarantineSettings.logic";

const listing = (entries: CheckpointQuarantineListing["entries"]): CheckpointQuarantineListing => ({
  createdAt: "2026-11-21T12:00:00.000Z",
  workspaceCwd: "/repo",
  checkpointRef: "refs/zain/checkpoints/demo",
  quarantineDirectory: "/repo/.git/zain-checkpoint-quarantine/stamp",
  entries,
});

it("round-trips a selected quarantine entry key", () => {
  const key = quarantineEntryKey("/quarantine/stamp", "notes.txt");
  expect(parseQuarantineEntryKey(key)).toEqual({
    quarantineDirectory: "/quarantine/stamp",
    relativePath: "notes.txt",
  });
  expect(parseQuarantineEntryKey("missing-separator")).toBeNull();
  expect(parseQuarantineEntryKey("\0relative")).toBeNull();
  expect(parseQuarantineEntryKey("dir\0")).toBeNull();
});

it("summarizes listings and totals entries across stamps", () => {
  const one = listing([
    {
      relativePath: "a.txt",
      quarantinePath: "/q/a.txt",
      bytes: 12,
    },
  ]);
  const two = listing([
    {
      relativePath: "b.txt",
      quarantinePath: "/q/b.txt",
      bytes: 4,
    },
    {
      relativePath: "c.txt",
      quarantinePath: "/q/c.txt",
      bytes: 8,
    },
  ]);
  expect(quarantineListingSummary(one)).toBe("1 file · 2026-11-21T12:00:00.000Z");
  expect(quarantineListingSummary(two)).toBe("2 files · 2026-11-21T12:00:00.000Z");
  expect(totalQuarantineEntryCount([one, two])).toBe(3);
  expect(totalQuarantineEntryCount([])).toBe(0);
});
