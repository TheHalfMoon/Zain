#!/usr/bin/env python3
"""Permanent mutation regressions for tools/plan_graph.py (Astro round-2 + round-3 A3-01/A3-02).

Each case copies the planning package into a temporary directory (deleted afterwards), applies one mutation and runs
`plan_graph.main(["--check", "--root", tmp])`. Round-3 adversarial cases additionally run ordinary regeneration
(`plan_graph.main(["--root", tmp])`, without `--check`) and assert BOTH fail with the specific expected error text.

Usage: python -I tools/test_plan_graph_mutations.py   (exit 0 only if every case behaves as expected)
"""
from __future__ import annotations

import contextlib
import io
import re
import shutil
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import plan_graph  # noqa: E402

CAT, REG, REP = "14_TASK_CATALOG.md", "23_ACCEPTANCE_TEST_REGISTRY.md", "GENERATED_PLAN_REPORT.md"
REQ, MASTER = "13_REQUIREMENTS_REGISTER.md", "ZAIN_V3_MASTER_PLAN.md"
SUITE_ROW_RE = re.compile(r"^\|\s*V1-17\s*\|\s*CC-T01,\s*CC-T02,\s*CC-T03,\s*CC-T04\s*\|$", re.M)


def _row_matcher(key_or_prefix: str) -> re.Pattern[str] | None:
    m = re.fullmatch(r"\|\s*([^|]+?)\s*\|?\s*", key_or_prefix)
    if not m:
        return None
    return re.compile(rf"^\|\s*{re.escape(m.group(1))}\s*\|")


def row_edit(task: str, col: int, fn):
    pat = re.compile(rf"^\|\s*{re.escape(task)}\s*\|")

    def apply(text: str) -> str:
        out = []
        for line in text.split("\n"):
            if pat.match(line):
                f = [c.strip() for c in line.strip().strip("|").split("|")]
                if len(f) > max(col, 2):
                    f[col] = fn(f[col])
                    line = "| " + " | ".join(f) + " |"
            out.append(line)
        return "\n".join(out)
    return apply


def reg_edit(test: str, col: int, value: str):
    return row_edit(test, col, lambda _v: value)


def duplicate_row(prefix: str):
    pat = _row_matcher(prefix)

    def apply(text: str) -> str:
        lines = text.split("\n")
        for i, line in enumerate(lines):
            if pat.match(line) if pat else line.startswith(prefix):
                return "\n".join(lines[: i + 1] + [line] + lines[i + 1:])
        return text
    return apply


def insert_after(prefix: str, extra_line: str):
    pat = _row_matcher(prefix)

    def apply(text: str) -> str:
        lines = text.split("\n")
        for i, line in enumerate(lines):
            if pat.match(line) if pat else line.startswith(prefix):
                return "\n".join(lines[: i + 1] + [extra_line] + lines[i + 1:])
        return text
    return apply


def delete_row(prefix: str):
    pat = _row_matcher(prefix)
    if pat:
        return lambda text: "\n".join(l for l in text.split("\n") if not pat.match(l))
    return lambda text: "\n".join(l for l in text.split("\n") if not l.startswith(prefix))


def sub(pattern: str, repl: str):
    return lambda text: re.sub(pattern, repl, text, count=1, flags=re.M)


add = lambda extra: (lambda v: f"{v}; {extra}")
add_dep = lambda extra: (lambda v: extra if v in ("—", "") else f"{v}, {extra}")

