# Z-22 — Unsigned-build trust posture, clean uninstall, tester install instructions

DATE = 2026-11-30  
BRANCH = `build/first-working`  
STATUS = **DONE** (posture + instructions + SHA-256 `28E3EAD79D61BB750A0FBD7D1854052E58898379F855D3109CFCF8D11FB7CFE2` + `Z22_UNINSTALL_DIFF=PASS`)

## Trust posture (no signed / verified claim)

This private Zain build ships an **unsigned** NSIS installer on the zero-cost path.

- Windows SmartScreen / Smart App Control may warn ("Windows protected your PC"). That is expected.
- Zain does **not** claim a signed, verified, trusted-publisher, or reputation-backed installer.
- Reputation does not accrue for unsigned builds. Public distribution needs a future signing track (F-19), not this artifact.
- Private testers must verify the installer against the SHA-256 below before running it.

## Private SHA-256 list (per build)

| Build id                                                | Artifact                                     | SHA-256 (hex, uppercase)                                           | Notes                                                          |
| ------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| Zain 0.1.6 x64 NSIS (Q-04 / Q-05 wordmark rebuild)      | superseded — keep for provenance             | `F5087920554E3A00314F437A1DFF29FB14D594814300B22CE211B6DF4EBC4F19` | Replaced by R0b rebuild below.                                 |
| Zain 0.1.6 x64 NSIS (R0b rebuild `4818e812`)            | superseded                                   | `AAEE2AD2A7839CD92E5ECA4A607365F5B48252E4C5864C21EC4EA5F144A5DCE1` | Replaced by later R0b rebuilds.                                |
| Zain 0.1.6 x64 NSIS (J18 Settings `f593fe87`)           | superseded                                   | `C16E2DB759479579B51AE3F07D3C1F35367164D2914A9C92851369341EE744DB` | Settings quarantine fix rebuild.                               |
| Zain 0.1.6 x64 NSIS (J21 Kill Terminal `4a4f26e5`)      | superseded                                   | `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E` | Replaced by Jade rebuild below.                                |
| Zain 0.1.6 x64 NSIS (Jade / gateway `5728de6f`±)        | superseded                                   | `0DD22EA38862E25D5EE673EA81C925B5EFA12CC515BE9287BD24CA12D8B09F20` | Replaced by F-14 focus-ring rebuild.                           |
| Zain 0.1.6 x64 NSIS (F-14 focus-ring `c67b39b6`±)       | superseded                                   | `22D433DB38DAB55C6F29D3F95B89EB3D60B9D007A65848AA38FFA2859E591224` | Replaced by icon rebuild below.                                |
| Zain 0.1.6 x64 NSIS (Jade Z icons `6c9e40f5`±)          | superseded                                   | `3E2C0A4FC6DF10F94A6929D783B6D30D7904ECD1D090737106797EC8D62B0213` | Replaced by hunk-a11y rebuild below.                           |
| Zain 0.1.6 x64 NSIS (hunk a11y `2e60d77f`±)             | superseded                                   | `3C8EDDE2DE88A084CE2B0B6C0D870F6AB80896858BE6C30F62F1956B5E0758D2` | Replaced by publisher rebuild below.                           |
| Zain 0.1.6 x64 NSIS (Half Moon publisher `8e01ead8`)    | superseded                                   | `7A479DF96CAD46C51FC1F78944150EB52BDCFBDB081952D749BA8EA8D9A40C5B` | Replaced by Y-00 rebuild below.                                |
| Zain 0.1.6 x64 NSIS (Y-00 preview harden `8b039828`)    | superseded                                   | `609C7683942629DAECEBAA4D257224CEBC8FA7AE2183AF834DFADCA9703A6D13` | Replaced by KF-15c rebuild below.                              |
| Zain 0.1.6 x64 NSIS (KF-15c enhance `d250580f`)         | superseded                                   | `BB6179AB184D033942CF85C5BF8E5ACE4F7C29506CD1F744BD51A01576EC850E` | Replaced by F-10 zain-core rebuild below.                      |
| Zain 0.1.6 x64 NSIS (F-10 zain-core `5291e6bb`±)        | superseded                                   | `31DE10554CAF948A6DAD7EB971B5BC089662EA94CE4DF4B6156D4C563F28C248` | Replaced by F-11 Wave 1 rebuild below.                         |
| Zain 0.1.6 x64 NSIS (F-11 Wave 1 `build/first-working`) | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe` | `28E3EAD79D61BB750A0FBD7D1854052E58898379F855D3109CFCF8D11FB7CFE2` | Unsigned. Current private tester build (N-01/N-05/Q-03 holds). |

Verify on Windows:

```powershell
Get-FileHash "D:\zain-build\artifacts\Zain-0.1.6-x64.exe" -Algorithm SHA256
```

## App identity (for residue checks)

| Item                     | Value                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| App id / AUMID           | `io.github.thehalfmoon.zain`                                                             |
| Protocol                 | `zain://` (and `zain-dev://` for dev)                                                    |
| Product exe              | `Zain.exe`                                                                               |
| Default user home        | `~/.zain-ide` (override `ZAIN_HOME`)                                                     |
| Project dir              | `.zain` under the workspace (when created by the app)                                    |
| Electron APPDATA profile | `%APPDATA%\Zain` / `%APPDATA%\zain-v2` (Chromium profile; not the same as `~/.zain-ide`) |

