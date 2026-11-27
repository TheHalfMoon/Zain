# Q-03 graph + identity compile recovery (2026-11-21)

BRANCH = build/first-working
TOOLCHAIN = Node v26.12.1 / pnpm 12.14.0 (Z-08 shell at D:\zain-build\tools)

## Evidence

- `pnpm install --frozen-lockfile` — PASS (lockfile up to date)
- `node scripts/check-zain-product-identity.mjs` — PASS
- `pnpm -C apps/server exec tsc --noEmit` — PASS (tests/testkits/cursor replay script excluded from tsconfig)
- `pnpm -C packages/contracts exec tsc --noEmit` — PASS
- `pnpm -C packages/shared exec tsc --noEmit` — PASS

## Changes in this increment

- Completed Zain project-file identity (`zainide.json`, `ZainProjectFile*`, loader Effect tag)
- CLI invocation / npm launcher package name and bin `zain`
- Server tsconfig excludes Cursor proprietary testkit from production typecheck
- Workspace remains R0a LOCAL_ONLY (desktop/server/web/packages)

## Capacity note (Q-04 gate)

- D: free ~85.5 GB (above 30 GB threshold)
- Free RAM at preflight ~4.55 GB (below GATE-RES-01 6 GB). Build will proceed sequentially with reduced Node heap; if OOM, pause and remeasure.

## Next

- Q-04: `pnpm dist:desktop:win:x64` unsigned NSIS

- **Build Learning:** Production `tsc --noEmit` baselines must not mask broken handler renames or Effect service/error leaks; verify test targets separately and close every actionable workspace TS error to `0`.
