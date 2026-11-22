# C-01 go/no-go DRAFT — 2026-11-22

```text
TASK     = C-01
STATUS   = IN_PROGRESS (DRAFT agent verdict — not founder-final; not DONE)
HEAD     = see git log tip on build/first-working
```

## Criteria (updated)

| ID  | Criterion                                 | Bar                  | Observation 2026-11-22                                                                                                  |
| --- | ----------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| C1  | Open dispatch recoverable after Core loss | Required             | **MET** — library + OS kill reopen                                                                                      |
| C2  | Recovery → `EFFECT_OUTCOME_UNKNOWN`       | Required             | **MET** — library + OS kill reconcile                                                                                   |
| C3  | S2 + S3 share model                       | Required             | **MET** — Inc1–3 + mediation helpers                                                                                    |
| C4  | Dispatch fsynced before return            | Required             | **MET** — Inc1 design + tests                                                                                           |
| C5  | Live adapter path calls Core              | Required for product | **PARTIAL** — Codex exec/item-command/applyPatch/fileChange/permissions + Antigravity ACP write; other ACP flavors open |
| C6  | Packaged Core + fail-closed bridge        | Required for product | **PARTIAL** — F-10 packaging + Inc4 Health + Inc5 spike RPC; not full C-06 lifecycle                                    |
| C7  | OS kill of live Core                      | Optional / now run   | **MET** — Inc6 `--effect-spike` kill → UNKNOWN                                                                          |
| C8  | C-00 / F-13 disposition                   | Required             | **MET** — C-00 DONE_UNREVIEWED CONDITIONAL; F-13 DONE_UNREVIEWED                                                        |

## DRAFT verdict

| Scope                                        | DRAFT                                          | Rationale                                                                                        |
| -------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Thin library + RPC G3 seam (S2/S3 + UNKNOWN) | **CONDITIONAL GO**                             | Det + OS kill PASS                                                                               |
| Product G3 spike (catalog DONE)              | **CONDITIONAL GO leaning / still IN_PROGRESS** | Major Codex S2 surfaces + Antigravity S3 wired; other ACP flavors + C-06 + founder sign-off open |
| Release / security acceptance                | **NO-GO**                                      | T2 independent review absent; FG-04 NO-GO; A1 blocked                                            |

**Agent recommendation:** keep C-01 `IN_PROGRESS` until non-Antigravity ACP write hosts are mediated or explicitly scoped out of the thin spike; then founder may accept `DONE_UNREVIEWED` CONDITIONAL.
