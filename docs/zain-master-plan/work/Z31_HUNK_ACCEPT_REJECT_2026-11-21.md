# Z-31 evidence — 2026-11-21

## Verdict

**Implemented** (backend + DiffPanel UI). Commits: `773e5240` (restore API), `3b76d8c0` (DiffPanel UI). T3/Zain had DiffPanel + PR viewed-state and full checkpoint restore, but **no** per-hunk / per-file accept-reject restore path. Z-31 adds worktree-safe reject from a pre-turn checkpoint, plus DiffPanel Accept/Reject controls.

Accept on disk is a **no-op** (leave current bytes; UI records viewed/leave-bytes state only). Reject restores from the **pre-turn** checkpoint (`fromTurnCount` / `.../ordinal/N-1`).

## API

| Surface   | Detail                                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- |
| RPC       | `vcs.rejectCheckpointSelection`                                                                                                   |
| Payload   | `{ cwd, relativePath, checkpointRef, selection: { kind: "file" } \| { kind: "hunkIndex", hunkIndex } \| { kind: "hunk", hunk } }` |
| Result    | `{ relativePath, absolutePath, action: "wrote" \| "deleted" \| "unchanged" }`                                                     |
| Auth      | `AuthSourceControlWriteScope`                                                                                                     |
| Pure core | `apps/server/src/checkpointing/HunkRestore.ts`                                                                                    |
| Writer    | `apps/server/src/checkpointing/CheckpointSelectionRestore.ts`                                                                     |
| Client    | `packages/client-runtime/src/state/vcs.ts` → `rejectCheckpointSelection`                                                          |
| UI        | `apps/web/src/components/diffs/CheckpointDiffFileActions.tsx` in turn DiffPanel file headers                                      |

Writes only inside the worktree; `..` / absolute relative paths are refused.

## UI entry points

| Control                 | Behavior                                                                |
| ----------------------- | ----------------------------------------------------------------------- |
| File header ✓ (Accept)  | Leave-bytes — marks accepted in-session; **no RPC / no disk write**     |
| File header ✕ (Reject)  | `selection: { kind: "file" }` against pre-turn `checkpointRef` + `cwd`  |
| File header ↩ hunk menu | Per-hunk Reject (`hunkIndex`) and Accept-leave-bytes                    |
| Shown when              | DiffPanel scope is a **turn** checkpoint with a resolvable pre-turn ref |

**Keyboard shortcuts:** DiffPanel has no existing shortcut pattern for file actions; shortcuts were **skipped** (document here). J06 Electron can add them later if product wants.

## Acceptance mapping

| Criterion                                        | Proof                                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Fixture turn touching 3 files                    | `CheckpointSelectionRestore.test.ts` seeds `a.txt` / `b.txt` / `c.txt`                                               |
| Rejecting one hunk restores only that hunk       | Reject hunk 0 on `a.txt` → `CHANGED_A` undone, `CHANGED_B` remains                                                   |
| Rejecting a file restores the whole file         | Reject `b.txt` → checkpoint content                                                                                  |
| Accepted changes stay                            | `c.txt` and remaining `a.txt` hunk untouched                                                                         |
| Negative: restore writing outside the hunk fails | `buggyRejectHunkWritingOutside` + `assertChangeConfinedToHunk` → `ok: false`; production path re-checks before write |
| UI payload / leave-bytes helpers                 | `checkpointSelectionActions.logic.test.ts`                                                                           |
| Client RPC command                               | `packages/client-runtime/src/state/vcs.test.ts` — rejects a checkpoint selection over VCS RPC                        |

## Tests run

```text
# apps/server
vp test run src/checkpointing/HunkRestore.test.ts \
  src/checkpointing/CheckpointSelectionRestore.test.ts
# → 2 files, 6 passed

# packages/contracts
vp test run src/rpc.test.ts -t "Z-31"
# → 1 passed

# packages/client-runtime
vp test run src/state/vcs.test.ts -t "rejects a checkpoint selection"
# → 1 passed | 12 skipped

# apps/web
vp test run src/components/diffs/checkpointSelectionActions.logic.test.ts
# → 1 file, 5 passed
```

## Remaining gaps

- J06 Electron journey is **partial** (`J06_PARTIAL_RESTORE_PASSED` at `D:\zain-build\journey-j06\run1`): launch + multi-file Diff + `CheckpointSelectionRestore` hunk/file byte asserts **PASS**; `CheckpointDiffFileActions` UI click **SKIP** because packaged showcase replay does not seed a turn-scoped checkpoint+disk pair. Full `J06_PASSED` still open.
- No DiffPanel keyboard shortcuts (no prior shortcut pattern in the panel).
- Accept is session-local leave-bytes UI only (not persisted like PR files-viewed).
