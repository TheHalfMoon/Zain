# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `85e3043d` (+ later)

## Verdict

R0a **`FIRST_WORKING_BUILD_PASSED`**. R0b **in progress** with rebuilt installer and journey harness.

## Installer

`D:\zain-build\artifacts\Zain-0.1.6-x64.exe`  
SHA256 `AAEE2AD2A7839CD92E5ECA4A607365F5B48252E4C5864C21EC4EA5F144A5DCE1`

## Z-30 snapshot

| Journey         | Status                                                              |
| --------------- | ------------------------------------------------------------------- |
| J01 ×3 consec   | **J01_CORE_PASSED** (`consec1`–`consec3`)                           |
| J06             | J06_PARTIAL_RESTORE_PASSED                                          |
| J18             | J18_PARTIAL                                                         |
| J21             | J21_PARTIAL                                                         |
| Electron fuses  | Documented conflict — **not flipped** (`85e3043d`)                  |
| Network capture | Real Playwright JSONL via `--capture-network` (`netcap1`, 327 rows) |
| Live provider   | Cite FWB provider PASS                                              |

## Next

1. Installed replay turn green
2. Full J06/J18 UI paths
3. J21 killHung
4. Z-14 / R0 Z-11 when R0b gates allow

No publish without founder approval.
