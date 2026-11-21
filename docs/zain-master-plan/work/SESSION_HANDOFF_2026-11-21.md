# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `e9d552aa` (+ later agent-turn / worktree increments if tip advances)

## Verdict

**R0a complete.** Z-30 / Z-11 / Z-21 (GATE-J13) / Z-22 / Z-31 DONE_UNREVIEWED. Z-17 + F-14 IN_PROGRESS. Z-14 IN_PROGRESS (diff n=5 + terminal n=5 OK; agent-turn expanding; T3 compare blocked; 50k deferred). GATE-REC-01 still NOT_MET (supervised UI + worktrees UI + live mid-capture open; DB/unit proofs landed).

## Installer

`D:\zain-build\artifacts\Zain-0.1.6-x64.exe`  
SHA256 `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E`  
Jade / Z-11 Settings need NSIS rebuild to ship to testers.

## Latest evidence

| Task                    | Status      | Key evidence                                                         |
| ----------------------- | ----------- | -------------------------------------------------------------------- |
| Z-14 diff_render        | n=5 OK      | median 424 / p95 433 ms (`…T13-29-56-396Z.csv`)                      |
| Z-14 terminal_open      | n=5 OK      | median 168 / p95 206 ms (`…T15-12-36-608Z.csv`)                      |
| Z-21 GATE-J13           | MET         | consec×3 unclean-kill reopen                                         |
| Z-21 supervised         | Partial     | Increment 4 unit/integration; UI journey open                        |
| Z-21 checkpoint.capture | Partial     | Increment 5 outbox requeue unit PASS                                 |
| Z-17                    | IN_PROGRESS | Jade wired; hex lint clean under allowlist; GATE-ID/A11Y not claimed |
| F-14                    | IN_PROGRESS | keyboard inventory + source smoke 14/14                              |

## Next eligible

1. Z-14 agent-turn n=5; then reconsider DONE_UNREVIEWED vs remaining T3/50k blockers
2. GATE-REC-01: worktrees UI + supervised UI journey + optional live mid-capture
3. Z-17 Icon Composer / JetBrains Mono OFL; F-14 Electron keyboard walkthrough
4. Rebuild NSIS for Jade + gateway Settings
5. Z-11 expand to 20 fixtures OR founder accept SCALED

No publish without founder approval.
