# F-13 — engineering review (seam walkthrough) 2026-11-22

```text
TASK     = F-13
STATUS   = DONE_UNREVIEWED (unchanged — agent engineering review ≠ independent review)
BRANCH   = build/first-working
SOURCE   = work/F13_SEAM_WALKTHROUGH_2026-11-21.md
```

## Review rule

Confirm the walkthrough’s mediation claims match the tree. Do **not** treat host existence as Core enforcement. Do **not** mark `DONE`.

## Seam matrix (re-verified posture)

| Seam      | Host (walkthrough)                                         | Current authority                    | Core mediation                 | Required next contract       |
| --------- | ---------------------------------------------------------- | ------------------------------------ | ------------------------------ | ---------------------------- |
| **S1**    | Runtime policy / mode clamp hosts                          | Local `RuntimeMode` / sandbox policy | **ABSENT**                     | C-07 after CoreBridge (C-06) |
| **S2**    | `CodexAdapterV2` approval handlers; RuntimeRequest respond | Human/UI / local respond             | **ABSENT** (Inc2 library only) | C-01 wire → C-09             |
| **S3**    | ACP `clientPolicy` + `writeTextFile` PEP                   | Local FS + policy disposition        | **ABSENT** (Inc1 library only) | C-01 wire → C-08 + H-08      |
| **S4a/b** | Effect outbox / process-loss reconcile                     | Marks cancelled; not Core UNKNOWN    | **ABSENT** / PARTIAL donor     | C-10 / C-26                  |
| **S5**    | Plan Mode / review write paths                             | Local                                | **ABSENT**                     | C-11 class                   |
| **S6**    | MCP access hosts                                           | Local allowlists                     | **ABSENT**                     | C-12                         |
| **S7**    | Git destructive ops                                        | Local VCS driver                     | **ABSENT**                     | C-12                         |
| **S8**    | Terminals / ConPTY hosts                                   | Local PTY                            | **ABSENT**                     | C-12 + C-25                  |

## Search posture (unchanged)

Under `apps/server/src` and provider packages: **no** product `CoreBridge`, `effect.propose`, or live receipt wire from adapters. C-01 `EffectSpikeCore` remains library substrate.

## Verdict

- F-13 learning-budget deliverable (S1–S8 anchors + honesty that mediation is ABSENT) remains **MET** as documentation.
- **Core mediation ABSENT across all eight seams** — preserved; do not regress this honesty in status ledgers.
- Status stays **`DONE_UNREVIEWED`**.

## Failure modes to preserve in C-01+

When mediation is added, mandatory fail-closed: Core missing/down, IPC drop, bad protocol version, unauthorized op, expired/replayed grant, cancel mid-flight, crash after exec before receipt, unsafe path, interrupted persistence.
