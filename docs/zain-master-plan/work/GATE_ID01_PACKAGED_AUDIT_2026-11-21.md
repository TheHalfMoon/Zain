# GATE-ID-01 — Packaged-artifact identity audit (2026-11-21)

```text
GATE       = GATE-ID-01 (IDENTITY / R0)
ARTIFACTS  = D:\zain-build\smoke-install\Zain.exe
             D:\zain-build\artifacts\Zain-0.1.6-x64.exe
METHOD     = Registry + PE FileVersionInfo + Start Menu AUMID PropertyStore
             + live window title + ASCII string scan of app.asar / server.asar
             (no unsafe reverse engineering / no disassembly)
BRANCH     = build/first-working
VERDICT    = NOT_MET — product-surface donor publisher/author strings remain
```

## Artifacts under test

| Item                                                 | Path                                         | SHA-256                                                            |
| ---------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| NSIS installer (current private tester)              | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe` | `3C8EDDE2DE88A084CE2B0B6C0D870F6AB80896858BE6C30F62F1956B5E0758D2` |
| Installed product exe                                | `D:\zain-build\smoke-install\Zain.exe`       | `CE5A9EF14CD0E1CDFA811BCD3CAFCA8A7123E4DF29BC497872CD00F3EF56ACB8` |
| Packaged commit pin (from `app.asar` `package.json`) | `zainCommitHash`                             | `2e60d77fffba`                                                     |

Matches Z-22 private SHA list row for hunk-a11y NSIS.

## Per-check results

| #   | Check                                                        | Result              | Evidence                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Window title                                                 | **PASS**            | Live launch of installed `Zain.exe` → `MainWindowTitle = "Zain (Beta)"`. Matches `APP_BASE_NAME="Zain"` + production stage label `Beta` in `DesktopEnvironment.ts`. No donor title observed.                                                                                                                                                         |
| 2   | AUMID / app id strings                                       | **PASS**            | Start Menu shortcut `...\Start Menu\Programs\Zain.lnk` PropertyStore `PKEY_AppUserModel_ID` = `io.github.thehalfmoon.zain`. `app.asar` contains `io.github.thehalfmoon.zain` (runtime `setAppUserModelId` path present). Installer `installer.nsh` uses `WinShell::SetLnkAUMI` with `${APP_ID}`.                                                     |
| 3   | Protocol registration                                        | **PASS**            | HKCU `Software\Classes\zain` = `URL:Zain Protocol`; open command `"D:\zain-build\smoke-install\Zain.exe" "%1"`. Same for `zain-dev` → `URL:Zain Dev Protocol`. No Zain-owned `t3` / `t3code` / `orca` / `wepld` handlers. (Ambient HKCU `t3code` points at a separate donor install under `%LOCALAPPDATA%\Programs\t3code`, not this smoke-install.) |
| 4   | Uninstall display name                                       | **PASS**            | HKCU Uninstall `{4f2fc152-6090-5c7d-82ec-3475bc113044}` `DisplayName` = `Zain 0.1.6`. DisplayIcon → smoke-install `Zain.exe`.                                                                                                                                                                                                                        |
| 5   | PE / installer product identity (name)                       | **PASS**            | `Zain.exe` / NSIS / Uninstall PE: `ProductName=Zain`, `FileDescription` starts with Zain / Zain description. Executable basename `Zain.exe`. Packaged helper `resources\resource-monitor\zain-resource-monitor.exe`.                                                                                                                                 |
| 6   | Donor / legacy branding on product surfaces                  | **FAIL**            | Residual **T3 Tools** (donor publisher) on shipped metadata — see failures below.                                                                                                                                                                                                                                                                    |
| 7   | Obvious donor brand assets in packaged resources (safe scan) | **PASS** _(narrow)_ | No install-tree filenames matching `t3` / `orca` / `wepld`. `app.asar` / `server.asar` ASCII scan: **0** hits for `T3 Code`, `t3code`, `T3CODE`, `@t3tools/`, `wepld`, `WePLD`, `com.stablyai.orca`, `t3://`. Product name surfaces use Zain / `zain://`. _(Does not claim visual pixel audit of every embedded raster; no unsafe RE.)_              |

## FAIL detail (blocks GATE-ID-01)

| Surface                                                       | Observed donor string        | Notes                                                                                                                                           |
| ------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Uninstall registry `Publisher`                                | `T3 Tools`                   | Same uninstall key as DisplayName `Zain 0.1.6`                                                                                                  |
| `Zain.exe` PE `CompanyName`                                   | `T3 Tools`                   | FileVersionInfo                                                                                                                                 |
| `Zain.exe` PE `LegalCopyright`                                | `Copyright © 2026 T3 Tools`  | FileVersionInfo                                                                                                                                 |
| NSIS `Zain-0.1.6-x64.exe` PE `CompanyName` / `LegalCopyright` | `T3 Tools`                   | Same donor publisher baked into installer version resource                                                                                      |
| `Uninstall Zain.exe` PE `CompanyName`                         | `T3 Tools`                   |                                                                                                                                                 |
| Packaged root `package.json` (`app.asar`)                     | `"author": "T3 Tools"`       | Extracted from asar                                                                                                                             |
| Packaged Linux metainfo (inside Windows asar)                 | `<name>T3 Tools Inc.</name>` | `apps/desktop/prod-resources/linux/io.github.thehalfmoon.zain.metainfo.xml` and `apps/desktop/resources/linux/...` (source also still has this) |

These are product-surface / metadata identity fields covered by GATE-ID-01 (“0 donor or legacy names outside notices and provenance files”). They are **not** NOTICE/THIRD_PARTY provenance.

## Out of scope / not claimed green by this audit

- Source-tree-only identity gate (`scripts/check-zain-product-identity.mjs`) — separate; historically PASS with intentional wire/env exceptions.
- Wire/protocol `T3_CODE_*`, MCP `t3_code` aliases, `DONOR_ENV_PREFIXES` strip-list coexistence (documented deferred exceptions).
- macOS Icon Composer fidelity / tray polish.
- Full visual “no donor tile in every mip” claim beyond filename + string scan.
- Ambient co-installed donor apps on the founder machine (e.g. T3 Code Beta) — noted only to avoid false attribution.

## Gate claim

| Gate           | Claim after this audit                                                                                                                                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **GATE-ID-01** | **NOT_MET** — checks 1–5 and narrow resource filename/string scan pass, but check 6 **FAIL** on donor **T3 Tools** publisher/author/metainfo. Do **not** mark the acceptance-gates CSV MET until publisher/author/company/copyright/metainfo are Zain-owned and a rebuild re-audits clean. |

## Remediation hint (evidence only; not done here)

Replace electron-builder / package `author` / `publisher` / copyright and `io.github.thehalfmoon.zain.metainfo.xml` developer name, rebuild NSIS, re-run this audit on the new SHA.
