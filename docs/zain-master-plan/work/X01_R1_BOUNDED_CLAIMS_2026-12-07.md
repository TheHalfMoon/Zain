# X-01: R1 Release Exit (`Zain Trusted Starter`) Bounded-Claims Generator, Trust UI & Docs Sync

- **Date:** `2026-12-07`
- **Branch:** `build/first-working` (above `bcdebe93`)
- **Task / Gate:** `X-01` (`IN_PROGRESS`; implementation, `CLM-01`/`CLM-02` mutation controls, all R1 code/security/UI suites, Rust `zain-core` tests, and `IRP-1` Round 2 `PASS` completed; `DONE` held on upstream founder-only dependencies `C-22, K-04, K-05, K-08, L-01, V-01` / `G-02, N-02, F-03, Z-16`), `GATE-R1-EXIT` (`NOT_MET` in registry per `E-GATE-MET-OPEN-TASK`; `X-01` bounded-claims generator & UI/docs criteria met in substance).

---

## 1. Architecture & Deliverables Implemented

1. **Contracts Bounded-Claims Generator & Primitives (`packages/contracts/src/`):**
   - `approvalPrimitives.ts`: Extracted acyclic shared primitives (`ApprovalLevel`, `ApprovalDisplayLevel`, `APPROVAL_CLAIM_TEMPLATES`, `APPROVAL_NOT_CLAIMED_TEMPLATES`, `CoreOperatingMode`, `LedgerAnchorStatus`, `LedgerVerifyReportSchema`) matching `17 §4.5` verbatim.
   - `boundedClaims.ts`: Added `R1PemCellIdSchema` (all 18 required `18 §4` cells: `PEM-CLA-01..05`, `PEM-CDX-01..06`, `PEM-ACP-01..03`, `PEM-GEN-01..04`), `PemQualificationCellSchema`, `R1BoundedClaimsStatementSchema`, `R1_BASE_NOT_CLAIMED` (`21 §3`), `generateR1BoundedClaimsStatement`, and `verifyR1BoundedClaimsCompliance`.
   - Enforces fail-closed withholding when any cell is `FAIL`, `EXCLUDED`, or missing; suspends enforcement claims under `OBSERVE`; withholds Clause 6 (`ledger`) when `!valid` or diverged (`DIVERGED_PREFIX_REWRITTEN`, `DIVERGED_TRUNCATED_BELOW_ANCHOR`, `ANCHOR_SIGNATURE_INVALID`); and switches exact `17 §4.5` templates across `A1`, `A2`, `A3`, and `UNENROLLED`.
   - `approval.ts` & `index.ts`: Attached optional `boundedClaims` (`R1BoundedClaimsStatementSchema`) directly to `CoreTrustIndicatorSchema` and exported all bounded-claims APIs from `@thehalfmoon/contracts`.
   - `boundedClaims.test.ts`: Verified `CLM-01` negative/missing/grant/OBSERVE/ledger-divergence cases, `CLM-02` level switching, and single-guard mutation controls (`mutationStaticClaimText`, `mutationFixedA1Template`).

2. **Server Qualification Manifest & Authenticated Endpoints (`apps/server/src/security/`):**
   - `R1QualificationManifest.ts`: Defined `R1_QUALIFICATION_MANIFEST` linking all 18 `18 §4` cells and 5 `21 §3` subsystem clauses (`outcomes`, `coverage`, `ledger`, `browser`, `review`) to verified test suites on disk, plus `R1QualificationManifestOverride` and `renderR1BoundedClaimsMarkdown()`.
   - `approvalHttp.ts`: Enriched `GET /api/core/inbox` with `trustIndicator.boundedClaims`, added `GET /api/core/bounded-claims` sharing `readInboxSnapshotRequest` query validation (`projectId`, `repoPath`, `allowedSignersPath`, `limit`), required `AuthOrchestrationReadScope`, emitted `cache-control: private, no-store` and `x-content-type-options: nosniff`, and failed closed (`503`) when Core is unavailable.
   - `DestructiveOperationGuards.ts` & `Wave2B2c1ContainmentAndGuards.test.ts`: Extracted `buildQuarantineDeleteInputPayload` and aligned two stale `fs.delete` fixture digests with `crates/core/src/effect_engine.rs` `is_direct_op_grant` payload binding without weakening Rust Core enforcement.
   - `Wave2C11X01BoundedClaims.test.ts`: Verified `CLM-01`, `CLM-02`, HTTP auth (`401`/`200`/`503`), query parameter forwarding (`repoPath`, `allowedSignersPath`), security headers, manifest override withholding, `OBSERVE` suspension, and generated doc parity.

