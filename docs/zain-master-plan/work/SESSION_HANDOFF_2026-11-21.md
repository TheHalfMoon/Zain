# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `09f57a60` (Z-22 unsigned trust / uninstall)

## Implementation ledger

| Area                                        | State                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Q-04 Windows NSIS                           | DONE — `D:\zain-build\artifacts\Zain-0.1.6-x64.exe` SHA256 `F5087920…`                                                         |
| Q-05 / FWB-01                               | **`FIRST_WORKING_BUILD_PASSED`** — `D:\zain-build\fwb01-artifacts-provider2`                                                   |
| Q-06 Clerk + wordmark                       | DONE                                                                                                                           |
| Z-27 quarantine                             | DONE APIs + WS (`bb5e59f8`) + Settings UI (`638f60ee`)                                                                         |
| Z-13 external editor                        | Unit PASS + installed journey **`J13_PASSED`** (`af3e2055`)                                                                    |
| Z-31 hunk/file reject                       | **DONE_UNREVIEWED** — restore API + DiffPanel Accept/Reject UI (shortcuts skipped; J06 stub)                                   |
| Z-22 unsigned trust / uninstall             | **DONE_UNREVIEWED** — posture + SHA list + harness; GATE-PKG-02 **PASS** (`z22-uninstall\run3`); protocol SKIP until next NSIS |
| Z-30 journey harness                        | **IN_PROGRESS** — scaffold + J01 wired (`e304810e`); J06/J18/J21 stubbed                                                       |
| Identity — Connect/Chat UI                  | DONE `ebace0e3`                                                                                                                |
| Identity — server CLI + troubleshooting doc | DONE `a2b62236`                                                                                                                |
| Identity — theme `zain-chat`                | DONE `7b58c000` (legacy `t3-chat` / `t3-chat-dark` migration reads)                                                            |
| Identity — `RelayZainChat*` / `ZAIN_CHAT_*` | DONE `0584bbf7` (wire JSON keys + `t3.chat` URLs preserved)                                                                    |
| Identity gate                               | PASS                                                                                                                           |

## Session commits (newest first)

- `09f57a60` — Z-22 unsigned trust posture + uninstall diff harness (GATE-PKG-02 PASS run3)
- `3b76d8c0` — Z-31 DiffPanel Accept/Reject UI + client `rejectCheckpointSelection`
- `773e5240` — Z-31 `vcs.rejectCheckpointSelection` + hunk/file restore tests
- `af3e2055` — Z-13 external-editor journey + fake `code.exe` argv recorder
- `e304810e` — Z-30 journey harness scaffold (J01 + stubs)
- `0584bbf7` — RelayT3Chat → RelayZainChat contracts
- `8d9152a6` — handoff refresh
- `7b58c000` — theme `t3-chat` → `zain-chat`
- `3d109a1a` — FWB provider pass evidence
- `de05ca24` — FWB provider smoke picker harden
- `638f60ee` / `bb5e59f8` — Z-27 UI + WS
- `a2b62236` / `ebace0e3` — Connect/CLI rebrand

## How to re-verify

```powershell
# FWB / Q-05
node --experimental-strip-types --experimental-sqlite scripts/smoke-fwb01.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --workspace D:\zain-build\smoke-workspace `
  --artifacts-dir D:\zain-build\fwb01-artifacts-provider2

# Z-22 uninstall residue (restores smoke-install)
node --experimental-strip-types scripts/journeys/z22-uninstall-diff.ts `
  --install-dir D:\zain-build\smoke-install `
  --artifacts-dir D:\zain-build\z22-uninstall\runN `
  --reinstall

# Z-30 J01
node --experimental-strip-types scripts/journeys/j01-install-launch.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --workspace D:\zain-build\journey-j01-workspace `
  --artifacts-dir D:\zain-build\journey-j01\runN

# Z-13
node --experimental-strip-types scripts/journeys/j13-external-editor.ts `
  --executable D:\zain-build\smoke-install\Zain.exe `
  --artifacts-dir D:\zain-build\journey-j13\runN

node scripts/check-zain-product-identity.mjs
```

## Next eligible

1. Flesh out Z-30 J06 Electron against DiffPanel + `vcs.rejectCheckpointSelection` (shortcuts optional)
2. Z-30 J18 / J21 beyond stubs
3. Next NSIS rebuild picks up `installer.nsh` `zain://` register/unregister (close Z-22 protocol SKIP)
4. Z-14 performance baseline
5. Continue R0b → R0 product polish (identity residue only where intentional exceptions remain: env `T3CHAT_*` deploy keys, external t3.chat URLs, legacy theme storage keys)