CASES = [
    # Astro round 2 (validator-adversarial-results.json), all 18
    ("C20_add_W2b", CAT, row_edit("C-20", 5, add("W2b"))),
    ("Y08_add_BRW23", CAT, row_edit("Y-08", 5, add("BRW-AT-23"))),
    ("mandatory_depends_paid", CAT, row_edit("Q-01", 2, add_dep("F-19"))),
    ("negative_empty_guard", REG, reg_edit("T1", 4, "")),
    ("explicit_cycle", CAT, row_edit("Q-01", 2, add_dep("Q-05"))),
    ("unknown_known_family_test", CAT, row_edit("Q-01", 5, add("FWB-99"))),
    ("unknown_new_family_test", CAT, row_edit("Q-01", 5, add("SECURITY-99"))),
    ("unknown_dependency_range", CAT, row_edit("Q-01", 2, add_dep("Z-01..Z-03"))),
    ("duplicate_task", CAT, duplicate_row("| Q-01 |")),
    ("kind_typo_and_empty_guard", REG, lambda t: reg_edit("T1", 4, "")(reg_edit("T1", 1, "nge")(t))),
    ("R1_drop_inherited_R0", CAT, sub(r"(\|\s*R1\s*\|[^|]+\|\s*)R0 \+ ", r"\1")),
    ("reverse_test_range", CAT, row_edit("Q-01", 5, add("FWB-99..FWB-01"))),
    ("embedded_free_text_negative", CAT, row_edit("Q-01", 5, add("e2e: negative secret leak should fail"))),
    ("stale_generated_report", REP, sub(r"^\| R0a \| (\d+) \| [^|]+\|", r"| R0a | \1 | 999–999 |")),
    ("V1_17_add_actual_CC_T05_prereq", REG, row_edit("V1-17", 2, add_dep("V-04"))),
    ("R1_require_generic_revocation", CAT, row_edit("C-09", 5, add("PEM-GEN-01"))),
    ("duplicate_registry_id", REG, duplicate_row("| T1 |")),
    ("negative_delete_used_row", REG, delete_row("| ZCR-T18 |")),
    # additional fail-closed regressions (revision 4)
    ("dependency_range_reversed", CAT, row_edit("Q-01", 2, add_dep("B-07..B-01"))),
    ("release_member_removed_breaks_closure", CAT, sub(r"(\|\s*R1\s*\|[^|]+\|\s*R0 \+ tasks:\s*[^|]*?)C-09,\s*", r"\1")),
    ("suite_member_unregistered", REG, lambda t: SUITE_ROW_RE.sub("| V1-17 | CC-T01, CC-T02, CC-T03, CC-T04, CC-T99 |", t, count=1)),
    ("suite_cycle", REG, lambda t: SUITE_ROW_RE.sub(lambda m: m.group(0) + "\n| CC-T01 | V1-17 |", t, count=1)),
    ("negative_kind_uppercase", REG, reg_edit("T1", 1, "NEG")),
    ("estimate_unparseable", CAT, row_edit("Q-01", 6, lambda _v: "about a week")),
    ("drift_traceability", "15_TRACEABILITY_MATRIX.md", sub(r"REGISTERED = (\d+)", r"REGISTERED = 9\1")),
]

# Round-3 A3-01 & A3-02 adversarial cases: each MUST fail even during ordinary regeneration (not only --check)
# and MUST report every substring listed in expected_substrings.
ROUND3_ADVERSARIAL_CASES = [
    (
        "r3_malformed_task_row_columns",
        CAT,
        insert_after("| Q-00 |", "| Q-99 | broken |"),
        ["expected 9 columns"],
    ),
    (
        "r3_malformed_task_id",
        CAT,
        insert_after("| Q-00 |", "| BAD-ID | broken task | — | src | ac | det | 1 | T0 | PR-01 |"),
        ["invalid task id"],
    ),
    (
        "r3_task_row_no_leading_space",
        CAT,
        insert_after("| Q-00 |", "|Q-01|dup|—|src|ac|det|1|T2|PR-01|"),
        ["duplicate task id Q-01"],
    ),
    (
        "r3_missing_generated_end_marker",
        MASTER,
        delete_row("<!-- GENERATED:END release-table -->"),
        ["malformed or unpaired GENERATED markers"],
    ),
    (
        "r3_reversed_estimate",
        CAT,
        row_edit("Q-01", 6, lambda _v: "2–1"),
        ["reversed estimate"],
    ),
    (
        "r3_duplicate_requirement_row",
        REQ,
        duplicate_row("| PR-01 |"),
        ["duplicate requirement id PR-01"],
    ),
    (
        "r3_malformed_requirement_row",
        REQ,
        insert_after("| PR-01 |", "| PR-99 | incomplete row | M |"),
        ["expected 4 columns"],
    ),
    (
        "r3_invalid_requirement_phase",
        REQ,
        row_edit("PR-01", 3, lambda _v: "P99"),
        ["invalid phase"],
    ),
    (
        "r3_empty_suite",
        REG,
        lambda t: SUITE_ROW_RE.sub("| V1-17 | — |", t, count=1),
        ["empty suite"],
    ),
    (
        "r3_duplicate_suite",
        REG,
        lambda t: SUITE_ROW_RE.sub(lambda m: m.group(0) + "\n" + m.group(0), t, count=1),
        ["duplicate suite"],
    ),
    (
        "r3_malformed_registry_columns",
        REG,
        insert_after("| T1 |", "| T99 | neg | C-08 | P3 | guard | mutant | fixture | fail |"),
        ["expected 9 columns"],
    ),
    (
        "r3_release_expression_bypass",
        CAT,
        sub(r"^(\|\s*R0a\s*\|[^|]+\|\s*)[^|]+(\|)", r"\1tasks: Q-00 + bogus: X-99 \2"),
        ["unparseable release clause"],
    ),
    (
        "r3_duplicate_release_row",
        CAT,
        duplicate_row("| R0a "),
        ["duplicate release R0a"],
    ),
    (
        "r3_unknown_task_req_token",
        CAT,
        row_edit("Q-01", 8, lambda _v: "PR-999"),
        ["unknown requirement 'PR-999'"],
    ),
    (
        "r3_c28_dropped_from_exit_closure",
        CAT,
        lambda t: row_edit("X-01", 2, lambda v: v.replace("C-28, ", ""))(
            row_edit("C-22", 2, lambda v: v.replace(", C-28", ""))(t)
        ),
        ["exit task C-22", "release exit X-01", "C-28"],
    ),
    (
        "r3_cov08_v04_cycle_guarded",
        REG,
        row_edit("COV-08", 2, add_dep("V-04")),
        ["cycle:"],
    ),
    # IRP-1 Wave 2C-9 Round-1 hardening regressions
    (
        "r3_idlike_trailing_alpha_segment",
        CAT,
        row_edit("Q-00", 5, add("FWB-01-BAD")),
        ["unrecognized test id/family 'FWB-01-BAD'"],
    ),
    (
        "r3_double_trailing_pipe",
        CAT,
        sub(r"^(\|\s*Q-00\s*\|[^\n]*)\|$", r"\1||"),
        ["expected 9 columns, found 10"],
    ),
    (
        "r3_dropped_leading_pipe_test_row",
        REG,
        sub(r"^## Suite composition", "T99 | neg | C-08 | P3 | g | m | f | o | s |\n\n## Suite composition"),
        ["missing leading pipe"],
    ),
    (
        "r3_renamed_r0_release_breaks_ladder",
        CAT,
        lambda t: t.replace("| R0 ", "| R0x ").replace("R0 + tasks:", "R0x + tasks:"),
        ["missing required release(s): R0"],
    ),
    (
        "r3_deleted_suite_composition_section",
        REG,
        lambda t: t.split("## Suite composition", 1)[0].rstrip() + "\n",
        ["Suite composition section missing"],
    ),
    (
        "r3_mixed_coded_and_freetext_negative",
        CAT,
        row_edit("Q-01", 5, lambda _v: "FWB-01, negative test should fail"),
        ["free-text negative test"],
    ),
    (
        "r3_malformed_phase_heading_suffix",
        CAT,
        sub(r"^## P3 — ", "## P3X — "),
        ["unknown section heading"],
    ),
    (
        "r3_compound_must_priority_gap",
        REQ,
        insert_after("| PR-15 |", "| PR-99 | Orphan requirement | S / M | P2 |"),
        ["requirement PR-99 (M) has no task"],
    ),
]


