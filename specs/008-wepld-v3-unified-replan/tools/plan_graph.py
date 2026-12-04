#!/usr/bin/env python3
"""Deterministic, fail-closed validator and generator for the Zain V3 planning package (revision 4).

Authoritative inputs:
  14_TASK_CATALOG.md             tasks, dependencies, estimates, tests, release membership (§16)
  23_ACCEPTANCE_TEST_REGISTRY.md registered tests (prerequisites, phase, kind, guard/mutant/fixture/failure) and
                                 suite composition (nested suites)
  13_REQUIREMENTS_REGISTER.md    requirements

Generated outputs (written without --check; compared byte-for-byte with --check):
  GENERATED_PLAN_REPORT.md, 15_TRACEABILITY_MATRIX.md, and the GENERATED block in ZAIN_V3_MASTER_PLAN.md

Usage: python -I tools/plan_graph.py [--check] [--root DIR]
Fail-closed rules (Astro round 2+3, A2-05/A2-06/A3-01/A3-02): strict section-specific table schemas,
unknown test families, unknown/missing/reversed range members, duplicate task/test/suite/requirement/release ids,
empty suites, unknown test kinds, incomplete negative specifications, free-text negative tests,
nested-suite prerequisites, malformed/unpaired GENERATED markers, nonfinite/reversed estimates,
structured release/requirement expression validation, exit-prerequisite closure, release sets closed under
effective dependencies, cumulative releases, no dependencies on the optional paid track, and output drift.
This checks planning consistency only; it is not semantic verification and does not run the product.
"""
from __future__ import annotations

import math
import re
import sys
from pathlib import Path

DEFAULT_ROOT = Path(__file__).resolve().parent.parent
PHASES = ["P−1′", "PF", "P0", "P1", "P2-N", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9", "P10", "PD"]
PIDX = {p: i for i, p in enumerate(PHASES)}
HEADINGS = {"## P−1′": "P−1′", "## PF": "PF", "## P0": "P0", "## P1 ": "P1", "## P2-N": "P2-N", "## P2 ": "P2",
            "## P3": "P3", "## P4": "P4", "## P5": "P5", "## P6": "P6", "## P7": "P7", "## P8": "P8",
            "## P9": "P9", "## P10": "P10", "## PD": "PD"}
TASK_ID = re.compile(r"^[A-Z]-\d{2}$")
REQ_ID = re.compile(r"^(?:PR|SEC|NF|GOV)-\d+b?$")
CLAUDE_REQ_ID = re.compile(r"^CL-V1-(?:0[1-9]|1[0-8])$")
PRI_CLAUSE = r"[MSC](?:→[MSC])?(?:\s*\([^)]+\))?"
REQ_PRI_RE = re.compile(rf"^{PRI_CLAUSE}(?:\s*/\s*{PRI_CLAUSE})*$")
REL_ID = re.compile(r"^R\d[a-z]?$")
SEP_CELL = re.compile(r"^:?-{2,}:?$")
KINDS = {"pos", "neg", "rec", "bench", "spike", "qual"}
TEST_FAMILIES = [
    r"BRW-AT-\d{2}", r"BRW-[A-Z]\d{2}", r"ZCR-T\d{2}", r"ZCR-Q\d{2}", r"ES-AT-\d{2}", r"DG-N\d{2}", r"DG-B\d",
    r"DG-P\d{2}", r"CC-T\d{2}", r"V1-\d{2}", r"AT-\d{2}", r"T\d{1,2}b?", r"R\d{1,2}", r"W\d+b?", r"B\d{1,2}",
    r"N\d{1,2}", r"D\d", r"E\d", r"COV-\d{2}", r"PEM-[A-Z]{2,5}-\d{2}", r"REC-\d{2}", r"PH-\d{2}", r"APR-\d{2}",
    r"LED-\d{2}", r"GV-\d{2}", r"FG-\d{2}", r"DM-\d{2}", r"TERM-\d{2}", r"A11Y-\d{2}", r"PROV-\d{2}", r"POL-\d{2}",
    r"EFF-\d{2}", r"FWB-\d{2}", r"SBX-\d{2}", r"RMT-\d{2}", r"EDIT-\d{2}", r"DBG-\d{2}", r"EGR-\d{2}", r"INBOX-\d{2}",
    r"CI-\d{2}", r"SRC-\d{2}", r"ID-\d{2}", r"PROTO-\d{2}", r"UI-\d{2}", r"SEC12-\d{2}", r"OPID-\d{2}", r"FSG-\d{2}",
    r"LIC-\d{2}", r"PKG-\d{2}", r"CLM-\d{2}",
]
FAMILY = "|".join(f"(?:{f})" for f in TEST_FAMILIES)
TOKEN_RE = re.compile(r"(?<![A-Za-z0-9-])(" + FAMILY + r")(?:\s*(?:\.\.|–)\s*(" + FAMILY + r"|\d+))?(?![A-Za-z0-9-])")
# Anything that looks like a coded identifier (uppercase letters + digits) but is not a known family fails closed.
IDLIKE_RE = re.compile(
    r"(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)[A-Z][A-Z0-9]*(?:-[A-Za-z0-9]+)*(?![A-Za-z0-9_-])"
)
NEG_WORDS = re.compile(r"\bneg(?:ative)?\b|should fail|must fail|must be (?:rejected|denied|refused)", re.I)

TASK_HEADER = ["ID", "Task", "Deps", "Source / files", "Acceptance criteria", "Tests", "Est", "Tier", "Reqs"]
CONTINGENCY_HEADER = ["Trigger", "Contingency"]
RELEASE_HEADER = ["Release", "Name", "Definition"]
REG_HEADER = ["Test", "Kind", "Prerequisites", "Phase", "Guard", "Mutant", "Fixture", "Observable failure", "Source"]
SUITE_HEADER = ["Suite", "Includes"]
REQ_HEADER = ["ID", "Requirement", "Pri", "Phase"]
REQUIRED_RELEASES = ["R0a", "R0b", "R0", "R1", "R2", "R3", "R4", "R5", "R6", "R7"]

PHASE_EXITS = [
    ("C-22", "P3", "R1"),
    ("C-27", "P3", "R2"),
    ("M-07", "P4", "R2"),
    ("V-08", "P5", "R2"),
    ("D-08", "P7", "R4"),
]
BEGIN_MARKER = "<!-- GENERATED:BEGIN release-table (tools/plan_graph.py) -->"
END_MARKER = "<!-- GENERATED:END release-table -->"


def split_id(tok: str):
    m = re.match(r"^(.*?)(\d+)(b?)$", tok)
    return (m.group(1), int(m.group(2)), len(m.group(2)), m.group(3)) if m else None


def expand(start: str, end: str | None, errors: list[str], where: str) -> list[str]:
    if not end:
        return [start]
    a, b = split_id(start), split_id(end if not end.isdigit() else split_id(start)[0] + end)
    if not a or not b or a[3] or b[3] or (not end.isdigit() and a[0] != b[0]):
        errors.append(f"{where}: invalid test range {start}..{end}")
        return [start]
    if b[1] < a[1]:
        errors.append(f"{where}: reversed test range {start}..{end}")
        return [start]
    return [f"{a[0]}{n:0{a[2]}d}" for n in range(a[1], b[1] + 1)]


def test_tokens(text: str, errors: list[str] | None = None, where: str = "") -> list[str]:
    errs = errors if errors is not None else []
    out: list[str] = []
    for m in TOKEN_RE.finditer(text):
        out.extend(expand(m.group(1), m.group(2), errs, where))
    return out


def unknown_ids(text: str) -> list[str]:
    rest = TOKEN_RE.sub(" ", text)
    return IDLIKE_RE.findall(rest)


def parse_est(s: str):
    s = s.strip()
    if s == "MEASURE":
        return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)(?:–(\d+(?:\.\d+)?))?", s)
    if not m:
        raise ValueError(f"unparseable estimate {s!r}")
    lo = float(m.group(1))
    hi = float(m.group(2)) if m.group(2) else lo
    if not math.isfinite(lo) or not math.isfinite(hi):
        raise ValueError(f"non-finite estimate {s!r}")
    if hi < lo:
        raise ValueError(f"reversed estimate {s!r}")
    return lo, hi


