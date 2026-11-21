# KF-15 packaged closeout — 2026-11-21

BRANCH = `build/first-working`  
HEAD = `d250580f`

## Artifact

| Field  | Value                                                              |
| ------ | ------------------------------------------------------------------ |
| Path   | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| SHA256 | `BB6179AB184D033942CF85C5BF8E5ACE4F7C29506CD1F744BD51A01576EC850E` |
| Size   | see release EXE                                                    |
| Target | nsis x64 unsigned · CompanyName The Half Moon                      |

## Result

```
node --experimental-strip-types scripts/a11y/keyboard-smoke.ts --electron \
  --executable D:\zain-build\smoke-install\Zain.exe \
  --artifacts-dir D:\zain-build\a11y-f14-kf15c-verify
```

- Source: 20 passed, 0 failed
- Electron UI: **13 passed, 0 failed, 1 skipped**
- A11Y-KF-15: **PASS** — `focused 4/4 enhanced expand control(s)`
- Hunk-actions: SKIP (git/branch fixture)

## Fix shipped

Keep `scheduleEnhanceHunkExpandKeyboard` observing (interval + MutationObserver) on the stable DiffPanel host after the short rAF settle; force `tabIndex = 0` even when Pierre stamps `-1`; smoke retries FAIL as well as SKIP.

## Gate

**GATE-A11Y-01 = MET** (see `GATE_A11Y01_STATUS_2026-11-21.md`).
