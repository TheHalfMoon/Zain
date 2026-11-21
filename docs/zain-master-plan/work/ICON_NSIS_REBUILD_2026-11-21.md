# Jade Z icon NSIS rebuild — 2026-11-21

BRANCH = `build/first-working`  
HEAD_NEAR = `6c9e40f5` / `736f6de0`

## Artifact

| Field   | Value                                                              |
| ------- | ------------------------------------------------------------------ |
| Path    | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| Also at | `D:\Zain-Dev\release\Zain-0.1.6-x64.exe`                           |
| SHA256  | `3E2C0A4FC6DF10F94A6929D783B6D30D7904ECD1D090737106797EC8D62B0213` |
| Size    | 160382960 bytes                                                    |
| Target  | nsis x64 unsigned                                                  |

## Why

Ship Z-17 Increment 4 packaging icons (Jade + white Z) replacing residual T3 ICO/PNG in electron-builder resources.

## Install

```
& D:\zain-build\artifacts\Zain-0.1.6-x64.exe /S /D=D:\zain-build\smoke-install
```

`NSIS_EXIT=0`; `Zain.exe` present.

## Smoke

`D:\zain-build\journey-j01\icon-rebuild1\`:

```
JOURNEY_STATUS=J01_PASSED
JOURNEY_RESULTS={"install":"SKIP","launch":"PASS","terminal":"PASS","worktree":"PASS","diff":"PASS","provider":"PASS"}
```
