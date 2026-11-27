@AGENTS.md

## Capabilities

Probed per `ps-doctor` on `D:\Zain-Dev` (Windows host, 2026-11-27). Degraded providers are explicit; never skip a review bar silently.

- **ocr-delegate** ✓ — `open-code-review v1.14.4` (`ocr delegate preview|rule`, local deterministic file selection & rule resolution)
- **ocr-llm** ✗ — ChatGPT OAuth expired `2026-11-08` · fallback: `ocr delegate` + fresh-context subagent (`IRP-1`)
- **pstack** ✓ — `ps-*` skills installed at `C:\Users\Shehr\.gemini\config\plugins\pstack\skills` and `C:\Users\Shehr\.agents\skills`
- **egm** ✓ — `egm-*` skills (`C:\Users\Shehr\.gemini\config\plugins\egm\skills`) + `egm-design`, `egm-zoom-out`, `egm-implementation-readiness`, `egm-codebase-details`, `egm-synthesizer` subagents
- **subagents** ✓ — fresh-context `invoke_subagent` (`research`, `egm-*`, `browser`, `self`) available; `model-tiers`: `inherit` (default for engineering/review), `pro`, `flash` (default for `browser`), `flash_lite`
- **docs-grounding** ✓ — local workspace + `node_modules` + `search_web`
- **craft** ✓ — `prototype`, `typesafe-ai` in `C:\Users\Shehr\.agents\skills`; no conflicting `tdd` or `code-review` skill
- **parsimony** ✗ — `ponytail` skill not installed · fallback: `ps-review` inline parsimony bar
- **reviewer-agents** ✗ — ECC `*-reviewer` / `security-reviewer` agents not installed · fallback: fresh-context `research` subagent using `ps-review` inline correctness + security bars
- **browser** ✓ (partial) — built-in `browser` subagent ✓; `playwright-core@1.60.0` in `apps/server`; Playwright CLI/browsers not installed (`npx playwright` absent); no `chrome-devtools` MCP · fallback: `_electron.launch` journeys via `playwright-core`
- **canvas** ✗ — `ecc-plan-canvas` not installed · fallback: markdown plans + structured confirmation
- **gate-tools** ✓ — `vp fmt`, `vp lint`, `vp test run`, `tsc --noEmit`, `cargo test`, `docs/zain-master-plan/tools/zmp.py`, `specs/008-wepld-v3-unified-replan/tools/plan_graph.py`
- **local-models** ✗ — `ollama`, `llama-server`, and `lms` not installed on host · fallback: deterministic replay/mock harnesses
- **halfmoon-ecosystem** ✗ — local checkouts for Ascout/Ninerr/Ecra/Bostan/Orcel/Flind/Montral exist on `D:`, no CLI tools or Zain integration contracts installed
- **external-skills** ✗ — Cursor Team Kit, AI Hero (`mattpocock/skills`), TasteSkill, Impeccable, Algorithmic Art, and Meg-to-Skell not installed globally (`AI Hero`, `CTK`, `PStack` are `ADAPT` targets in `registry/zain-source-registry.csv`)
