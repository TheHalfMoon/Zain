# Jade / gateway NSIS rebuild — 2026-11-21

BRANCH = `build/first-working`  
BUILD_STARTED_NEAR = `5728de6f` / `880c8886` (F-14 focus-ring `a27029ae` may land after pack — verify if shipping that fix)

## Artifact

| Field   | Value                                                              |
| ------- | ------------------------------------------------------------------ |
| Path    | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| Also at | `D:\Zain-Dev\release\Zain-0.1.6-x64.exe`                           |
| SHA256  | `0DD22EA38862E25D5EE673EA81C925B5EFA12CC515BE9287BD24CA12D8B09F20` |
| Size    | 160754399 bytes                                                    |
| Target  | nsis x64 unsigned                                                  |
| Signing | skipped (`CSC_IDENTITY_AUTO_DISCOVERY=false`)                      |

## Why rebuilt

Ship post-R0b product increments into the private tester installer:

- Z-17 Jade live theme (`--primary` / canvas / unknown)
- Z-11 Model Gateway Settings + probes (prior code)
- Z-14 / Z-21 evidence does not change binary behavior; rebuild for UI/theme currency

## Build env

```
ZAIN_DESKTOP_ALLOW_MISSING_SPECTRE=1
ZAIN_DESKTOP_SKIP_SERVER_COMPILE_CACHE=1
ELECTRON_BUILDER_CACHE=D:\zain-build\electron-builder-cache
CSC_IDENTITY_AUTO_DISCOVERY=false
pnpm dist:desktop:win:x64 → exit 0 (~11 min)
Log: D:\zain-build\nsis-rebuild-jade.log
```

## Install

```
& D:\zain-build\artifacts\Zain-0.1.6-x64.exe /S /D=D:\zain-build\smoke-install
```

## Smoke

`D:\zain-build\journey-j01\jade-rebuild1\`:

```
JOURNEY_STATUS=J01_PASSED
JOURNEY_RESULTS={"install":"SKIP","launch":"PASS","terminal":"PASS","worktree":"PASS","diff":"PASS","provider":"PASS"}
```

Replay provider turn PASS on the Jade rebuild. Document title `Zain (Beta)`.
