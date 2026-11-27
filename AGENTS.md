# Zain Agent Bootstrap

**Zain — Build anything. With any agent.** (Halfmoon · Repository: `TheHalfMoon/Zain`)

## Product & Architecture

- **Thesis:** Local-first, agent-agnostic, model-agnostic AI-native engineering environment with zero mandatory Zain infrastructure or subscription fees.
- **Selected stack:** Zain Desktop (Electron + React + Tailwind, T3-derived) · Zain Server (Node/Effect-TS orchestration, provider adapters, workspaces) · Zain Trusted Core (Rust `crates/core`, `crates/contracts`: policy, grants, ledger, containment) · SQLite durable local state (`~/.zain-ide`).
- **Copy-first rule:** Search existing Zain code, `registry/zain-source-registry.csv`, and authorized donor trees before building from scratch; migrate product-owned identifiers to Zain while preserving provenance in `THIRD_PARTY/` and `NOTICE` (`DEC-17`, `DEC-18`).

## Authoritative Docs & Registries

1. `docs/zain-master-plan/` (00–22) and `docs/zain-master-plan/registry/*.csv` (backlog, edges, gates, capabilities, sources, risks, journeys)
2. `docs/zain-master-plan/work/DEC-18_FOUNDER_DIRECTIVE_2026-11-27.md` & latest `SESSION_HANDOFF_*.md`
3. `specs/008-wepld-v3-unified-replan/` (`14_TASK_CATALOG.md`, `23_ACCEPTANCE_TEST_REGISTRY.md`)

After editing master-plan docs or registries, run `python -I docs/zain-master-plan/tools/zmp.py check` (run `render` if `E-GEN-DRIFT`; **do not** run `sync-v3` until catalog/backlog text drift for `Q-00/Q-02/Q-04/B-01` is reconciled). After editing `14_TASK_CATALOG.md`, run `python -I specs/008-wepld-v3-unified-replan/tools/plan_graph.py`.

## Non-Bypassable Invariants

```text
ReviewOutcome != CompletionDecision
Context != Authority
Provenance != Authority
Green CI != Completion
Builder != Acceptance Authority
Missing evaluator / coverage / containment evidence != PASS
No silent provider, model, or worker substitution
```

Report status accurately: `IMPLEMENTED` / `TESTED` / `QUALIFIED` / `PARTIALLY QUALIFIED` / `RESEARCH ONLY` / `BLOCKED` / `NOT IMPLEMENTED`. Keep an explicit `Non-claims` section in work notes.

## Build, Test & Resource Rules

- **Build shell:** `. D:\Zain-Dev\docs\zain-master-plan\work\z08_build_shell.ps1` (Node v26.12.1, pnpm 12.14.0).
- **Cargo & temp paths (keep off `C:`):**
  ```powershell
  $env:CARGO_TARGET_DIR='D:\zain-build\cargo-target'
  $env:TEMP=$env:TMP='D:\zain-build\tmp'; $env:npm_config_cache='D:\zain-build\npm-cache'
  ```
- **Resource gate:** Before any build/test run, check `Get-PSDrive C,D` and free RAM. Run heavy jobs only when `D: >= 8 GB` free, `C: >= 2.0 GB` free (with TEMP/cache redirected to `D:`), and `RAM >= 1.5 GB` free. Run at most one heavy job (`cargo test --locked -j 2`, focused `vp test run`, `tsc --noEmit`). Never run full monorepo `vp run -r test` under tight RAM/disk. If resources are short, do source-only work and record it.
- **Git safety:** Never run `git clean`, `reset --hard`, force-push, `fetch --prune`, or `worktree prune`. Never open PRs, merge to `main`, publish releases, or change repo visibility/settings without explicit founder authority.

## Independent Review Protocol (IRP-1, DEC-18)

Ordinary development tasks move `DONE_UNREVIEWED -> DONE` via IRP-1 (human/physical gates — Windows Hello `FG-02b`, elevated `Z-09`, credentials, paid actions, `main` merges, releases — remain preserved):

1. `ocr delegate preview --format json` (commit or range) and `ocr delegate rule --format json <paths>`.
2. Launch a fresh-context reviewer subagent (`research`, distinct from author) with the diff, OCR rule groups, task acceptance from `zain-task-backlog.csv`, and `ps-review` bars (correctness, parsimony, product vs spec, plus security when Core/approvals/process/fs/secrets/protocol code changes).
3. Validate findings against source, fix valid defects, re-run focused tests, and delta re-review (max 3 cycles).
4. Record `docs/zain-master-plan/work/REVIEW_<task>_<date>.md` with reviewed SHA, tools run, `ps-review` panel manifest line, finding dispositions, and data-path disclosure (OCR CLI local deterministic; subagent remote on public repo after secret scan).