def run(root: Path, check: bool = True) -> tuple[int, str]:
    buf = io.StringIO()
    argv = ["--root", str(root)] if not check else ["--check", "--root", str(root)]
    with contextlib.redirect_stdout(buf):
        code = plan_graph.main(argv)
    return code, buf.getvalue()


def main() -> int:
    failures = 0
    with tempfile.TemporaryDirectory(prefix="zain-plan-mut-") as tmp:
        base = Path(tmp) / "base"
        shutil.copytree(ROOT, base, ignore=shutil.ignore_patterns("research", "__pycache__", "*.pyc"))
        code, out = run(base, check=True)
        ok = code == 0
        failures += not ok
        print(f"{'PASS' if ok else 'FAIL'} baseline exit={code}")
        if not ok:
            print(out)
        for name, fname, fn in CASES:
            case = Path(tmp) / name
            shutil.copytree(base, case)
            target = case / fname
            before = target.read_text(encoding="utf-8")
            after = fn(before)
            if after == before:
                failures += 1
                print(f"FAIL {name}: mutation did not change {fname} (stale fixture)")
                shutil.rmtree(case)
                continue
            target.write_text(after, encoding="utf-8")
            code, out = run(case, check=True)
            ok = code == 1
            failures += not ok
            first = next((l for l in out.splitlines() if l.startswith("ERROR")), "no error reported")
            print(f"{'PASS' if ok else 'FAIL'} {name} exit={code} :: {first[:150]}")
            shutil.rmtree(case)
        for name, fname, fn, expected_substrings in ROUND3_ADVERSARIAL_CASES:
            case = Path(tmp) / name
            shutil.copytree(base, case)
            target = case / fname
            before = target.read_text(encoding="utf-8")
            after = fn(before)
            if after == before:
                failures += 1
                print(f"FAIL {name}: mutation did not change {fname} (stale fixture)")
                shutil.rmtree(case)
                continue
            target.write_text(after, encoding="utf-8")
            regen_code, regen_out = run(case, check=False)
            chk_code, chk_out = run(case, check=True)
            missing_subs = [
                sub_s
                for sub_s in expected_substrings
                if sub_s not in regen_out or sub_s not in chk_out
            ]
            ok = regen_code == 1 and chk_code == 1 and not missing_subs
            failures += not ok
            first = next((l for l in regen_out.splitlines() if l.startswith("ERROR")), "no error reported")
            detail = f"regen={regen_code} chk={chk_code}"
            if missing_subs:
                detail += f" missing={missing_subs}"
            print(f"{'PASS' if ok else 'FAIL'} {name} {detail} :: {first[:150]}")
            shutil.rmtree(case)
    total = 1 + len(CASES) + len(ROUND3_ADVERSARIAL_CASES)
    print(f"cases={total} failures={failures}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