3. **Trust Indicator & Security Inbox UI (`apps/web/src/components/inbox/`):**
   - `TrustIndicatorPill.tsx`: Displays active approval level, live `boundedClaims.shortSummary`, explicit `Not claimed` boundary (`trust-indicator-not-claimed`), PEM `qualified`/`total` count badge, and withheld cell IDs (`failing` + `excluded`).
   - `CoreInboxPage.tsx`: Renders the `R1 Bounded-Claims Statement (21 §3)` section (`r1-bounded-claims-section`) with live level/qualification badges, all 8 numbered clauses (`Claimed` vs `Withheld`), `Not claimed` boundary list (`r1-not-claimed-list`), and expandable canonical `21 §3` rendered text (`r1-bounded-claims-rendered-text`) with zero hardcoded positive R1 claims.
   - `CoreInboxPage.browser.test.tsx`: Added Chromium browser DOM tests verifying `FAIL`, `EXCLUDED`, and all-`PASS` PEM updates plus live `A2` -> `A3` `17 §4.5` template switching.

4. **Deterministic Docs Generator (`scripts/generate-r1-bounded-claims-doc.ts`, `package.json`, `docs/zain-master-plan/work/R1_BOUNDED_CLAIMS_STATEMENT.md`):**
   - Added `r1:claims:sync` and `r1:claims:check` workspace scripts generating and drift-checking `R1_BOUNDED_CLAIMS_STATEMENT.md` across all 18 PEM cells and all 4 approval levels (`A1`, `A2`, `A3`, `UNENROLLED`).

---

## 2. Verification Summary

- **Contracts (`@thehalfmoon/contracts`):** `tsc --noEmit` exit `0`; `32/32` test files, `168/168` tests passed (`task-25282`).
- **Server (`zain`):**
  - `tsc --noEmit` exit `0` (`task-25282`).
  - `Wave2C11X01BoundedClaims.test.ts`: `1/1` file, `4/4` tests passed (`task-25282`).
  - `Wave2B2c1ContainmentAndGuards.test.ts`: passed (`task-25167`).
  - `Wave2C5P3ExitAndV01.test.ts`: passed (`task-25187`, `decision p95=0.674ms <= 5ms`, `fsyncAppend p95=1.747ms <= 10ms`, `mediated3Step p95=5.086ms`).
  - Previously passed R1 security/review/AI suites (`task-25098`): `Wave2B2c2S2TaggingAndB13.test.ts`, `Wave2C1PolicyAndCoverage.test.ts`, `Wave2C2ApprovalsAndCoreMode.test.ts`, `Wave2C3InboxAndLedgerAnchor.test.ts`, `Wave2C4GrantLifecycle.test.ts`, `Wave2C4RecoveryHarness.test.ts`, `Wave2C6CodeReviewCoreAndDelegated.test.ts`, `Wave2C8LocalFimAndInlineEdit.test.ts`, `Wave2C10LocalCodeIndex.test.ts` (`9/9` passed).
- **Rust Trusted Core (`cargo test -p zain-core`):**
  - `task-25188`: unit tests (`50 passed`), `c13_webauthn_approvals` (`4 passed`), `c18_core_mode_t15` (`2 passed`), `c19_ledger_anchor` (`3 passed`), `c20_recovery_harness` (`5 passed`), `c23_execution_coverage` (`5 passed`), `c25_process_host` (`4 passed`), `c26_reconcile_contracts` (`1 passed`).
  - `task-25305`: `c28_grant_lifecycle` isolated rerun (`3 passed, 0 failed`).
- **Web Chromium Browser Suites (`task-25317`):** `CoreInboxPage.browser.test.tsx`, `CodeReviewPanel.browser.test.tsx`, `PermissionSettingsSection.browser.test.tsx` (`3/3` files, `10/10` tests passed), plus `@thehalfmoon/web` `tsc --noEmit` exit `0`.
- **Hygiene & Docs Sync:** `PH-07` (`violations=0`), `r1:claims:check` (`PASS`), `vp fmt --check` (`PASS`), `vp lint` (`0` errors), `knip:check` (exit `0`).
