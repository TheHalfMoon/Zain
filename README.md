# Zain

**Zain** is Halfmoon's multi-agent engineering workbench (`apps/desktop`, `apps/server`, `apps/web`, and `crates/core` Trusted Core).

## Working-Name & Distribution Policy (N-01 / GOV-11 / GOV-14)

**"Zain" is an internal working name only.**
No public distribution, public installer releases, or public package/crate registry publishing under the name **Zain** is permitted until `N-05` formal trademark clearance completes (`docs/zain-master-plan/work/N01_NAME_SCREENING_MEMO_2026-11-29.md`).

- All workspace npm packages are marked `"private": true` (`apps/server` retains internal package name `zain` with `"private": true`; shared packages use `@thehalfmoon/*`).
- All Rust crates in `crates/` set `publish = false`.
- Desktop development metadata uses placeholder ID `io.github.thehalfmoon.zain` until `N-02` / `N-05`.
- Zain is strictly separate from `TheHalfMoon/Zain-LLM` (`ZAINLLM_*` / `zain-llm` identifiers are forbidden by `ID-02`).

## Key References

1. [AGENTS.md](AGENTS.md)
2. [docs/zain-master-plan/README.md](docs/zain-master-plan/README.md)
3. [docs/zain-master-plan/work/N01_NAME_SCREENING_MEMO_2026-11-29.md](docs/zain-master-plan/work/N01_NAME_SCREENING_MEMO_2026-11-29.md)
4. [docs/zain-master-plan/work/N03_PACKAGE_CRATE_DECISION_2026-11-29.md](docs/zain-master-plan/work/N03_PACKAGE_CRATE_DECISION_2026-11-29.md)
