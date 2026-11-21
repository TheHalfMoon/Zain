# Session handoff — 2026-11-21

BRANCH = `build/first-working`
HEAD = `1a7b6b44` (+ later)

## Verdict

This autonomous session closed **R0a**, drove **R0b/Z-30 to DONE_UNREVIEWED**, and advanced **R0 Z-11** through registry, gate, probes, Settings, persistence, hosted URL preflight, and per-route budgets.

## Installer

`D:\zain-build\artifacts\Zain-0.1.6-x64.exe`  
SHA256 `4021CE1C2DAC68A1CF6689D2E10859DD57B60B8CCD5431871212A67C6FC1309E`

## Z-11 (IN_PROGRESS — substantial)

| Piece                           | State                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------- |
| Route registry + authorizeRoute | done                                                                          |
| Turn-start gate                 | done                                                                          |
| Local capability probes         | done                                                                          |
| Settings list + Probe           | done                                                                          |
| `<stateDir>/model-routes.json`  | done                                                                          |
| Hosted effective URL preflight  | done (`31d4d030`) — refuses nararouter / unauthorized remotes with zero fetch |
| Per-route token/time budgets    | done — `maxTokensPerSession` / `maxDurationMs`; gate refuses when exhausted   |

Still open: OpenCode local lane process-image binding, production `recordTokens` from turn completion, 20-fixture capability report, founder UI to edit allowlists/budgets.

## Z-30

**DONE_UNREVIEWED** — J01/J06/J18/J21 PASSED.

## Next

1. Z-11 local process-image binding + turn-completion budget accounting
2. R0 recovery / a11y
3. Founder review of DONE_UNREVIEWED gates

No publish without founder approval.
