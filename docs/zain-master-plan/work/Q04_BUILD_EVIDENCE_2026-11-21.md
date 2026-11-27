# Q-04 Windows build evidence (2026-11-21T04:40:11Z)

BRANCH = build/first-working
HEAD_AT_BUILD = (see commits; packaging succeeded under SKIP_SERVER_COMPILE_CACHE=1)
ARTIFACT = D:\zain-build\artifacts\Zain-0.1.6-x64.exe
SIZE_BYTES = 160721186
SHA256 = E16CC1E8D52672E5B6E4FF3BF762CF65BC6583E40FE38915D7D64BF4C1FB7E12
TARGET = nsis x64 unsigned
SIGNING = skipped (CSC_IDENTITY_AUTO_DISCOVERY=false)

## Build notes

- Spectre MSVC libs missing; used ZAIN_DESKTOP_ALLOW_MISSING_SPECTRE=1 + reused cargo-built resource-monitor.
- Windows Defender EBUSY on Zain.exe after compile-cache afterPack; used ZAIN_DESKTOP_SKIP_SERVER_COMPILE_CACHE=1.
- electron-builder initially emitted T3-Code-0.1.6-x64.exe; artifactName fixed to Zain-\-\.\ and file renamed for this evidence pack.
- productName already Zain; unpacked primary was Zain.exe during packaging.

## Tests

- pnpm install --frozen-lockfile PASS
- identity gate PASS
- apps/server tsc --noEmit PASS
- @thehalfmoon/web build PASS
- dist:desktop:win:x64 BUILD_EXIT=0

## Next

- Q-05: launch installer smoke + provider qualification
- Re-pack once with corrected artifactName so the on-disk installer name is Zain from electron-builder itself

- **Build Learning:** Packaging gates (`PKG-01`, `LIC-02`, `CI-02`) require clean ASAR/SEA dependency inspection, host `D:` disk capacity >= 30 GB, and complete build-shell tooling (`npm` alongside `node`/`pnpm`), not merely an exit-0 NSIS run.
