# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = tip after model-route persistence increment

## Verdict

Long autonomous session: **R0a FWB passed**, **Z-30 DONE_UNREVIEWED**, R0b core features shipped, identity migrations done, installer rebuilt, **Z-11 IN_PROGRESS** (registry + turn gate + probes + Settings list + Settings Probe + `<stateDir>/model-routes.json` persistence).

## Installer

`D:\zain-build\artifacts\Zain-0.1.6-x64.exe`  
SHA256 `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E`

## Z-11 progress

| Piece                                      | Commit     |
| ------------------------------------------ | ---------- |
| Route registry sketch                      | `c44f4502` |
| Turn-start authorizeRoute                  | `0c193ad0` |
| Capability probe runner                    | `cb76bac2` |
| Settings → Providers → Model gateway list  | `c5d772d5` |
| Settings Probe (`modelGateway.probeRoute`) | `4035ee86` |
| Persist routes (`model-routes.json`)       | tip        |

Still open for Z-11: founder edit UI for data classes, hosted effective-URL preflight, OpenCode local lane binding, GATE-MODEL evidence.

## Z-30

J01/J06/J18/J21 **PASSED**. Evidence `work/Z30_JOURNEY_HARNESS_2026-11-21.md`.

## Next

1. Z-11 founder edit UI / hosted URL preflight / GATE-MODEL
2. R0 recovery / a11y / Z-14 finish
3. Founder review of DONE_UNREVIEWED (Z-22, Z-30, Z-31)

No publish without founder approval.
