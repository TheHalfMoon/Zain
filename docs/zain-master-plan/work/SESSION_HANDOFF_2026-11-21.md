# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `f6658a6f` (+ later if present)

## Implementation ledger

| Area                  | State                                                                        |
| --------------------- | ---------------------------------------------------------------------------- |
| Q-04 Windows NSIS     | DONE — `D:\zain-build\artifacts\Zain-0.1.6-x64.exe` SHA256 `F5087920…`       |
| Q-05 / FWB-01         | **`FIRST_WORKING_BUILD_PASSED`** — `D:\zain-build\fwb01-artifacts-provider2` |
| Q-06 Clerk + wordmark | DONE                                                                         |
| Z-27 quarantine       | DONE APIs + WS + Settings UI                                                 |
| Z-13 external editor  | Unit PASS + **`J13_PASSED`** journey (`af3e2055`)                            |
| Z-30 journey harness  | **IN_PROGRESS** — J01 wired; J06/J18/J21 stubbed (`e304810e`)                |
| Z-31 hunk/file reject | **DONE_UNREVIEWED** — RPC + DiffPanel UI (`773e5240`, `3b76d8c0`)            |
| Z-22 unsigned trust   | **DONE_UNREVIEWED** — instructions + uninstall PASS (`09f57a60`)             |
| Z-14 perf baseline    | **IN_PROGRESS** — Zain CSV measured; T3 compare blocked (`f6658a6f`)         |
| Identity              | Connect UI, CLI, theme `zain-chat`, `RelayZainChat*` done; gate PASS         |

## Intentional identity exceptions

- Legacy theme storage keys `t3-chat` / `t3-chat-dark` (migration reads)
- External URLs `https://t3.chat…`
- Deploy env vars `T3CHAT_URL` / `T3CHAT_LINK_SECRET` (wire compatibility)
- `docs/vendor/**` provenance

## Next eligible

1. Rebuild NSIS so Z-22 protocol/AUMID macros ship in the installer (0.1.6 may skip protocol unregister)
2. Complete Z-30 J06 Electron journey against Z-31 DiffPanel UI
3. Z-14: fix diff-render metric; optional longer idle settle; founder approval for T3 compare download
4. Continue R0 → model gateway / recovery / a11y once R0b daily-driver gaps close

## Re-verify commands

```powershell
node scripts/check-zain-product-identity.mjs
node --experimental-strip-types --experimental-sqlite scripts/smoke-fwb01.ts --executable D:\zain-build\smoke-install\Zain.exe --workspace D:\zain-build\smoke-workspace --artifacts-dir D:\zain-build\fwb01-recheck
node --experimental-strip-types scripts/journeys/j01-install-launch.ts --executable D:\zain-build\smoke-install\Zain.exe --workspace D:\zain-build\journey-j01-workspace --artifacts-dir D:\zain-build\journey-j01\recheck
node --experimental-strip-types scripts/journeys/j13-external-editor.ts --executable D:\zain-build\smoke-install\Zain.exe --artifacts-dir D:\zain-build\journey-j13\recheck
```
