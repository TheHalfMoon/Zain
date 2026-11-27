# IRP-1 Engineering Review — Cluster B (`Z-14, Z-18, Z-24, Z-25`)

```text
DATE     = 2026-11-27
CLUSTER  = B (Z-14, Z-18, Z-24, Z-25)
BRANCH   = build/first-working
HEAD     = d90fcd6c
```

Panel: `deterministic-rules=zmp.py check (errors=0), plan_graph.py --check (errors=0); correctness=research(7631efff-6ce3-4f6a-b3a1-74ab10946eb0); parsimony=research(7631efff-6ce3-4f6a-b3a1-74ab10946eb0); product=research(7631efff-6ce3-4f6a-b3a1-74ab10946eb0); security=research(7631efff-6ce3-4f6a-b3a1-74ab10946eb0)`

Data-path disclosure: OCR CLI = local deterministic file selection/rules; review inference = host-agent subagent model (remote provider), applied to public-repository content only; no secrets in diff (scan run).

---

## 1. Per-Task Verdict Summary

| Task   | Initial Status    | Verdict                      | Findings & Disposition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Final Status      |
| ------ | ----------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `Z-14` | `DONE_UNREVIEWED` | `FAIL`                       | `2` must-fixes: (1) binary SHA-256 mismatch across reported runs (`T08-28-21-750Z` ran on `8EABE349...` whereas `T13-29-56`, `T15-12-36`, and `T15-24-55` ran on `D2D66AAD...`, undisclosed in `Z14_PERF_BASELINE_2026-11-21.md:12` & `09-PERFORMANCE-PLAN.md:39`); (2) `scripts/perf/z14-perf-baseline.ts:508-527` awaits `refreshDiffPanel(page)` (including `500 ms` sleep at `L512`) before starting `t0`, systematically under-measuring `diff_render_ms`. Disclosed gaps (`T3` blocked, `10k` scaled, `60 s` idle, no file-cache flush) are non-blocking residuals. Kept `DONE_UNREVIEWED` for next phase.                               | `DONE_UNREVIEWED` |
| `Z-18` | `DONE_UNREVIEWED` | `FAIL`                       | `3` must-fixes: (1) `19-INCIDENT-CLOSEOUT.md §4:66` falsely claims branches and tip SHAs of 9 worktrees were captured in `§1` (`§1:25` lists only folder names); (2) `19 §2:41` (`3 dangling blobs`) contradicts live `git fsck` post-prune on `wepld` (`739` dangling objects: `730` blobs, `7` trees, `2` commits); (3) verbatim command transcript excerpts (`evidence_required`) and several `§1`/`§2` raw command outputs (`acceptance`) are missing. Core timeline & OneDrive facts verified accurate; agent pruning residual (`R4`) & `usn-journal.csv` open question (`R6`) honestly disclosed. Kept `DONE_UNREVIEWED` for next phase. | `DONE_UNREVIEWED` |
| `Z-24` | `DONE_UNREVIEWED` | `PASS`                       | `0` must-fixes. `B-01` supersession in `specs/008-wepld-v3-unified-replan/14_TASK_CATALOG.md:58`, `Z24_WIN11_HOME_BASELINE_2026-11-21.md`, isolation-strength honesty, and host build-shell facts verified; pending `B-01` isolated-account run (`Z-09`) and founder sign-off honestly disclosed (`[SHOULD-FIX]` `14_TASK_CATALOG.md` formatting/bundle note and `Z-24` `B-01` wording vs `zmp.py sync-v3`).                                                                                                                                                                                                                                   | `DONE`            |
| `Z-25` | `DONE_UNREVIEWED` | `PASS` (after Delta Cycle 1) | Cycle 1 fixed both `[MUST-FIX]` registry metadata defects: updated `Z-25` `status_evidence` in `registry/zain-task-backlog.csv:27` (and `11-TASK-CONTRACTS.md`) to remove `"all as recommended"` and reflect same-day amendments/reversals (`DEC-01/02/09/16`) + `DEC-17/18`, and cleared stale `blockers = "Founder decisions"`. `DEC-01..DEC-16` verified recorded with `2026-11-08` dates & deciders before `Q-00` (`20-R0A-ADMISSION-RECORD.md`). (`[SHOULD-FIX]`: minor pre-reversal text in `00-EXECUTIVE-SUMMARY.md:12-13,114`, `README.md:22`, `13 §2` row ordering.)                                                                  | `DONE`            |

---

## 2. Detailed Findings Kept Open (For Next Phase)

- **`Z-14` (`[MUST-FIX]`):**
  1. Fix `scripts/perf/z14-perf-baseline.ts:508-527` so `t0` starts **before** clicking Refresh / removing the `500 ms` pre-`t0` sleep inside `measureDiffRender()`.
  2. Re-measure cleanly against one recorded `Zain.exe` SHA-256 (or segregate datasets cleanly per SHA-256) and update `Z14_PERF_BASELINE_2026-11-21.md` and `09-PERFORMANCE-PLAN.md` (`git_status_refresh_ms` `n=1` + CSV/installer SHA-256 column `[SHOULD-FIX]`).
- **`Z-18` (`[MUST-FIX]`):**
  1. Correct `19-INCIDENT-CLOSEOUT.md §4:66` (remove false branch/tip-SHA claim for `§1`), update `19 §2:41` dangling-object counts to match post-prune `git fsck`, and append verbatim read-only command transcript excerpts backing every `§1`/`§2` statement.