class Plan:
    def __init__(self, root: Path):
        self.root = root
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def read(self, name: str) -> str:
        return (self.root / name).read_text(encoding="utf-8")

    def iter_table_events(self, doc: str, text: str):
        """Yield ('section', lineno, line), ('sub', lineno, line), or ('row', lineno, cells, is_sep, raw_line)."""
        in_fence = False
        table_open = False
        for lineno, line in enumerate(text.splitlines(), 1):
            if line.strip().startswith("```"):
                in_fence = not in_fence
                table_open = False
                continue
            if in_fence:
                continue
            if line.startswith("## "):
                table_open = False
                yield ("section", lineno, line)
                continue
            if line.startswith("### "):
                table_open = False
                yield ("sub", lineno, line)
                continue
            if not line.strip():
                table_open = False
                continue
            stripped = line.lstrip()
            if stripped.startswith("|"):
                if not line.startswith("|"):
                    self.errors.append(f"{doc}:{lineno}: leading whitespace before table row: {line!r}")
                if not line.rstrip().endswith("|"):
                    self.errors.append(f"{doc}:{lineno}: malformed table row (missing trailing pipe): {line!r}")
                if "\\|" in line:
                    self.errors.append(f"{doc}:{lineno}: escaped pipe unsupported in strict table: {line!r}")
                s = line.strip()
                inner = s[1:-1] if len(s) >= 2 and s.startswith("|") and s.endswith("|") else s
                cells = [c.strip() for c in inner.split("|")]
                is_sep = bool(cells) and all(SEP_CELL.fullmatch(c) for c in cells)
                table_open = True
                yield ("row", lineno, cells, is_sep, line)
            elif table_open:
                self.errors.append(f"{doc}:{lineno}: non-table line inside open table: {line!r}")
                table_open = False
            elif "|" in re.sub(r"`[^`]*`", "", line):
                self.errors.append(f"{doc}:{lineno}: table row missing leading pipe: {line!r}")
        if in_fence:
            self.errors.append(f"{doc}: unclosed code fence")

    def _expect_header(self, doc: str, lineno: int, cells: list[str], expected: list[str], state: dict) -> bool:
        if state["stage"] == "need_header":
            if cells != expected:
                if len(cells) != len(expected):
                    self.errors.append(
                        f"{doc}:{lineno}: expected {len(expected)} columns (header {expected!r}), found {len(cells)}"
                    )
                else:
                    self.errors.append(f"{doc}:{lineno}: unexpected table header {cells!r} (expected {expected!r})")
                state["stage"] = "bad"
            else:
                state["stage"] = "need_sep"
            return True
        if state["stage"] == "need_sep":
            if len(cells) != len(expected) or not all(SEP_CELL.fullmatch(c) for c in cells):
                self.errors.append(f"{doc}:{lineno}: expected {len(expected)}-column separator row, found {cells!r}")
            state["stage"] = "body"
            return True
        return False

    # ---------------- tasks ----------------
    def load_tasks(self):
        text = self.read("14_TASK_CATALOG.md")
        self.catalog = text
        tasks: dict[str, dict] = {}
        sec_kind: str | None = None
        phase: str | None = None
        table_state = {"stage": "need_header"}
        seen_contingencies = False
        for ev in self.iter_table_events("14", text):
            kind = ev[0]
            if kind == "section":
                _, lineno, line = ev
                sec_kind = None
                phase = None
                table_state = {"stage": "need_header"}
                m_ph = re.match(r"^##\s+(P−1′|PF|P2-N|P10|PD|P\d+)(?=\s|$)", line)
                if m_ph and m_ph.group(1) in PIDX:
                    sec_kind = "phase_tasks"
                    phase = m_ph.group(1)
                elif sec_kind is None:
                    if line.startswith("## Product components"):
                        sec_kind = "component_tasks"
                    elif line.startswith("## §13–§14"):
                        sec_kind = "totals"
                    elif line.startswith("## §15 Risk contingencies"):
                        sec_kind = "contingencies"
                    elif line.startswith("## §16 Release membership"):
                        sec_kind = "releases"
                    else:
                        self.errors.append(f"14:{lineno}: unknown section heading {line!r}")
                continue
            if kind == "sub":
                _, lineno, line = ev
                table_state = {"stage": "need_header"}
                if sec_kind != "component_tasks":
                    self.errors.append(f"14:{lineno}: unexpected subheading outside component tasks: {line!r}")
                continue

            _, lineno, f, is_sep, _ = ev
            if sec_kind is None:
                self.errors.append(f"14:{lineno}: unexpected table row outside any section")
                continue
            if sec_kind == "totals":
                self.errors.append(f"14:{lineno}: unexpected table row inside §13–§14 totals section")
                continue
            if sec_kind == "releases":
                # Validated strictly by load_releases().
                continue
            if sec_kind == "contingencies":
                if self._expect_header("14", lineno, f, CONTINGENCY_HEADER, table_state):
                    continue
                if is_sep or f == CONTINGENCY_HEADER:
                    self.errors.append(f"14:{lineno}: unexpected separator/header inside §15 table")
                    continue
                if len(f) != len(CONTINGENCY_HEADER):
                    self.errors.append(f"14:{lineno}: §15 contingency row expected 2 columns, found {len(f)}")
                    continue
                if not f[0] or not f[1]:
                    self.errors.append(f"14:{lineno}: §15 contingency row has empty cell")
                seen_contingencies = True
                continue

            # sec_kind in ("phase_tasks", "component_tasks")
            if self._expect_header("14", lineno, f, TASK_HEADER, table_state):
                continue
            if is_sep or f == TASK_HEADER:
                self.errors.append(f"14:{lineno}: unexpected separator/header row in task table")
                continue
            if len(f) != 9:
                self.errors.append(f"14:{lineno}: task row {f[0]!r}: expected 9 columns, found {len(f)}")
                continue
            tid = f[0]
            if not TASK_ID.fullmatch(tid):
                self.errors.append(f"14:{lineno}: invalid task id {tid!r}")
                continue
            if tid in tasks:
                self.errors.append(f"duplicate task id {tid}")
                continue
            for col_idx, col_name in ((1, "Task"), (2, "Deps"), (3, "Source / files"),
                                      (4, "Acceptance criteria"), (5, "Tests"), (6, "Est"), (7, "Tier"), (8, "Reqs")):
                if not f[col_idx]:
                    self.errors.append(f"task {tid}: empty {col_name} cell")
            if f[1].startswith("["):
                tag = re.match(r"^\[([^\]]+)\]\s+\S", f[1])
                if not tag:
                    self.errors.append(f"task {tid}: malformed phase tag in title {f[1]!r}")
                    ph = "PD"
                else:
                    ph = tag.group(1)
            else:
                ph = phase
            if ph not in PIDX:
                self.errors.append(f"task {tid}: unknown or missing phase {ph!r}")
                ph = "PD"
            try:
                est = parse_est(f[6])
            except ValueError as exc:
                self.errors.append(f"task {tid}: {exc}")
                est = (0.0, 0.0)
            if f[7] not in {"T0", "T1", "T2"}:
                self.errors.append(f"task {tid}: unknown tier {f[7]!r}")
            tasks[tid] = {"id": tid, "title": re.sub(r"^\[[^\]]+\]\s*", "", f[1]), "deps_raw": f[2], "tests": f[5],
                          "est": est, "tier": f[7], "reqs": f[8], "phase": ph,
                          "superseded": f[1].startswith("SUPERSEDED")}
        if not tasks:
            self.errors.append("14: no tasks parsed")
        if not seen_contingencies:
            self.errors.append("14: §15 Risk contingencies missing or empty")
        self.tasks = tasks
        self.live = {t for t, v in tasks.items() if not v["superseded"]}

    def expand_deps(self, t: str) -> set[str]:
        raw = self.tasks[t]["deps_raw"]
        deps: set[str] = set()
        if raw == "—":
            return deps
        if raw == "":
            self.errors.append(f"{t}: empty Deps cell")
            return deps
        for part in [p.strip() for p in raw.split(",")]:
            if not part:
                self.errors.append(f"{t}: empty dependency item in {raw!r}")
                continue
            m_all = re.fullmatch(r"all (P[\w−′-]+)", part)
            m_rng = re.fullmatch(r"([A-Z])-(\d{2})\.\.(?:([A-Z])-)?(\d{2})", part)
            if m_all:
                if m_all.group(1) not in PIDX:
                    self.errors.append(f"{t}: unknown phase in dependency {part!r}")
                deps |= {x for x in self.live if self.tasks[x]["phase"] == m_all.group(1) and x != t}
            elif m_rng:
                letter, a, b = m_rng.group(1), int(m_rng.group(2)), int(m_rng.group(4))
                if m_rng.group(3) and m_rng.group(3) != letter:
                    self.errors.append(f"{t}: dependency range mixes prefixes {part!r}")
                if b < a:
                    self.errors.append(f"{t}: reversed dependency range {part!r}")
                for n in range(a, b + 1):
                    tid = f"{letter}-{n:02d}"
                    if tid not in self.tasks:
                        self.errors.append(f"{t}: dependency range {part!r} member {tid} does not exist")
                    deps.add(tid)
            elif TASK_ID.fullmatch(part):
                deps.add(part)
            else:
                self.errors.append(f"{t}: unparseable dependency token {part!r}")
        for d in sorted(deps):
            if d not in self.tasks:
                self.errors.append(f"{t}: dependency {d} does not exist")
            elif self.tasks[d]["superseded"]:
                self.errors.append(f"{t}: depends on superseded task {d}")
        return {d for d in deps if d in self.live}

    # ---------------- registry ----------------
    def load_registry(self):
        text = self.read("23_ACCEPTANCE_TEST_REGISTRY.md")
        reg: dict[str, dict] = {}
        suites: dict[str, list[str]] = {}
        sec_kind: str | None = None
        found_suites_section = False
        table_state = {"stage": "need_header"}
        for ev in self.iter_table_events("23", text):
            kind = ev[0]
            if kind == "section":
                _, lineno, line = ev
                table_state = {"stage": "need_header"}
                if line.startswith("## Suite composition"):
                    sec_kind = "suites"
                    found_suites_section = True
                elif re.match(r"^##\s+\d+\.\s+\S", line):
                    sec_kind = "tests"
                else:
                    sec_kind = None
                    self.errors.append(f"23:{lineno}: unknown section heading {line!r}")
                continue
            if kind == "sub":
                _, lineno, line = ev
                self.errors.append(f"23:{lineno}: unexpected subheading {line!r}")
                continue

            _, lineno, f, is_sep, _ = ev
            if sec_kind is None:
                self.errors.append(f"23:{lineno}: unexpected table row outside any section")
                continue

            if sec_kind == "suites":
                if self._expect_header("registry", lineno, f, SUITE_HEADER, table_state):
                    continue
                if is_sep or f == SUITE_HEADER:
                    self.errors.append(f"suite:{lineno}: unexpected separator/header row")
                    continue
                if len(f) != 2:
                    self.errors.append(f"suite:{lineno}: expected 2 columns, found {len(f)} ({f[0]!r})")
                    continue
                sids = test_tokens(f[0], self.errors, "suite")
                rest_suite = re.sub(r"[\s,]+", "", TOKEN_RE.sub("", f[0]))
                if not sids or unknown_ids(f[0]) or rest_suite:
                    self.errors.append(f"suite:{lineno}: invalid suite id {f[0]!r}")
                    continue
                for sid in sids:
                    if sid in suites:
                        self.errors.append(f"suite {sid}: duplicate suite definition")
                        continue
                    members = test_tokens(f[1], self.errors, f"suite {sid}")
                    rest_inc = re.sub(r"[\s,]+", "", TOKEN_RE.sub("", f[1]))
                    if not members:
                        self.errors.append(f"suite {sid}: empty suite definition {f[1]!r}")
                    if unknown_ids(f[1]) or rest_inc:
                        self.errors.append(f"suite {sid}: invalid member expression {f[1]!r}")
                    if len(members) != len(set(members)):
                        self.errors.append(f"suite {sid}: duplicate member in {f[1]!r}")
                    suites[sid] = members
                continue

            # sec_kind == "tests"
            if self._expect_header("registry", lineno, f, REG_HEADER, table_state):
                continue
            if is_sep or f == REG_HEADER:
                self.errors.append(f"registry:{lineno}: unexpected separator/header row")
                continue
            if len(f) != 9:
                self.errors.append(f"registry:{lineno}: expected 9 columns, found {len(f)} ({f[0]!r})")
                continue
            ids = test_tokens(f[0], self.errors, "registry")
            rest_id = re.sub(r"[\s,]+", "", TOKEN_RE.sub("", f[0]))
            if not ids or unknown_ids(f[0]) or rest_id:
                self.errors.append(f"registry: unrecognized test id/family {f[0]!r}")
                continue
            if f[1] not in KINDS:
                self.errors.append(f"registry {f[0]}: invalid kind {f[1]!r} (allowed: {sorted(KINDS)})")
            if f[3] not in PIDX:
                self.errors.append(f"registry {f[0]}: invalid phase {f[3]!r}")
            raw_prereqs = [p.strip() for p in f[2].split(",")]
            if not f[2] or f[2] == "—":
                self.errors.append(f"registry {f[0]}: missing prerequisites")
                prereqs: list[str] = []
            else:
                prereqs = []
                for p in raw_prereqs:
                    if not p or not TASK_ID.fullmatch(p):
                        self.errors.append(f"registry {f[0]}: invalid prerequisite token {p!r}")
                    else:
                        prereqs.append(p)
                if len(prereqs) != len(set(prereqs)):
                    self.errors.append(f"registry {f[0]}: duplicate prerequisite in {f[2]!r}")
            for col_idx, col_name in ((4, "Guard"), (5, "Mutant"), (6, "Fixture"), (7, "Observable failure"), (8, "Source")):
                if not f[col_idx]:
                    self.errors.append(f"registry {f[0]}: empty {col_name} cell")
            for tid in ids:
                if tid in reg:
                    self.errors.append(f"registry: duplicate test id {tid}")
                reg[tid] = {"kind": f[1], "prereqs": prereqs, "phase": f[3], "guard": f[4], "mutant": f[5],
                            "fixture": f[6], "failure": f[7], "source": f[8]}

        if not reg:
            self.errors.append("registry: no tests registered")
        if not found_suites_section:
            self.errors.append("23: Suite composition section missing")
        elif not suites:
            self.errors.append("23: Suite composition contains no suites")
        for tid, r in reg.items():
            if r["kind"] == "neg" or NEG_WORDS.search(r["kind"]):
                for k in ("guard", "mutant", "fixture", "failure"):
                    if not r[k] or r[k] == "—":
                        self.errors.append(f"registry {tid}: negative test lacks {k}")
            for p in r["prereqs"]:
                if p not in self.live:
                    self.errors.append(f"registry {tid}: prerequisite {p} missing or superseded")
        for s, members in suites.items():
            if s not in reg:
                self.errors.append(f"suite {s}: not registered")
            for m in members:
                if m not in reg:
                    self.errors.append(f"suite {s}: member {m} not registered")
        self.reg, self.suites = reg, suites
        # effective prerequisites through nested suites
        eff: dict[str, set[str]] = {}

        def resolve(tid: str, stack: tuple[str, ...]) -> set[str]:
            if tid in eff:
                return eff[tid]
            if tid in stack:
                self.errors.append("suite cycle: " + " -> ".join(stack + (tid,)))
                return set()
            out = {p for p in reg.get(tid, {}).get("prereqs", []) if p in self.live}
            for m in suites.get(tid, []):
                out |= resolve(m, stack + (tid,))
            eff[tid] = out
            return out

        for tid in reg:
            resolve(tid, ())
        self.eff_prereq = eff
        for tid, r in reg.items():
            phs = [PIDX[self.tasks[p]["phase"]] for p in eff[tid] if p in self.live]
            computed = PHASES[max(phs)] if phs else None
            if computed and r["phase"] != computed:
                self.errors.append(f"registry {tid}: declared phase {r['phase']} != computed {computed} (incl. nested suites)")

    # ---------------- requirements ----------------
    def load_requirements(self):
        text = self.read("13_REQUIREMENTS_REGISTER.md")
        reqs: list[list[str]] = []
        seen_ids: set[str] = set()
        sec_kind: str | None = None
        table_state = {"stage": "need_header"}
        for ev in self.iter_table_events("13", text):
            kind = ev[0]
            if kind == "section":
                _, lineno, line = ev
                table_state = {"stage": "need_header"}
                if re.match(r"^##\s+[A-D]\.\s+\S", line):
                    sec_kind = "reqs"
                elif re.match(r"^##\s+E\.\s+\S", line):
                    sec_kind = "claude_parity"
                else:
                    sec_kind = None
                    self.errors.append(f"13:{lineno}: unknown section heading {line!r}")
                continue
            if kind == "sub":
                _, lineno, line = ev
                self.errors.append(f"13:{lineno}: unexpected subheading {line!r}")
                continue

            _, lineno, f, is_sep, _ = ev
            if sec_kind is None:
                self.errors.append(f"13:{lineno}: unexpected table row outside any section")
                continue
            if sec_kind == "claude_parity":
                self.errors.append(f"13:{lineno}: unexpected table row inside Claude parity section")
                continue
            if self._expect_header("13", lineno, f, REQ_HEADER, table_state):
                continue
            if is_sep or f == REQ_HEADER:
                self.errors.append(f"13:{lineno}: unexpected separator/header row")
                continue
            if len(f) != 4:
                self.errors.append(f"13:{lineno}: expected 4 columns, found {len(f)} ({f[0]!r})")
                continue
            rid, title, pri, ph = f
            if not REQ_ID.fullmatch(rid):
                self.errors.append(f"13:{lineno}: invalid requirement id {rid!r}")
                continue
            if rid in seen_ids:
                self.errors.append(f"13:{lineno}: duplicate requirement id {rid}")
                continue
            seen_ids.add(rid)
            if not title:
                self.errors.append(f"13 {rid}: empty requirement text")
            if not REQ_PRI_RE.fullmatch(pri):
                self.errors.append(f"13 {rid}: invalid priority {pri!r}")
            if not self._valid_req_phase(ph):
                self.errors.append(f"13 {rid}: invalid phase {ph!r}")
            reqs.append(f)
        if not reqs:
            self.errors.append("13: no requirements parsed")
        self.req_rows = reqs + [[f"CL-V1-{n:02d}", f"03F §2 V1-{n:02d}", "see 03F", "see 03F"] for n in range(1, 19)]
        self.req_ids = seen_ids

    @staticmethod
    def _valid_req_phase(ph: str) -> bool:
        if ph == "all":
            return True
        parts = [p.strip() for p in ph.split("/")]
        if not parts or any(not p for p in parts):
            return False
        for part in parts:
            if part in PIDX or part == "post-v1":
                continue
            if part.endswith(" seam") and part[:-5] in PIDX:
                continue
            if part.endswith("+") and part[:-1] in PIDX:
                continue
            if "-" in part:
                bounds = part.split("-", 1)
                if bounds[0] in PIDX and bounds[1] in PIDX and PIDX[bounds[0]] <= PIDX[bounds[1]]:
                    continue
            return False
        return True

    def parse_task_reqs(self, tid: str) -> set[str]:
        raw = self.tasks[tid]["reqs"]
        out: set[str] = set()
        if not raw or raw == "—":
            self.errors.append(f"{tid}: missing requirement mapping")
            return out
        for part in [p.strip() for p in raw.split(",")]:
            if not part:
                self.errors.append(f"{tid}: empty requirement item in {raw!r}")
                continue
            if m_rng := re.fullmatch(r"(PR|NF)-(\d+)\.\.(\d+)", part):
                prefix, a, b = m_rng.group(1), int(m_rng.group(2)), int(m_rng.group(3))
                if b < a:
                    self.errors.append(f"{tid}: reversed requirement range {part!r}")
                    continue
                for n in range(a, b + 1):
                    rid = f"{prefix}-{n:02d}"
                    if rid not in self.req_ids:
                        self.errors.append(f"{tid}: requirement range {part!r} member {rid} does not exist")
                    else:
                        out.add(rid)
            elif REQ_ID.fullmatch(part):
                if part not in self.req_ids:
                    self.errors.append(f"{tid}: unknown requirement {part!r}")
                else:
                    out.add(part)
            elif CLAUDE_REQ_ID.fullmatch(part):
                out.add(part)
            else:
                self.errors.append(f"{tid}: unparseable requirement token {part!r}")
        return out

    # ---------------- releases ----------------
    def load_releases(self):
        rel: dict[str, set[str]] = {}
        order: list[str] = []
        in_rel = False
        found_rel_section = False
        table_state = {"stage": "need_header"}
        for ev in self.iter_table_events("14", self.catalog):
            kind = ev[0]
            if kind == "section":
                _, lineno, line = ev
                if line.startswith("## §16 Release membership"):
                    in_rel = True
                    found_rel_section = True
                    table_state = {"stage": "need_header"}
                else:
                    in_rel = False
                continue
            if not in_rel:
                continue
            if kind == "sub":
                _, lineno, line = ev
                self.errors.append(f"§16:{lineno}: unexpected subheading {line!r}")
                continue
            _, lineno, f, is_sep, _ = ev
            if self._expect_header("§16", lineno, f, RELEASE_HEADER, table_state):
                continue
            if is_sep or f == RELEASE_HEADER:
                self.errors.append(f"§16:{lineno}: unexpected separator/header row")
                continue
            if len(f) != 3:
                self.errors.append(f"§16:{lineno}: expected 3 columns, found {len(f)} ({f[0]!r})")
                continue
            rid, rname, spec = f
            if not REL_ID.fullmatch(rid):
                self.errors.append(f"§16:{lineno}: invalid release id {rid!r}")
                continue
            if rid in rel:
                self.errors.append(f"§16:{lineno}: duplicate release {rid}")
                continue
            if not rname:
                self.errors.append(f"§16 {rid}: empty release name")
            if not spec:
                self.errors.append(f"§16 {rid}: empty release definition")
                continue
            members: set[str] = set()
            parents: list[str] = []
            saw_item_clause = False
            for clause in [c.strip() for c in spec.split("+")]:
                if not clause:
                    self.errors.append(f"§16 {rid}: empty clause in release definition {spec!r}")
                    continue
                if REL_ID.fullmatch(clause):
                    if saw_item_clause:
                        self.errors.append(f"§16 {rid}: parent release {clause} must precede phases/tasks clauses")
                    if clause in parents:
                        self.errors.append(f"§16 {rid}: duplicate parent release {clause}")
                    parents.append(clause)
                    if clause not in rel:
                        self.errors.append(f"§16 {rid}: unknown parent release {clause}")
                    members |= rel.get(clause, set())
                elif m_ph := re.fullmatch(r"phases:\s*(.+)", clause):
                    saw_item_clause = True
                    seen_items: set[str] = set()
                    for ph in [p.strip() for p in m_ph.group(1).split(",")]:
                        if not ph or ph not in PIDX:
                            self.errors.append(f"§16 {rid}: unknown phase {ph!r}")
                        elif ph in seen_items:
                            self.errors.append(f"§16 {rid}: duplicate phase {ph}")
                        else:
                            seen_items.add(ph)
                            members |= {t for t in self.live if self.tasks[t]["phase"] == ph}
                elif m_tk := re.fullmatch(r"tasks:\s*(.+)", clause):
                    saw_item_clause = True
                    seen_items: set[str] = set()
                    for t in [x.strip() for x in m_tk.group(1).split(",")]:
                        if not t or not TASK_ID.fullmatch(t) or t not in self.live:
                            self.errors.append(f"§16 {rid}: unknown or superseded task {t!r}")
                        elif t in seen_items:
                            self.errors.append(f"§16 {rid}: duplicate task {t}")
                        else:
                            seen_items.add(t)
                            members.add(t)
                else:
                    self.errors.append(f"§16 {rid}: unparseable release clause {clause!r}")
            if order and (not parents or parents[-1] != order[-1]):
                self.errors.append(f"§16 {rid}: must be cumulative and include the previous release {order[-1]}")
            rel[rid] = members
            order.append(rid)
        if not found_rel_section:
            self.errors.append("14: §16 Release membership missing")
        elif not order:
            self.errors.append("14: §16 Release membership contains no releases")
        else:
            missing_rels = [r for r in REQUIRED_RELEASES if r not in rel]
            if missing_rels:
                self.errors.append(f"§16: missing required release(s): {', '.join(missing_rels)}")
        return rel, order

    # ---------------- graph ----------------
    def build(self):
        self.load_tasks()
        self.load_requirements()
        self.deps = {t: self.expand_deps(t) for t in sorted(self.live)}
        self.task_reqs = {t: self.parse_task_reqs(t) for t in sorted(self.live)}
        self.load_registry()
        eff = {t: set(self.deps[t]) for t in self.live}
        used: dict[str, list[str]] = {}
        for t in sorted(self.live):
            text = self.tasks[t]["tests"]
            for bad in unknown_ids(text):
                self.errors.append(f"{t}: unrecognized test id/family {bad!r}")
            if re.search(r"\.\.|–", TOKEN_RE.sub(" ", text)):
                self.errors.append(f"{t}: malformed test range in {text!r}")
            for clause in [c.strip() for c in text.split(";")]:
                toks = test_tokens(clause, self.errors, t)
                clause_rest = TOKEN_RE.sub(" ", clause)
                if NEG_WORDS.search(clause_rest):
                    self.errors.append(f"{t}: free-text negative test (register it in 23): {clause!r}")
                for tok in toks:
                    used.setdefault(tok, []).append(t)
                    if tok not in self.reg:
                        self.errors.append(f"{t}: test {tok} not in registry")
                        continue
                    eff[t] |= {p for p in self.eff_prereq[tok] if p != t}
        self.used, self.eff = used, eff
        self.order = self.topo(eff)
        anc: dict[str, set[str]] = {}
        for n in self.order:
            s: set[str] = set()
            for d in self.deps[n]:
                s |= {d} | anc.get(d, set())
            anc[n] = s
        eff_anc: dict[str, set[str]] = {}
        for n in self.order:
            s: set[str] = set()
            for d in self.eff[n]:
                s |= {d} | eff_anc.get(d, set())
            eff_anc[n] = s
        for tok, users in used.items():
            if tok not in self.reg:
                continue
            for t in users:
                missing = sorted(p for p in self.eff_prereq[tok] if p != t and p not in anc.get(t, set()))
                if missing:
                    self.errors.append(f"{t}: runs {tok} but prerequisite(s) {', '.join(missing)} are not declared ancestors")
                ph = self.reg[tok]["phase"]
                if ph in PIDX and PIDX[ph] > PIDX[self.tasks[t]["phase"]]:
                    self.errors.append(f"{t} ({self.tasks[t]['phase']}): runs {tok} whose execution phase is {ph}")
        for t in self.live:
            for d in self.deps[t]:
                if PIDX[self.tasks[d]["phase"]] > PIDX[self.tasks[t]["phase"]]:
                    self.errors.append(f"{t} ({self.tasks[t]['phase']}) depends on later-phase {d} ({self.tasks[d]['phase']})")
        self.rel, self.rel_order = self.load_releases()
        for r in self.rel_order:
            s = self.rel[r]
            for t in sorted(s):
                outside = sorted(d for d in eff[t] if d not in s)
                if outside:
                    self.errors.append(f"release {r} not closed: {t} needs {', '.join(outside)}")
        assigned = set().union(*self.rel.values()) if self.rel else set()
        for t in sorted(self.live):
            if self.tasks[t]["phase"] == "PD":
                for r in self.rel_order:
                    if t in self.rel[r]:
                        self.errors.append(f"optional PD task {t} is inside release {r}")
            elif t not in assigned:
                self.errors.append(f"{t}: not assigned to any release")
            for d in eff[t]:
                if self.tasks[d]["phase"] == "PD" and self.tasks[t]["phase"] != "PD":
                    self.errors.append(f"{t} depends on optional distribution-track task {d}")
        # Exit-prerequisite closure (A3-02 / C-1): phase exits cover every live same-phase task in their release,
        # and R1 release exit X-01 covers every R1-introduced prerequisite of R1-runnable registered tests.
        for exit_tid, ph, rel_id in PHASE_EXITS:
            if exit_tid not in self.live:
                self.errors.append(f"exit task {exit_tid} missing or superseded")
                continue
            if rel_id not in self.rel:
                self.errors.append(f"exit task {exit_tid}: release {rel_id} missing")
                continue
            expected = {t for t in self.rel[rel_id] if self.tasks[t]["phase"] == ph and t != exit_tid}
            missing = sorted(expected - anc.get(exit_tid, set()))
            if missing:
                self.errors.append(
                    f"exit task {exit_tid} ({ph}, {rel_id}) missing prerequisite ancestor(s): {', '.join(missing)}"
                )
        if "X-01" not in self.live:
            self.errors.append("release exit X-01 missing or superseded")
        elif "R1" not in self.rel or "R0" not in self.rel:
            self.errors.append("release exit X-01: required release R0 or R1 missing")
        else:
            r1 = self.rel["R1"]
            r1_added = r1 - self.rel["R0"] - {"X-01"}
            r1_suite_prereqs = {
                p
                for ps in self.eff_prereq.values()
                if ps and ps <= r1
                for p in ps
                if p in r1_added
            }
            missing_eff = sorted(r1_suite_prereqs - eff_anc.get("X-01", set()))
            missing_decl = sorted(r1_suite_prereqs - anc.get("X-01", set()))
            missing_x01 = sorted(set(missing_eff) | set(missing_decl))
            if missing_x01:
                self.errors.append(
                    f"release exit X-01 (R1) missing suite prerequisite ancestor(s): {', '.join(missing_x01)}"
                )

    def topo(self, edges):
        state: dict[str, int] = {}
        out: list[str] = []
        for n in sorted(self.live):
            if state.get(n):
                continue
            stack = [(n, iter(sorted(edges.get(n, ()))))]
            state[n] = 1
            path = [n]
            while stack:
                node, it = stack[-1]
                nxt = next(it, None)
                if nxt is None:
                    stack.pop()
                    path.pop()
                    state[node] = 2
                    out.append(node)
                    continue
                if state.get(nxt) == 1:
                    self.errors.append("cycle: " + " -> ".join(path[path.index(nxt):] + [nxt]))
                    continue
                if not state.get(nxt):
                    state[nxt] = 1
                    path.append(nxt)
                    stack.append((nxt, iter(sorted(edges.get(nxt, ())))))
        return out

    # ---------------- outputs ----------------
    def tot(self, ts):
        lo = hi = 0.0
        unmeasured = 0
        for t in ts:
            e = self.tasks[t]["est"]
            if e is None:
                unmeasured += 1
            else:
                lo, hi = lo + e[0], hi + e[1]
        return lo, hi, unmeasured

    def longest(self, members, idx):
        best: dict[str, tuple[float, list[str]]] = {}
        for n in self.order:
            if n not in members:
                continue
            e = self.tasks[n]["est"]
            w = 0.0 if e is None else e[idx]
            prev = [best[d] for d in sorted(self.eff.get(n, ())) if d in best]
            base = max(prev, key=lambda x: x[0]) if prev else (0.0, [])
            best[n] = (base[0] + w, base[1] + [n])
        return max(best.values(), key=lambda x: x[0]) if best else (0.0, [])

    def calendar_weeks(self, ts, idx):
        r0 = self.rel.get("R0", set())
        pre = sum(self.tasks[t]["est"][idx] for t in ts if t in r0 and self.tasks[t]["est"])
        post = sum(self.tasks[t]["est"][idx] for t in ts if t not in r0 and self.tasks[t]["est"])
        u = 0.35 if idx == 0 else 0.60
        return pre + post / (1 - u)

    def render(self):
        f = lambda x: (f"{x:.2f}".rstrip("0").rstrip(".") if x % 1 else f"{x:.0f}")
        live = self.live
        rep = ["# Generated Plan Report\n", "```text",
               "GENERATED_BY = tools/plan_graph.py (deterministic; do not hand-edit; --check fails on drift)",
               "INPUTS = 14_TASK_CATALOG.md, 23_ACCEPTANCE_TEST_REGISTRY.md, 13_REQUIREMENTS_REGISTER.md",
               f"TASK_ROWS = {len(self.tasks)} (live {len(live)}, superseded {len(self.tasks) - len(live)})",
               f"REGISTERED_TESTS = {len(self.reg)}; SUITES = {len(self.suites)}; TEST_REFERENCES = {sum(len(v) for v in self.used.values())}",
               f"DECLARED_DEP_EDGES = {sum(len(self.deps[t]) for t in live)}; EFFECTIVE_EDGES = {sum(len(self.eff[t]) for t in live)}",
               f"UNMEASURED_TASKS = {sum(1 for t in live if self.tasks[t]['est'] is None)} (estimate 'MEASURE'; excluded from sums)",
               "ESTIMATE_CLASS = reading-based ESTIMATE; nothing was built or run; this is not semantic verification",
               "```\n", "## 1. Validation\n",
               "Fail-closed checks: see tools/plan_graph.py docstring; regression mutations in tools/test_plan_graph_mutations.py.\n",
               "- No validation errors." if not self.errors else "- VALIDATION ERRORS PRESENT (see --check output).",
               "\n## 2. Effort by phase (person-weeks, ESTIMATE)\n",
               "| Phase | Live tasks | Low | High | Unmeasured tasks |", "|---|---|---|---|---|"]
        for p in PHASES:
            ts = [t for t in live if self.tasks[t]["phase"] == p]
            lo, hi, u = self.tot(ts)
            rep.append(f"| {p} | {len(ts)} | {f(lo)} | {f(hi)} | {u} |")
        rep += ["\n## 3. Release tiers (cumulative; 14 §16)\n",
                "| Release | Tasks | Effort low–high (pw) | Unmeasured tasks | Elapsed low–high (weeks) | Critical path low–high (pw) |",
                "|---|---|---|---|---|---|"]
        cps = []
        for r in self.rel_order:
            ts = self.rel[r]
            lo, hi, u = self.tot(ts)
            cl, ch = self.longest(ts, 0), self.longest(ts, 1)
            rep.append(f"| {r} | {len(ts)} | {f(lo)}–{f(hi)} | {u} | {self.calendar_weeks(ts, 0):.1f}–{self.calendar_weeks(ts, 1):.1f} | {f(cl[0])}–{f(ch[0])} |")
            cps.append(f"- **{r}**: `{' → '.join(ch[1])}`")
        rep += ["\nElapsed weeks = (effort inside R0) + (effort after R0)/(1 − u), A-1 capacity 1 pw per week, u = 0.35/0.60.",
                "Tasks marked MEASURE are excluded: a release with unmeasured tasks has a LOWER BOUND, not an envelope.\n",
                "## 4. Critical paths (high estimate, effective graph)\n"] + cps
        rep += ["\n## 5. Components\n", "| Component | Tasks | Total pw | Inside R2 pw |", "|---|---|---|---|"]
        for name, pre in [("Zain Code Review", "K-"), ("Zain Engineering System", "E-"), ("Zain Plan Mode", "L-"),
                          ("Zain Browser", "Y-"), ("DeskGate", "H-")]:
            ts = [t for t in live if t.startswith(pre)]
            a = self.tot(ts)
            b = self.tot([t for t in ts if t in self.rel.get("R2", set())])
            rep.append(f"| {name} | {len(ts)} | {f(a[0])}–{f(a[1])} | {f(b[0])}–{f(b[1])} |")
        rep += ["\n## 6. Optional distribution track (PD)\n", "| Task | Title | Est |", "|---|---|---|"]
        for t in sorted(t for t in live if self.tasks[t]["phase"] == "PD"):
            e = self.tasks[t]["est"]
            rep.append(f"| {t} | {self.tasks[t]['title'][:90]} | {f(e[0])}–{f(e[1])} |")
        tr, counts = self.traceability()
        rep += ["\n## 7. Traceability summary\n",
                f"REGISTERED {counts['REGISTERED']} · FREE_TEXT_ONLY {counts['FREE_TEXT_ONLY']} · GAP {counts['GAP']} (details: 15)"]
        block = [BEGIN_MARKER,
                 "| Release | Tasks | Effort pw | Unmeasured tasks | Elapsed weeks (A-1; upkeep 35–60% after R0) |",
                 "|---|---|---|---|---|"]
        for r in self.rel_order:
            ts = self.rel[r]
            lo, hi, u = self.tot(ts)
            block.append(f"| {r} | {len(ts)} | {f(lo)}–{f(hi)}{' (lower bound)' if u else ''} | {u} | {self.calendar_weeks(ts, 0):.1f}–{self.calendar_weeks(ts, 1):.1f} |")
        lo, hi, _ = self.tot([t for t in live if self.tasks[t]["phase"] == "PD"])
        block.append(f"| PD (optional paid track) | {sum(1 for t in live if self.tasks[t]['phase'] == 'PD')} | {f(lo)}–{f(hi)} | 0 | not scheduled |")
        block.append(END_MARKER)
        mp = self.read("ZAIN_V3_MASTER_PLAN.md")
        has_valid_markers = (
            mp.count(BEGIN_MARKER) == 1
            and mp.count(END_MARKER) == 1
            and mp.count("<!-- GENERATED:BEGIN") == 1
            and mp.count("<!-- GENERATED:END") == 1
            and mp.index(END_MARKER) > mp.index(BEGIN_MARKER)
        )
        if not has_valid_markers:
            self.errors.append("master plan: malformed or unpaired GENERATED markers")
            mp_new = mp
        else:
            mp_new = re.sub(
                re.escape(BEGIN_MARKER) + r".*?" + re.escape(END_MARKER),
                lambda _m: "\n".join(block),
                mp,
                flags=re.S,
            )
        return {"GENERATED_PLAN_REPORT.md": "\n".join(rep) + "\n", "15_TRACEABILITY_MATRIX.md": tr,
                "ZAIN_V3_MASTER_PLAN.md": mp_new}, counts

    def traceability(self):
        reqs = self.req_rows
        counts = {"REGISTERED": 0, "FREE_TEXT_ONLY": 0, "GAP": 0}
        lines = []
        for f in reqs:
            rid = f[0]
            mapped = []
            mv = re.fullmatch(r"CL-V1-(\d{2})", rid)
            for t in sorted(self.live):
                hit = rid in self.task_reqs.get(t, set())
                if mv and f"V1-{mv.group(1)}" in test_tokens(self.tasks[t]["tests"]):
                    hit = True
                if hit:
                    mapped.append(t)
            regs = sorted({x for t in mapped for x in test_tokens(self.tasks[t]["tests"]) if x in self.reg})
            st = "GAP" if not mapped else ("REGISTERED" if regs else "FREE_TEXT_ONLY")
            counts[st] += 1
            if st == "GAP" and re.search(r"(?<![A-Za-z])M(?![A-Za-z])", f[2]):
                self.errors.append(f"requirement {rid} (M) has no task")
            lines.append(f"| {rid} | {f[1][:80]} | {f[2]} | {f[3]} | {', '.join(mapped) or '—'} | "
                         f"{', '.join(regs[:12]) + (' …' if len(regs) > 12 else '') or '—'} | {st} |")
        head = ["# 15 — Traceability Matrix (generated)\n", "```text",
                "GENERATED_BY = tools/plan_graph.py from 13 + 14 + 23 (do not hand-edit)",
                "COVERAGE_RULE = REGISTERED: a live task maps the requirement and runs ≥1 registered test; FREE_TEXT_ONLY;",
                "                GAP. This is accounting, not semantic verification (Astro M-3, A2-06).",
                f"REQUIREMENTS = {len(reqs)} · REGISTERED = {counts['REGISTERED']} · FREE_TEXT_ONLY = {counts['FREE_TEXT_ONLY']} · GAP = {counts['GAP']}",
                "```\n", "| Req | Requirement | Pri | Phase | Tasks | Registered tests | Coverage |",
                "|---|---|---|---|---|---|---|"]
        return "\n".join(head + lines) + "\n", counts


def main(argv: list[str]) -> int:
    check = "--check" in argv
    root = Path(argv[argv.index("--root") + 1]) if "--root" in argv else DEFAULT_ROOT
    plan = Plan(root)
    plan.build()
    outputs, counts = plan.render()
    if check:
        for name, content in outputs.items():
            path = root / name
            if not path.exists() or path.read_text(encoding="utf-8") != content:
                plan.errors.append(f"generated artifact drift: {name} differs from inputs (run without --check)")
    for e in plan.errors:
        print("ERROR:", e)
    print(f"tasks={len(plan.live)} tests={len(plan.reg)} suites={len(plan.suites)} errors={len(plan.errors)} coverage={counts}")
    if not check and not plan.errors:
        for name, content in outputs.items():
            (root / name).write_text(content, encoding="utf-8")
    return 1 if plan.errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
