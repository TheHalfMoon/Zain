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

- J06 Electron journey is **full** with `--replay` (`J06_PASSED` at `D:\zain-build\journey-j06\replay1`): Multi-file writes scenario seeds disk edits + turn checkpoint; Diff Latest turn exposes `CheckpointDiffFileActions`; UI Reject file (`b.txt`) + hunk (`a.txt`) **PASS**. Node-only path without `--replay` remains `J06_PARTIAL_RESTORE_PASSED`.
- No DiffPanel keyboard shortcuts (no prior shortcut pattern in the panel).
- Accept is session-local leave-bytes UI only (not persisted like PR files-viewed).

## 2026-11-27 F1 fix (`Z-31` IRP-1 `[MUST-FIX]` resolutions)

1. **`GitWorkflowService.ts` (`rejectCheckpointSelection`) Effect types & `tsc` ratchet (`TS2719` / `TS377003` / `TS377004`):**
   - `CheckpointSelectionRestore.ts` (`statFileExists`, `readCurrentText`, `writeText`, `deleteFile`) now maps both `fileSystem.exists(...)` `PlatformError` paths (`command: "stat worktree file"`) via shared `mapVcsFileError` into `VcsProcessExitError`.
   - `GitWorkflowService.ts` provides `FileSystem.FileSystem` and `Path.Path` cleanly (`Effect.provideService`) so the return type satisfies `GitWorkflowServiceShape["rejectCheckpointSelection"]` (`R = never`).
2. **Invalid / missing `checkpointRef` silent deletion hazard:**
   - `GitWorkflowService.rejectCheckpointSelection` now verifies `git rev-parse --verify --quiet "${input.checkpointRef}^{commit}"` first (`allowNonZeroExit: true`, failing closed with `GitCommandError` if unresolved — no file is written or deleted), then checks `git cat-file -e "${ref}:${relativePath}"` (only mapping an absent tree entry on a verified commit to `checkpointContent = null`), and fails closed on `git show` errors.
   - Verified in `apps/server/src/git/GitWorkflowService.test.ts` (`refs/zain/does-not-exist` fails and leaves `tracked.txt` untouched; post-turn `post-turn-added.txt` against `HEAD` deletes as expected).
3. **Production confinement guard mutation-control proof:**
   - Added `apps/server/src/checkpointing/CheckpointSelectionRestore.confinement.test.ts` mocking `./HunkRestore.ts` (`rejectHunkInContent`) to corrupt a line outside hunk `0`: passes (`1/1`) with guard enabled (`a.txt` remains byte-identical `FILE_A_AFTER`); failed (`1/1` `Exit.isFailure` assertion failure at `L77`) when `assertChangeConfinedToHunk` (`CheckpointSelectionRestore.ts:205-206`) was temporarily commented out, then restored and re-verified green.
   - `Z-31` verified `J06_PASSED` on rebuilt NSIS `Zain-0.1.6-x64.exe` (SHA-256 `28E3EAD79D61BB750A0FBD7D1854052E58898379F855D3109CFCF8D11FB7CFE2`, recorded in `work/REVIEW_F02_F11_AGENTS_2026-11-30.md`); stays `DONE_UNREVIEWED` solely for deferred DiffPanel keyboard shortcuts.
