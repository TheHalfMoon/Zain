# Q-04 Windows build start (2026-11-21T04:03:36Z)

BRANCH = build/first-working
HEAD = 7b674884
TOOLCHAIN = Node v26.12.1 / pnpm 12.14.0
OUTPUT = D:\zain-build\artifacts
TARGET = nsis x64 unsigned (CSC_IDENTITY_AUTO_DISCOVERY=false)

## Capacity

- D: free GB = 85.31
- Free RAM GB = 3.99 (GATE-RES-01 prefers >=6; proceeding sequential with capped heap)

## Command

node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --output-dir D:\zain-build\artifacts
