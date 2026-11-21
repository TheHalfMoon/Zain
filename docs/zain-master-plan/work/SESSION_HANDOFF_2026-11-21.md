# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `f6d9d0bc` (or later — run `git log -1`)

## Completed

- Q-03 egress + identity gate; frozen install; graph recovery
- Q-04 unsigned NSIS `Zain-0.1.6-x64.exe` at `D:\zain-build\artifacts\`
- Q-06 Clerk.configure crash fix (`dfee8ec2`) + rebuild + launch smoke
- Q-05 FWB core PASS (install/launch/terminal/worktree/diff); provider FAIL (Codex/Astra usage limit ~09:34)
- Brand: donor T3 SVG wordmark → Zain text (`d00fbbcc`); needs installer rebuild to ship
- Z-27 core: quarantine untracked before checkpoint clean (`3b9acca2`); tests PASS
- Identity: worktree `.zain`, default home `~/.zain-ide`, pnpm `--filter=zain` (`f6d9d0bc`)

## Status claims (honest)

- FWB-01: `FEASIBILITY_COMPLETE_WITH_FAILURES` (provider quota)
- Do **not** claim `FIRST_WORKING_BUILD_PASSED` until provider assistant turn succeeds

## Artifacts

- Installer: `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`
- Smoke install: `D:\zain-build\smoke-install\Zain.exe`
- FWB screenshots: `D:\zain-build\fwb01-artifacts\`
- Evidence: `docs/zain-master-plan/work/Q05_SMOKE_EVIDENCE_2026-11-21.md`
- Z-27: `docs/zain-master-plan/work/Z27_CHECKPOINT_QUARANTINE_2026-11-21.md`

## Next eligible

1. After quota reset (~09:34): `node --experimental-strip-types --experimental-sqlite scripts/smoke-fwb01.ts --executable D:\zain-build\smoke-install\Zain.exe --workspace D:\zain-build\smoke-workspace`
2. `pnpm dist:desktop:win:x64` with Z-08 env to ship wordmark
3. Z-27 UI restore-from-quarantine; Z-13 external editor journey on installed build; Z-30 harness
4. Continue identity residue (`t3-merge-base`, T3 Connect strings if LOCAL_ONLY still surfaces them)