## Install instructions (private testers)

1. Confirm the SHA-256 matches the private list row above.
2. If SmartScreen appears: **More info** → **Run anyway**. This step is manual once per machine/user; it is not a signature check.
3. Interactive: run `Zain-0.1.6-x64.exe` and choose an install folder.
4. Silent (scripted / GATE-J01):

```powershell
& "D:\zain-build\artifacts\Zain-0.1.6-x64.exe" /S /D=D:\zain-build\smoke-install
Test-Path "D:\zain-build\smoke-install\Zain.exe"
```

Helper: `scripts/journeys/lib/nsis-install.ts` (`silentNsisInstall`).

## Uninstall instructions

### Removes (expected)

- Program files under the install directory
- Start Menu / desktop shortcuts named Zain
- HKCU uninstall + install-location registry keys for this install
- AUMID association on the Start Menu shortcut (`WinShell::UninstAppUserModelId` with `io.github.thehalfmoon.zain`)
- `HKCU\Software\Classes\zain` and `zain-dev` protocol handlers (`installer.nsh` `customInstall` / `customUnInstall`; proven on Half Moon publisher NSIS)

### User data (kept unless the tester opts to delete)

By default the uninstaller **keeps** user data. That is the keep opt-in (do nothing). To discard:

| Data                                                                                  | How to remove                                                                         |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Electron APPDATA profile (`%APPDATA%\Zain`, `%APPDATA%\zain-v2`, package-name caches) | Uninstall with `--delete-app-data`, or delete those folders after uninstall           |
| Zain home `~/.zain-ide`                                                               | Delete manually after uninstall (not covered by electron-builder `--delete-app-data`) |
| Project `.zain` folders                                                               | Delete per workspace if desired                                                       |

Quiet uninstall examples:

```powershell
# Keep user data (default)
& "D:\zain-build\smoke-install\Uninstall Zain.exe" /currentuser /S

# Also delete electron-builder APPDATA product dirs
& "D:\zain-build\smoke-install\Uninstall Zain.exe" /currentuser /S --delete-app-data
```

Do **not** delete other users' profiles or unrelated `TheHalfMoon\*` registry trees.

## Uninstall diff harness (GATE-PKG-02)

```powershell
cd D:\Zain-Dev
node --experimental-strip-types scripts/journeys/z22-uninstall-diff.ts `
  --installer D:\zain-build\artifacts\Zain-0.1.6-x64.exe `
  --install-dir D:\zain-build\z22-uninstall\publisher1\install `
  --artifacts-dir D:\zain-build\z22-uninstall\publisher1 `
  --expect-sha256 7A479DF96CAD46C51FC1F78944150EB52BDCFBDB081952D749BA8EA8D9A40C5B
```

- Snapshots install-dir files + HKCU uninstall/install keys + protocol keys + Start Menu/desktop shortcuts before install and after uninstall.
- Prints `Z22_UNINSTALL_DIFF=PASS|FAIL` and writes `z22-uninstall-diff.json` / `.txt` under the artifacts dir.
- `--reinstall` restores the install dir after a clean uninstall (optional; useful when targeting smoke-install).
- Does not delete `~/.zain-ide` or project `.zain` outside the test install path.

## Evidence (GATE-PKG-02 publisher1 — 2026-11-21)

