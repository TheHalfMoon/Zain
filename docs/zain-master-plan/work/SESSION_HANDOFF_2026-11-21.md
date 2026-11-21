# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = tip after Jade NSIS evidence commit (see `git log -1`)

## Verdict

**R0a complete. Z-14 DONE_UNREVIEWED** (T3/50k gaps honest). Z-30 / Z-11 / Z-21 (GATE-J13 + GATE-REC-01) / Z-22 / Z-31 DONE_UNREVIEWED. Z-17 + F-14 IN_PROGRESS. Jade NSIS rebuilt + **J01_PASSED**. GATE-REC-01 **MET** (Inc-7 supervised UI + Inc-8 worktree BranchToolbar; live mid-capture optional per OR-clause).

## Installer (current)

`D:\zain-build\artifacts\Zain-0.1.6-x64.exe`  
SHA256 `0DD22EA38862E25D5EE673EA81C925B5EFA12CC515BE9287BD24CA12D8B09F20`  
Evidence: `work/JADE_NSIS_REBUILD_2026-11-21.md` · smoke `journey-j01/jade-rebuild1`

## Latest metrics / gates

| Item                      | Result                     |
| ------------------------- | -------------------------- |
| Z-14 diff_render n=5      | median 424 / p95 433 ms    |
| Z-14 terminal_open n=5    | median 168 / p95 206 ms    |
| Z-14 agent_turn n=5       | median 9150 / p95 9530 ms  |
| GATE-PERF-BASE            | not fully met (T3 blocked) |
| GATE-J13                  | MET                        |
| GATE-REC-01               | MET                        |
| GATE-A11Y-01 / GATE-ID-01 | NOT_MET                    |

## Next eligible

1. Z-17 Icon Composer / JetBrains Mono OFL; F-14 Electron keyboard walkthrough
2. Optional Z-21 hardening: live mid-capture kill+fsck (not gate-blocking)
3. Founder: T3 download for Z-14 compare; accept SCALED 10k/12-fixture or expand
4. Rebuild again only if shipping F-14 focus-ring (`a27029ae`) is required in the private binary
5. Continue R0 → R1 eligible tasks (C-* / Monaco deferred per roadmap)

No publish without founder approval.
