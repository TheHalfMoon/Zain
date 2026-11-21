# F-16 / V1-06 — Dual worktree-thread non-interference (2026-11-21)

```text
TASK     = F-16 / V1-06
STATUS   = PASS (concurrent replay isolation on installed build; 03F steer-finished negative still open)
BRANCH   = build/first-working
DATE     = 2026-11-21
EXE      = D:\zain-build\smoke-install\Zain.exe
ARTIFACT = D:\zain-build\f16-v1-06\concurrent1\
PRIOR    = D:\zain-build\f16-v1-06\run1\ (PARTIAL UI + journey markers)
```

## Contract

| Source       | Requirement                                                              |
| ------------ | ------------------------------------------------------------------------ |
| 03F V1-06    | Positive: two worktree threads run in parallel without file interference |
| 03F V1-06    | Negative: steering a finished run is rejected with a clear message       |
| F-16 catalog | V1-06 is a required P2 exit test                                         |

## What was proven (installed) — concurrent replay

Journey: `scripts/journeys/v1-06-dual-worktree.ts --concurrent-replay`

```powershell
cd D:\Zain-Dev
node --experimental-strip-types --experimental-sqlite scripts/journeys/v1-06-dual-worktree.ts `
  --concurrent-replay `
  --artifacts-dir D:\zain-build\f16-v1-06\concurrent1 `
  --executable D:\zain-build\smoke-install\Zain.exe
# → V1_06_PASS (exit 0)
```

| Step                                                                                                                   | Result |
| ---------------------------------------------------------------------------------------------------------------------- | ------ |
| Dual git worktrees `v106-a` / `v106-b` + Z-31 BEFORE seed in each                                                      | PASS   |
| Fixture threads bound to distinct worktree_path/branch                                                                 | PASS   |
| Open A → Replay Multi-file writes until early assistant marker                                                         | PASS   |
| Switch to B while A in-flight; start Multi-file writes until early                                                     | PASS   |
| Overlap: B send started before A landed AFTER (`aAfterBeforeB=false`; soft-pass when A finishes during B start window) | PASS   |
| Both worktrees receive provider AFTER (`a.txt`/`b.txt`/`c.txt`); main workspace has none                               | PASS   |
| BranchToolbar chrome A → B → A after switch                                                                            | PASS   |
| DB bindings intact after session                                                                                       | PASS   |

Result JSON: `D:\zain-build\f16-v1-06\concurrent1\v1-06-results.json`  
Screenshots: `01-thread-a.png` … `08-concurrent-a-complete.png`

## Prior PARTIAL (journey markers only)

`run1` proved dual UI + journey-scoped marker files without provider turns (`V1_06_PARTIAL_UI_AND_ISOLATION`). Superseded for B2 positive by `concurrent1`.

## Honest residual

1. **03F negative not run** — “steering a finished run is rejected” still open.
2. **Unclean kill optional** — not exercised on the concurrent pass.
3. Packaged Multi-file turns often auto-resolve edit permission in ~4s; overlap is proven via send/early timing vs disk AFTER, not a held Yes dialog on both threads.

## Harness changes

- `scripts/journeys/v1-06-dual-worktree.ts` — `--concurrent-replay` mode.
- `scripts/journeys/lib/fwb-steps.ts` — `beginReplayMultiFileWritesTurn`, `startReplayMultiFileWritesUntilEarly`, `awaitReplayMultiFileWritesComplete`, `tickReplayMultiFileWritesDisk`.
- `scripts/journeys/lib/z31-fixture.ts` — `seedZ31CleanFilesInto()`.
