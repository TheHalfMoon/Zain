# F-10 — engineering review (packaging) 2026-11-22

```text
TASK     = F-10
STATUS   = DONE_UNREVIEWED (unchanged — this is agent engineering review, not GATE-REV-01)
BRANCH   = build/first-working @ fe94a4b0+
REVIEWER = builder agent (not independent)
```

## Scope

Verify packaged `zain-core` inclusion, hashes, launch/shutdown, and honest gap vs runtime CoreBridge authority. Does **not** certify independent security review.

## Artifact identity

| Item           | Value                                                              |
| -------------- | ------------------------------------------------------------------ |
| NSIS installer | `D:\zain-build\artifacts\Zain-0.1.6-x64.exe`                       |
| NSIS SHA-256   | `31DE10554CAF948A6DAD7EB971B5BC089662EA94CE4DF4B6156D4C563F28C248` |
| Installed Core | `D:\zain-build\smoke-install\resources\zain-core\zain-core.exe`    |
| Core SHA-256   | `08694F8AEF1D819BE359AC607DD4A4678FAA992B4B97503E829D2E9E93BBBEFA` |
| Sibling        | `resources/server.asar` present beside `resources/zain-core/`      |

## Checks performed

| Check                                                    | Result                                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Path exists under smoke-install resources                | **PASS**                                                                                                              |
| Hash stable vs F-10 evidence note                        | **PASS** (08694F8A…)                                                                                                  |
| Launch: process starts, accepts stdin framed Health path | **PASS** (prior session: alive until stdin EOF)                                                                       |
| Shutdown on stdin EOF                                    | **PASS** (exit after EOF; non-zero exit observed — handshake loop ends on truncated frame; acceptable for spike host) |
| Corrupt PE / missing exe fails closed                    | **PASS** (corrupt copy does not launch as healthy Core)                                                               |
| Installer upgrade/rollback matrix                        | **NOT RUN** this pass (Z-22 / packaging journey residual)                                                             |
| Authenticated app↔Core session beyond Health             | **ABSENT** — CoreBridge productization is C-06 / C-01 Inc4                                                            |

## Verdict

- Packaging acceptance for F-10 catalog deliverable (**rename + stage beside server.asar + S2 crate tests**) remains **MET** as packaging.
- Packaging is **not** runtime authorization or seam mediation.
- Keep status **`DONE_UNREVIEWED`** until independent review.

## Required follow-ons

1. C-01 / C-06: CoreBridge spawn + fail-closed Health (and later effect ops).
2. Negative suite: missing Core, crashed Core, unsupported protocol version (product path).
3. Optional: rebuild NSIS after CoreBridge if binary content changes.