| Field             | Value                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------ |
| Installer SHA-256 | `7A479DF96CAD46C51FC1F78944150EB52BDCFBDB081952D749BA8EA8D9A40C5B` (Half Moon publisher `8e01ead8`)                |
| Harness           | `scripts/journeys/z22-uninstall-diff.ts`                                                                           |
| Install dir       | `D:\zain-build\z22-uninstall\publisher1\install`                                                                   |
| Artifacts dir     | `D:\zain-build\z22-uninstall\publisher1`                                                                           |
| Result            | **`Z22_UNINSTALL_DIFF=PASS`**                                                                                      |
| Protocol          | **`PASS`** — `zain://` and `zain-dev://` registered on install and removed on uninstall                            |
| Uninstall helper  | Copies `Uninstall Zain.exe` to `%TEMP%` then runs with `_?=$INSTDIR` (in-place `_?=` leaves residue)               |
| Gates             | GATE-PKG-02 (this harness); GATE-J01 remains the install/launch journey (`scripts/journeys/j01-install-launch.ts`) |

Summary excerpt (`z22-uninstall-diff.txt`):

```
Z22_UNINSTALL_DIFF=PASS
PASS	installer-sha256	expected 7A479DF9…; actual 7A479DF9…
PASS	install-produced-files	41 files under install dir
PASS	install-dir-clean	install dir absent after uninstall
PASS	protocol-zain	protocol zain:// registered on install and removed on uninstall
PASS	protocol-zain-dev	protocol zain-dev:// registered on install and removed on uninstall
PASS	uninstall-registry / install-registry
PASS	aumid-shortcut
```

### Prior evidence (run3 — older SHA, superseded)

| Field             | Value                                                                             |
| ----------------- | --------------------------------------------------------------------------------- |
| Installer SHA-256 | `F5087920554E3A00314F437A1DFF29FB14D594814300B22CE211B6DF4EBC4F19`                |
| Artifacts dir     | `D:\zain-build\z22-uninstall\run3`                                                |
| Result            | `Z22_UNINSTALL_DIFF=PASS` (protocol `SKIP` — macros not yet in that NSIS package) |
| Smoke-install     | Restored via `--reinstall`                                                        |

## Acceptance mapping

| Criterion                                                      | Result                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| Posture note with no signed/verified claim                     | This file § Trust posture                                        |
| Private SHA-256 list per build                                 | This file § Private SHA-256 list                                 |
| Install / uninstall instructions                               | This file                                                        |
| Uninstall removes program files, shortcuts, AUMID registration | publisher1 PASS                                                  |
| Protocol handler removed                                       | publisher1 PASS (`zain` + `zain-dev`)                            |
| User-data dirs remain unless tester opts to delete             | Documented; harness does not delete them (APPDATA Zain kept)     |
| File/registry diff before install vs after uninstall           | `D:\zain-build\z22-uninstall\publisher1\z22-uninstall-diff.json` |

## Evidence (F-11 / N-01 Working-Name Build — 2026-11-30)

> [!CAUTION]
> **Distribution Hold Preserved (`N-01`/`N-05` + `Q-03`):** Although F-11 technical NSIS installer qualification (Checks 1–15) is verified green on this build, **public distribution remains prohibited** under `N-01`/`N-05` (unresolved product-name screening) and `Q-03` (unsigned private-tester / direct-transfer channel only; founder `Z-09` isolated account remains separate).

| Field             | Value                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| Installer         | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe` (`160,220,416` bytes)                                 |
| Installer SHA-256 | `28E3EAD79D61BB750A0FBD7D1854052E58898379F855D3109CFCF8D11FB7CFE2`                                 |
| Payload & Gates   | `LIC-01` (409 entries in `server.asar`, `hasUndici=true`), `PKG-01` (0 hits), `EGR-02` PASS        |
| Z-22 Harness      | `scripts/journeys/z22-uninstall-diff.ts` (`D:\zain-build\f11-qual\z22\z22-uninstall-diff.json`)    |
| Z-22 Result       | **`Z22_UNINSTALL_DIFF=PASS`** (42 installed files removed; shortcuts, AUMID & `zain://` cleared)   |
| 15-Point F-11     | All 15 checks PASS (`J01_PASSED`, `J06_PASSED`, `J18_PASSED`, `J21_PASSED`, `external=[]`, SEC-12) |
