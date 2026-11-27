# IRP-1 Engineering Review — Cluster C (`Z-30, Z-31`)

```text
DATE     = 2026-11-27
CLUSTER  = C (Z-30, Z-31)
BRANCH   = build/first-working
HEAD     = d90fcd6c
```

Panel: `deterministic-rules=ocr-v1.14.4(delegate rule), tsc --noEmit -p apps/server (3 errors on Z-31 GitWorkflowService.ts:479), tsc --noEmit -p apps/web (0 errors); correctness=research(9de3fafd-017d-42c1-9235-6ab8450463ff); parsimony=research(9de3fafd-017d-42c1-9235-6ab8450463ff); product=research(9de3fafd-017d-42c1-9235-6ab8450463ff); security=research(9de3fafd-017d-42c1-9235-6ab8450463ff)`

Data-path disclosure: OCR CLI = local deterministic file selection/rules; review inference = host-agent subagent model (remote provider), applied to public-repository content only; no secrets in diff (scan run).

---

## 1. Per-Task Verdict Summary

| Task   | Initial Status    | Verdict | Findings & Disposition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Final Status      |
| ------ | ----------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `Z-30` | `DONE_UNREVIEWED` | `FAIL`  | `2` must-fixes: (1) missing replay fixture SHA-256 hashes (`evidence_required`; zero fixture hashes in `docs/`); (2) `Z30_JOURNEY_HARNESS_2026-11-21.md:190` rebuild reconfirmation claim contradicted by artifact timestamps (`journey-j01/consec1..3` ran `09:26–09:27Z` with `providerMode: "none"`, `provider: "SKIP"`, `install: "SKIP"`) and `J01` lacks `3` consecutive `--replay` runs (`L182` also mislabels installed `Zain.exe` hash `81D6C56A...` as NSIS `609C7683...`, and `DDA5CF71...` / `31DE1055...` has `0` `Z-30` runs). Disclosed residuals (`Z-09` isolated account, manual SmartScreen) and Electron fuses (`RunAsNode=1`, `NodeCliInspect=1`) verified. Kept `DONE_UNREVIEWED` for next phase.                                                                                                                                         | `DONE_UNREVIEWED` |
| `Z-31` | `DONE_UNREVIEWED` | `FAIL`  | `3` must-fixes (code & safety defects): (1) `apps/server/src/git/GitWorkflowService.ts:479-496` fails `tsc --noEmit -p apps/server` (`TS2719`, `TS377003` missing `PlatformError` map on `fileSystem.exists`, `TS377004` missing `FileSystem \| Path` provision); (2) `allowNonZeroExit: true` maps any missing/invalid `checkpointRef` in `git show` to `null` -> `{ action: "delete" }`, silently deleting worktree files on `selection.kind === "file"`; (3) negative outside-hunk tests (`HunkRestore.test.ts:86-95`, `CheckpointSelectionRestore.test.ts:162-169`) only call standalone `buggyRejectHunkWritingOutside` -> `assertChangeConfinedToHunk`, leaving production confinement guards untested against removal. `CheckpointDiffFileActions.tsx` exists; keyboard shortcuts treated as disclosed residual. Kept `DONE_UNREVIEWED` for next phase. | `DONE_UNREVIEWED` |

---

## 2. Detailed Findings Kept Open (For Next Phase)

- **`Z-30` (`[MUST-FIX]` & notable `[SHOULD-FIX]`):**
  1. Record SHA-256 digests of all 6 replay NDJSON fixtures in `work/Z30_JOURNEY_HARNESS_2026-11-21.md`.
  2. Run and record `3` consecutive `j01-install-launch.ts --replay` runs on a single current installed build, correct `Z30` L182/L190 hash & rebuild-run claims (`D:\zain-build\smoke-install\Zain.exe` vs NSIS hash), and clean up OCR/`[SHOULD-FIX]` findings (`network-capture.ts:72-78` unused `redactHeaders`, `nsis-install.ts:11-12` stale `DEFAULT_INSTALLER_SHA256`, `dev-replay-agent.ts:211,322`, swallowed errors, non-conflicting Electron fuses).
- **`Z-31` (`[MUST-FIX]` & notable `[SHOULD-FIX]`):**
  1. Fix `GitWorkflowService.ts:479-496` TypeScript/Effect errors (`TS2719`, `TS377003`, `TS377004`) so `Z-31` contributes `0` errors to the `tsc` baseline.
  2. Validate `input.checkpointRef` existence (`rev-parse --verify` / `cat-file -e ${ref}^{tree}`) before treating a `git show` miss as file-absent-at-checkpoint so missing/GC'd/invalid refs fail safely instead of deleting worktree files.
  3. Add negative/mutation proof exercising the production `CheckpointSelectionRestore.rejectCheckpointSelection` / `rejectHunkInContent` path, and address `[SHOULD-FIX]` items (`CheckpointSelectionRestore.ts:154-162` whitespace-ignore hunk-index alignment with `CheckpointDiffQuery.ts:92`, `HunkRestore.ts:60,82,174-184`, `DiffPanel.tsx` nested ternaries/`!= null`, full unfiltered `vcs.test.ts` + UI `Accept` button click coverage in `j06-review-diff.ts`).
