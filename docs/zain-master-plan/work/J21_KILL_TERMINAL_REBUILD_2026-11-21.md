# J21 Kill Terminal NSIS rebuild — 2026-11-21

BRANCH = `build/first-working`

## Artifact

| Field   | Value                                                              |
| ------- | ------------------------------------------------------------------ |
| Path    | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| Also at | `D:\Zain-Dev\release\Zain-0.1.6-x64.exe`                           |
| SHA256  | `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E` |
| Size    | 160732133 bytes                                                    |
| Target  | nsis x64 unsigned                                                  |
| Signing | skipped (`CSC_IDENTITY_AUTO_DISCOVERY=false`)                      |

## Why rebuilt

Ship terminal drawer **Kill Terminal** (CircleStop) for GATE-J21 `killHung` — closes the active
session via existing `terminal.close` / PTY kill without the flaky native Electron confirm used by
Close Terminal.

## Build env

```
ZAIN_DESKTOP_ALLOW_MISSING_SPECTRE=1
ZAIN_DESKTOP_SKIP_SERVER_COMPILE_CACHE=1
ELECTRON_BUILDER_CACHE=D:\zain-build\electron-builder-cache
CSC_IDENTITY_AUTO_DISCOVERY=false
pnpm dist:desktop:win:x64 → exit 0
```

## Install

```
& D:\zain-build\artifacts\Zain-0.1.6-x64.exe /S /D=D:\zain-build\smoke-install
```

## Journey proof

`D:\zain-build\journey-j21\run3\` → **`J21_PASSED`**
(`launch/powershell/gitBash/wslShell/killHung=PASS`).
