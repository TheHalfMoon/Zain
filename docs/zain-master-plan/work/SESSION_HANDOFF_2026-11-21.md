# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = see `git log -1` after Q-05 launch evidence commit

## Completed

- Q-03 egress + identity gate
- Frozen `pnpm install` + graph recovery
- Q-04 unsigned Windows NSIS (`Zain-0.1.6-x64.exe`)
- Q-06 Clerk.configure crash fix (`dfee8ec2`) + rebuild `BUILD_EXIT=0`
- Q-05 launch smoke PASS: packaged `Zain.exe` opens seeded thread via `scripts/smoke-desktop-app.ts`

## In flight / remaining for FWB-01

- Terminal command in installed app
- Create worktree
- Diff review
- Real Codex provider turn (credentials present in `~/.codex`; do not copy tokens)

## Env for rebuild/pack

```
ZAIN_DESKTOP_REUSE_RESOURCE_MONITOR=1
ZAIN_DESKTOP_ALLOW_MISSING_SPECTRE=1
ZAIN_DESKTOP_SKIP_SERVER_COMPILE_CACHE=1
CSC_IDENTITY_AUTO_DISCOVERY=false
TEMP/TMP=D:\zain-build\tmp
ZAIN_DESKTOP_OUTPUT_DIR=D:\zain-build\artifacts
```

## Next eligible

1. Extend packaged smoke for terminal / worktree / diff / Codex turn
2. Record FIRST_WORKING_BUILD_PASSED or FEASIBILITY_COMPLETE_WITH_FAILURES
3. R0b eligible tasks (Z-13, Z-14, Z-27, Z-30, Z-31) once FWB-01 green

## Known defects

- MSVC Spectre libs absent (preflight opt-out)
- Windows compile-cache afterPack skipped (Defender lock)
- Free RAM often <6 GB during builds
