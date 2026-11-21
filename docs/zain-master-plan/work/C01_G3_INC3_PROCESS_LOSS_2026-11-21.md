# C-01 Increment 3 — process-loss / kill -9 shape spike log (2026-11-21)

```text
TASK     = C-01
STATUS   = IN_PROGRESS (Inc3 library harness + go/no-go DRAFT — not full G3 / not DONE)
BRANCH   = build/first-working
DATE     = 2026-11-21
RULE     = Library-level process-loss is the accepted Inc3 proof if OS kill -9 of zain-core is too heavy.
```

## What this increment proves

| Claim                                               | How                                                                                  | Result         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------- |
| Durable `effect.dispatch` survives abrupt Core loss | Drop in-memory `EffectSpikeCore` after dispatch; reopen from `effect_receipts.jsonl` | **PASS** (det) |
| Open dispatch → `EFFECT_OUTCOME_UNKNOWN`            | `reconcile_after_process_loss` marks every open dispatch UNKNOWN                     | **PASS** (det) |
| S3 + S2 both covered                                | ACP `acp.fs.write` + Codex `codex.approval.exec_command` in one log                  | **PASS** (det) |
| No auto-continue / no invented CONFIRMED_*          | Only UNKNOWN reports for previously-open rows; already-reported stays CONFIRMED      | **PASS** (det) |

**Command**

```text
cargo test -p zain-core --test effect_spike_g3_inc1 --test effect_spike_g3_inc2 --test effect_spike_g3_inc3
```

(Or `scripts/c01-g3-inc3-process-loss.ps1`.)

## Harness shape (honest)

```text
propose (S3 and/or S2)
  → dispatch  (fsync receipt BEFORE return)
  → [SIMULATED PROCESS LOSS: drop Core; no report]
  → reopen from JSONL
  → reconcile_after_process_loss
  → EFFECT_OUTCOME_UNKNOWN for each open dispatch
```

This is the G3 acceptance **shape** (kill between dispatch and report → UNKNOWN) at the **library** boundary. It is **not** an OS `kill -9` of the packaged `zain-core` binary, not CoreBridge/Server spawn, and not live ACP/Codex adapter wiring.

## Go / no-go criteria (DRAFT — not founder-final)

| Criterion                                                                | DRAFT bar                                     | Inc3 observation                         |
| ------------------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------- |
| C1 Open dispatch after process loss is recoverable from durable receipts | Required                                      | **MET** (reopen restores open set)       |
| C2 Recovery concludes `EFFECT_OUTCOME_UNKNOWN` (never auto-continue)     | Required                                      | **MET** (`reconcile_after_process_loss`) |
| C3 Both G3 seams (S3 ACP write + S2 Codex exec approval) share the model | Required for thin spike                       | **MET** (Inc1+2+3)                       |
| C4 Dispatch receipt fsynced before release gate returns                  | Required (SEC-03 spike shape)                 | **MET** (Inc1 design + tests)            |
| C5 Live adapter path calls Core (ACP + Codex)                            | Required for **product** G3                   | **NOT MET**                              |
| C6 Packaged `zain-core` beside Server + CoreBridge fail-closed           | Required for **product** G3                   | **NOT MET** (F-10 / C-06)                |
| C7 OS `kill -9` of live `zain-core` process reproduces C1–C2             | Optional / deferred if library proof accepted | **NOT RUN** (Inc3 prefers library)       |
| C8 C-00 / F-13 disposition for full spike claim                          | Required for catalog full G3                  | **NOT MET**                              |

### DRAFT verdict (agent; **not founder-final**)

| Scope                                                                                            | DRAFT              | Rationale                                                        |
| ------------------------------------------------------------------------------------------------ | ------------------ | ---------------------------------------------------------------- |
| **Thin library G3 seam model** (propose→dispatch→report + process-loss → UNKNOWN for S2+S3)      | **CONDITIONAL GO** | Det harness green; receipts durable; UNKNOWN reconcile proven.   |
| **Product / catalog G3 spike DONE** (live seams, packaging, SEC-02/03 product, founder go/no-go) | **NO-GO**          | C5–C8 open; C-01 stays `IN_PROGRESS`; no DONE / DONE_UNREVIEWED. |

Founder may accept library CONDITIONAL GO as sufficient for the thin spike acceptance item, or require C7 (OS kill) / C5–C6 before any GO. Until founder signs, treat this as **DRAFT only**.

## Explicit non-claims

- C-01 not DONE / DONE_UNREVIEWED.
- SEC-02 / SEC-03 **product** not met (spike substitute only).
- No waiver of C-00 / F-10 / F-13 for full productization.
- T3 `EffectOutbox.reconcileAfterProcessLoss` remains a separate donor path (cancels; does not write Core UNKNOWN).

## Evidence paths

- `crates/core/src/effect_spike.rs` (`reconcile_after_process_loss`)
- `crates/core/tests/effect_spike_g3_inc3.rs`
- `docs/zain-master-plan/work/C01_INVENTORY_2026-11-21.md` (Inc3 section)
- `scripts/c01-g3-inc3-process-loss.ps1`
