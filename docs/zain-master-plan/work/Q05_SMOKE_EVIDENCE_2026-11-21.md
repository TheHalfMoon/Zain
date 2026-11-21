# Q-05 / Q-06 evidence — 2026-11-21

BRANCH = `build/first-working`
HEAD_AT_LAUNCH_SMOKE = `dfee8ec2` (DesktopClerk.configure no-op)

## Artifacts

- Installer: `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`
- Installer SHA256: `67E12341E42367C1FA4FC5F74925E3231822A681AB5A2F520DEBEB6E8F2FDF72`
- Size: 160721015 bytes
- Silent install: `/S /D=D:\zain-build\smoke-install` → exit 0
- Packaged exe SHA256: `43F03BEFC07F5121D39E26DD2768212A2C6116C5A7CCDE20C0003FD46AFABB33`

## Q-06 defect closed

- Packaged launch crashed: `yield* undefined` on `DesktopClerk.configure` after Q-03 removed the Clerk bridge body.
- Fix: restore `configure` as `Effect.void` no-op (commit `dfee8ec2`).
- Rebuild `BUILD_EXIT=0`; reinstall; launch smoke PASS.

## FWB-01 progress

| Step                           | Result  | Evidence                                                                                                                                         |
| ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Install unsigned NSIS          | PASS    | silent install exit 0; `Zain.exe` present                                                                                                        |
| Launch desktop + seeded thread | PASS    | `node --experimental-strip-types scripts/smoke-desktop-app.ts --executable D:\zain-build\smoke-install\Zain.exe` → `Desktop launch check passed` |
| Terminal command               | PENDING | next                                                                                                                                             |
| Create worktree                | PENDING | next                                                                                                                                             |
| Diff review                    | PENDING | next                                                                                                                                             |
| Real Codex provider turn       | PENDING | `~/.codex/auth.json` present; `codex-cli 0.163.0`; no token copied into Zain                                                                     |

## Status

`Q05_LAUNCH_SMOKE_PASSED` — full `FIRST_WORKING_BUILD_PASSED` not yet claimed.

## Isolation notes

- Smoke used temporary `ZAIN_HOME` (not ambient T3/Zain profile).
- Session user: `Shehr` (Z-09 isolated account not used for this GUI smoke; `CodexSandboxOffline` / `CodexSandboxOnline` exist on machine).
- `ZAIN_TELEMETRY_ENABLED=false`, `ZAIN_DISABLE_AUTO_UPDATE=true`.
