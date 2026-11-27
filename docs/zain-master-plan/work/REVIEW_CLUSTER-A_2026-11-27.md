# IRP-1 Engineering Review — Cluster A (`Z-03, Z-04, Z-05, Z-07, Z-08`)

```text
DATE     = 2026-11-27
CLUSTER  = A (Z-03, Z-04, Z-05, Z-07, Z-08; Z-06 SUPERSEDED by DEC-18)
BRANCH   = build/first-working
HEAD     = d90fcd6c
```

Panel: `deterministic-rules=zmp.py check (errors=0), plan_graph.py --check (errors=0), test_zmp_mutations.py (exit 1 at Case 19), test_plan_graph_mutations.py (2/26 failed); correctness=research(3421a843-8486-42e5-a039-f83c94f4239a); parsimony=research(3421a843-8486-42e5-a039-f83c94f4239a); product=research(3421a843-8486-42e5-a039-f83c94f4239a); security=research(3421a843-8486-42e5-a039-f83c94f4239a)`

Data-path disclosure: OCR CLI = local deterministic file selection/rules; review inference = host-agent subagent model (remote provider), applied to public-repository content only; no secrets in diff (scan run).

---

## 1. Per-Task Verdict Summary

| Task   | Initial Status    | Verdict                              | Findings & Disposition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Final Status      |
| ------ | ----------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `Z-03` | `DONE_UNREVIEWED` | `PASS`                               | `0` must-fixes. All refs, `4,186` comments, `S1–S8`, `P1–P7`, and `DEC-16` noreply identity (`7c2b4569`) verified; minor `_work/z03_scan.py` path citation and CLI command omission noted as `[SHOULD-FIX]`; `P7` profile email remains founder residual.                                                                                                                                                                                                                                              | `DONE`            |
| `Z-04` | `DONE_UNREVIEWED` | `PASS`                               | `0` must-fixes. Manifest `f3cb77f`, `34/34` archive tag SHAs, `348` deletions, `12` closed PRs (`185` merged / `147` closed / `0` open), and `#342`/`#73` salvage notes (`21 §3–§4`) verified; copying `#342` rules to V3 `09 §3` before `B7`/`B8` and `21` H1 `, proposal` wording noted as `[SHOULD-FIX]`.                                                                                                                                                                                           | `DONE`            |
| `Z-05` | `DONE_UNREVIEWED` | `FAIL`                               | `2` must-fixes: `tools/test_zmp_mutations.py` crashes at Case 19 (`AssertionError: '\| Z-06, every T2 gate \|' not in 13-RISKS-AND-OPEN-DECISIONS.md` after `DEC-18` padding), also fails Case 20 (`13 §2` header padding) & Case 28 (`E-DONE-BEFORE-DEPS` against `Z-07`/`Z-08`), falsifying `15-VALIDATION-EVIDENCE.md §2` (`35/35`). `zmp.py check` (`errors=0`) and `plan_graph.py --check` (`errors=0`) pass; `test_plan_graph_mutations.py` fails `2/26`. Kept `DONE_UNREVIEWED` for next phase. | `DONE_UNREVIEWED` |
| `Z-07` | `DONE_UNREVIEWED` | `FAIL`                               | `5` must-fixes: (1) missing `D:` largest-directories report; (2) missing Q-01 start `Get-PSDrive`/RAM output & unverifiable `90.7 GB` (`2026-11-21T02:57Z`) raw output; (3) Q-04 started at `3.99 GB` free RAM (`Q04_BUILD_START_2026-11-21.md:12`) below `>= 6 GB` without `RESOURCE_BLOCKED`; (4) missing Q-04 peak disk/RAM measurement & `20 §4` provisional replacement; (5) stale `09 §1` / `20 §4` / `GATE-RES-01` values (live `D:` `16.94 GiB` / `1.65 GB` RAM). Kept `DONE_UNREVIEWED`.      | `DONE_UNREVIEWED` |
| `Z-08` | `DONE_UNREVIEWED` | `PASS` (subordinate to `Z-07` block) | `0` must-fixes on `Z-08` pins/SHAs (`node v26.12.1`, `pnpm 12.14.0`, `rust-toolchain.toml` `1.97.1`, `z08_build_shell.ps1` vs global `v24.19.0`/`9.12.0`). Wait-blocked from `DONE` promotion because prerequisite `Z-07` failed (`E-DONE-BEFORE-DEPS`, `GATE-TOOL-01`). Also `node_modules\npm` missing from `D:\zain-build\tools` extracted Node dir (`npm --version` fails in build shell). Kept `DONE_UNREVIEWED`.                                                                                 | `DONE_UNREVIEWED` |

---

## 2. Detailed Findings Kept Open (For Next Phase)

- **`Z-05` (`[MUST-FIX]`):**
  1. Repair `docs/zain-master-plan/tools/test_zmp_mutations.py` Cases 19, 20, and 28 (and check `specs/008-wepld-v3-unified-replan/tools/test_plan_graph_mutations.py` 2/26 failures) so `test_zmp_mutations.py` passes all `35` cases cleanly (`15-VALIDATION-EVIDENCE.md §2–§3` refresh + `GATE-PLAN-01..03`).
- **`Z-07` / `Z-08` (`[MUST-FIX]` / `[SHOULD-FIX]`):**
  1. Generate a read-only `D:` largest-directories report (`Z-07`), measure `Q-04` build peak disk/RAM to replace `20-R0A-ADMISSION-RECORD.md §4`'s provisional threshold, reconcile the `>= 6 GB` RAM threshold vs `3.99 GB` `Q-04` reality cleanly, and restore `D:` free space `>= 30 GB` before `Q-04`/`GATE-RES-01` closure.
  2. Re-extract or document missing `node_modules\npm` in `D:\zain-build\tools\node-v26.12.1-win-x64` (`Z-08` `[SHOULD-FIX]`), and promote `Z-08` only after `Z-07` closes.
