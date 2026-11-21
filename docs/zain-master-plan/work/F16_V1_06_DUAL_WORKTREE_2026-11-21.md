# F-16 / V1-06 — Dual worktree-thread non-interference (2026-11-21)

```text
TASK     = F-16 / V1-06
STATUS   = PARTIAL (installed proof; not full 03F PASS)
BRANCH   = build/first-working
DATE     = 2026-11-21
EXE      = D:\zain-build\smoke-install\Zain.exe
ARTIFACT = D:\zain-build\f16-v1-06\run1\
```

## Contract

| Source       | Requirement                                                              |
| ------------ | ------------------------------------------------------------------------ |
| 03F V1-06    | Positive: two worktree threads run in parallel without file interference |
| 03F V1-06    | Negative: steering a finished run is rejected with a clear message       |
| F-16 catalog | V1-06 is a required P2 exit test                                         |

## What was proven (installed)

Journey: `scripts/journeys/v1-06-dual-worktree.ts`

```powershell
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/journeys/v1-06-dual-worktree.ts `
  --artifacts-dir D:\zain-build\f16-v1-06\run1 `
  --executable D:\zain-build\smoke-install\Zain.exe
# → V1_06_PARTIAL_UI_AND_ISOLATION (exit 0)
```

| Step                                                                                                                      | Result |
| ------------------------------------------------------------------------------------------------------------------------- | ------ |
| Dual git worktrees `v106-a` / `v106-b` under `.zain/worktrees/`                                                           | PASS   |
| Fixture threads `launch-check-thread` + `launch-check-other` bound to distinct worktree_path/branch (shell + v2 + events) | PASS   |
| Open both threads in UI (titles `V1-06 Worktree A/B`)                                                                     | PASS   |
| BranchToolbar chrome shows `zain/v106-a` then `zain/v106-b`                                                               | PASS   |
| Marker write in A does not appear in B or main workspace                                                                  | PASS   |
| Marker write in B does not appear in A or main workspace                                                                  | PASS   |
| Switch back to A: chrome returns to `zain/v106-a`; markers still isolated                                                 | PASS   |
| DB bindings intact after session                                                                                          | PASS   |

Result JSON: `D:\zain-build\f16-v1-06\run1\v1-06-results.json`  
Screenshots: `01-thread-a.png` … `06-worktree-a-after-switch.png`  
Markers left on disk: `workspace/.zain/worktrees/v106-{a,b}/v106-{a,b}-only.txt`

## Honest gaps (why PARTIAL, not PASS)

1. **No parallel provider turns** — markers were journey-scoped filesystem writes into each worktree while the corresponding thread was active; not two concurrent Codex/ACP/Claude runs writing files.
2. **03F negative not run** — “steering a finished run is rejected” still open.
3. **Unclean kill optional** — not exercised on this pass (bindings proven across thread switch + session end only).

## Harness changes

- `scripts/journeys/lib/fixture-db.ts` — `bindThreadWorktrees()` for multi-thread worktree binds (+ optional title).
- `scripts/journeys/lib/fwb-steps.ts` — `openThreadByTitle()`.
- `scripts/journeys/v1-06-dual-worktree.ts` — installed journey.
