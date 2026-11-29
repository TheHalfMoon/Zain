# N-03 Package Scope, Crate Names & Zain-LLM Boundary Decision

**Date:** 2026-11-29
**Task:** `N-03` (P2-N, `R0`)
**Requirements:** `GOV-11`, `GOV-12`
**Acceptance Gate:** `ID-02` (`scripts/lib/zainLlmCollisionGate.ts` + `scripts/check-zain-product-identity.mjs`)

---

## 1. Decision Summary

1. **Workspace npm Scope & No-Publish Lock:**
   - All Halfmoon internal packages live under the `@thehalfmoon/*` workspace scope.
   - `apps/server/package.json` retains internal workspace name `"zain"` only for workspace filtering and CLI binary scaffolding, and now enforces `"private": true` alongside every other workspace `package.json` manifest (`package.json`, `apps/*/package.json`, `packages/*/package.json`).
   - **No npm publication** is permitted under `"zain"` (which collides with third-party npm `zain@1.4.0`) or under `@thehalfmoon/*` prior to `N-05` trademark clearance.

2. **Rust Crate Names & No-Publish Lock:**
   - `crates/core/Cargo.toml`: `name = "zain-core"`, `publish = false` (internal binaries `zain` and `zain-core`).
   - `crates/contracts/Cargo.toml`: `name = "zain-contracts"`, `publish = false`.
   - Legacy `wepld-*` crate identifiers remain prohibited by `ID-01` / `ID-02`.

3. **Strict `Zain-LLM` (`TheHalfMoon/Zain-LLM`, repo `1429686788`) Boundary (`GOV-12` / `ID-02`):**
   - Zain is an independent product (`TheHalfMoon/Zain`) and must NEVER share package names, crate names, binary names, environment prefixes, or config directories with `Zain-LLM`.
   - Forbidden in Zain source, manifests, and crates:
     - `ZAINLLM_*` environment variables / constants
     - `zain-llm`, `zain_llm`, or `@thehalfmoon/zain-llm` identifiers

---

## 2. Automated Enforcement (`ID-02`)

- [scripts/lib/zainLlmCollisionGate.ts](../../../scripts/lib/zainLlmCollisionGate.ts) & [scripts/lib/zainLlmCollisionGate.test.ts](../../../scripts/lib/zainLlmCollisionGate.test.ts) verify:
  1. Zero `ZAINLLM_*` / `zain-llm` / `zain_llm` / `@thehalfmoon/zain-llm` identifiers in Zain source or manifests.
  2. Every workspace `package.json` declares `"private": true`.
  3. Every `crates/*/Cargo.toml` declares `publish = false` and uses only approved `zain-*` crate names.
- [scripts/check-zain-product-identity.mjs](../../../scripts/check-zain-product-identity.mjs) incorporates the `ID-02` rules permanently into CI identity checks.
