# R0b NSIS rebuild — 2026-11-21

BRANCH = `build/first-working`
HEAD_AT_BUILD = `4818e812`

## Artifact

| Field   | Value                                                              |
| ------- | ------------------------------------------------------------------ |
| Path    | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| Also at | `D:\Zain-Dev\release\Zain-0.1.6-x64.exe`                           |
| SHA256  | `AAEE2AD2A7839CD92E5ECA4A607365F5B48252E4C5864C21EC4EA5F144A5DCE1` |
| Size    | 160726760 bytes                                                    |
| Target  | nsis x64 unsigned                                                  |
| Signing | skipped (`CSC_IDENTITY_AUTO_DISCOVERY=false`)                      |

## Why rebuilt

Ship post-FWB R0b code into the private tester installer:

- Z-27 quarantine Settings UI
- Z-31 DiffPanel Accept/Reject
- Connect/CLI/theme/`RelayZainChat` identity migrations
- Z-22 `installer.nsh` protocol registration macros (`zain://`)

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

`Zain.exe` present after silent install.

## Smoke

`D:\zain-build\fwb01-artifacts-r0b-rebuild\`:

```
FWB_RESULTS={"launch":"PASS","terminal":"PASS","worktree":"PASS","diff":"PASS","provider":"SKIP"}
FWB_STATUS=PARTIAL_SMOKE_NO_CREDENTIALS
```

Core paths PASS on the rebuilt installer. Live provider already proven earlier (`FIRST_WORKING_BUILD_PASSED` on the wordmark build).
