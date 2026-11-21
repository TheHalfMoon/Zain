# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `16a40a39`

## Ledger

| ID        | Status                   | Evidence                                      |
| --------- | ------------------------ | --------------------------------------------- |
| Q-03      | DONE                     | egress overlay                                |
| Q-04      | DONE                     | `Zain-0.1.6-x64.exe`                          |
| Q-05/Q-06 | PARTIAL                  | core FWB PASS; provider quota-blocked         |
| Z-27      | PARTIAL                  | quarantine + list/restore APIs; UI/WS pending |
| Z-13      | PARTIAL                  | unit suite PASS; installed journey pending    |
| Brand     | DONE in tree + installer | sidebar shows Zain                            |

## Installer

- Path: `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`
- SHA256: `F5087920554E3A00314F437A1DFF29FB14D594814300B22CE211B6DF4EBC4F19`
- Smoke: `D:\zain-build\smoke-install\Zain.exe`

## FWB-01

`FEASIBILITY_COMPLETE_WITH_FAILURES` — provider usage limit until ~09:34. Re-run `scripts/smoke-fwb01.ts` without `--skip-provider` after reset.

## Next

1. Provider turn after quota → claim `FIRST_WORKING_BUILD_PASSED` if green
2. Wire quarantine list/restore to WS/UI
3. Z-13 installed journey; Z-30 harness; more `t3-*` residue
