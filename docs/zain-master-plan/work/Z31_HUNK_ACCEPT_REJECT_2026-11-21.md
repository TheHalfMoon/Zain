# Z-31 evidence — 2026-11-21

## Verdict

**Implemented** (was missing). T3/Zain had DiffPanel + PR viewed-state and full checkpoint restore, but **no** per-hunk / per-file accept-reject restore path. Z-31 adds worktree-safe reject from a pre-turn checkpoint.

Accept on disk is a no-op (leave current bytes). Reject restores from `checkpointRef`.

## API

| Surface   | Detail                                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| RPC       | `vcs.rejectCheckpointSelection`                                                                                                   |
| Payload   | `{ cwd, relativePath, checkpointRef, selection: { kind: "file" } \| { kind: "hunkIndex", hunkIndex } \| { kind: "hunk", hunk } }` |
| Result    | `{ relativePath, absolutePath, action: "wrote" \| "deleted" \| "unchanged" }`                                                     |
| Auth      | `AuthSourceControlWriteScope`                                                                                                     |
| Pure core | `apps/server/src/checkpointing/HunkRestore.ts`                                                                                    |
| Writer    | `apps/server/src/checkpointing/CheckpointSelectionRestore.ts`                                                                     |

Writes only inside the worktree; `..` / absolute relative paths are refused.

## Acceptance mapping

| Criterion                                        | Proof                                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Fixture turn touching 3 files                    | `CheckpointSelectionRestore.test.ts` seeds `a.txt` / `b.txt` / `c.txt`                                               |
| Rejecting one hunk restores only that hunk       | Reject hunk 0 on `a.txt` → `CHANGED_A` undone, `CHANGED_B` remains                                                   |
| Rejecting a file restores the whole file         | Reject `b.txt` → checkpoint content                                                                                  |
| Accepted changes stay                            | `c.txt` and remaining `a.txt` hunk untouched                                                                         |
| Negative: restore writing outside the hunk fails | `buggyRejectHunkWritingOutside` + `assertChangeConfinedToHunk` → `ok: false`; production path re-checks before write |

## Tests run

```text
# apps/server
vp test run src/checkpointing/HunkRestore.test.ts \
  src/checkpointing/CheckpointSelectionRestore.test.ts
# → 2 files, 6 passed

# packages/contracts
vp test run src/rpc.test.ts -t "Z-31"
# → 1 passed
```

## J06 / UI gaps (remaining)

- Diff panel buttons + keyboard shortcuts for accept/reject are **not** wired yet.
- `scripts/journeys/j06-review-diff.ts` remains a stub that points at this API for Electron E2E.
- Client viewed/accept state UI for agent turn diffs (vs PR viewed-state) is still open.
