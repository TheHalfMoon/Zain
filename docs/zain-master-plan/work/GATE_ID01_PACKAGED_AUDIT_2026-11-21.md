# GATE-ID-01 — Packaged-artifact identity audit (2026-11-21)

```text
GATE       = GATE-ID-01 (IDENTITY / R0)
ARTIFACTS  = D:\zain-build\smoke-install\Zain.exe
             D:\zain-build\artifacts\Zain-0.1.6-x64.exe
METHOD     = Registry + PE FileVersionInfo + Start Menu AUMID PropertyStore
             + live window title + ASCII string scan of app.asar / server.asar
             (no unsafe reverse engineering / no disassembly)
BRANCH     = build/first-working
VERDICT    = PACKAGED_SURFACES_PASS after publisher rebuild; GATE-ID-01 still NOT_MET
             (source wire/MCP/env strip-list exceptions + Mono OFL + optional UI residue)
```

## Artifacts under test (current)

| Item                               | Path                                         | SHA-256                                                            |
| ---------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| NSIS installer (publisher rebuild) | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe` | `7A479DF96CAD46C51FC1F78944150EB52BDCFBDB081952D749BA8EA8D9A40C5B` |
| Installed product exe              | `D:\zain-build\smoke-install\Zain.exe`       | (post silent install)                                              |
| Source commit for publisher fix    | `8e01ead8`                                   | Replace T3 Tools → The Half Moon                                   |

Prior FAIL audit was against hunk-a11y SHA `3C8EDDE2…` (author still `T3 Tools`).

## Per-check results (publisher rebuild)

| #   | Check                                    | Result              | Evidence                                                                                          |
| --- | ---------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | Window title                             | **PASS**            | Prior: `Zain (Beta)`                                                                              |
| 2   | AUMID                                    | **PASS**            | `io.github.thehalfmoon.zain`                                                                      |
| 3   | Protocol registration                    | **PASS**            | `zain://` / `zain-dev://`                                                                         |
| 4   | Uninstall DisplayName                    | **PASS**            | `Zain 0.1.6`                                                                                      |
| 5   | PE product name                          | **PASS**            | `ProductName=Zain`                                                                                |
| 6   | Donor branding on product metadata       | **PASS**            | Publisher / CompanyName / LegalCopyright = `The Half Moon`; uninstall Publisher = `The Half Moon` |
| 7   | Obvious donor brand assets (narrow scan) | **PASS** _(narrow)_ | Prior asar scan; icons Jade Z                                                                     |

## Gate claim

| Gate           | Claim                                                                                                                                                                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GATE-ID-01** | **NOT_MET** — packaged product-surface metadata checks 1–6 **PASS** on SHA `7A479DF9…`. Remaining blockers: documented wire/MCP/`DONOR_ENV_PREFIXES` coexistence exceptions, JetBrains Mono OFL founder fetch, macOS icon fidelity, optional iris legacy path (demoted). Do not mark acceptance CSV MET until those are dispositioned. |

## Remediation landed

- `scripts/build-desktop-artifact.ts`: `author` / Linux `maintainer` → `The Half Moon`
- `apps/desktop/resources/linux/io.github.thehalfmoon.zain.metainfo.xml`: developer name → `The Half Moon`
- NSIS rebuild + silent reinstall; PE + uninstall registry verified
