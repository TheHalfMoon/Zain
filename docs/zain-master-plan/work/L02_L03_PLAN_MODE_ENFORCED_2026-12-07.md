# `L-02` & `L-03`: Core-Enforced `PLAN_READONLY` Profile, Turn-End Diff Invalidation & Worker Refusal

- **Date:** `2026-12-07`
- **Branch:** `build/first-working`
- **Tasks Covered:**
  - `L-02` (`PL-02`, R2, P3): Core-enforced `PLAN_READONLY` effect profile bound to `{project_id, thread_id, workspace_root, plan_path, base_commit}` (`IN_PROGRESS` per `E-DONE-BEFORE-DEPS` pending upstream tasks reaching `DONE`).
  - `L-03` (`PL-03`, R2, P3): Turn-end out-of-path worktree hash diff (`PLAN_PROFILE_VIOLATION` -> `INVALIDATED`, `N9`), PTY CLI / unmediated worker refusal (`N10`), and `COV-07` explicit `"not enforced"` label on `UNKNOWN` coverage (`IN_PROGRESS` per `E-DONE-BEFORE-DEPS` pending upstream `C-17`, `C-23`, `L-02`).

---

## 1. Architecture & Security Controls Delivered

### Rust Trusted Core (`zain-contracts` + `zain-core`)

- **`crates/contracts/src/protocol.rs`**:
  - Added `Capability::PlanModeManage` and optional `plan_session_id` on `EffectProposeRequestPayload`.
  - Added v2 framed IPC requests & responses: `plan.session.open`, `plan.session.get`, `plan.session.invalidate`, and `plan.session.close` with `PlanSessionWire` (`fencing_epoch`, `state`, `coverage_status`, `violated_paths`, `ledger_seq`, `ledger_hash`).
- **`crates/core/src/ledger/store.rs` & `crates/core/src/ledger/mod.rs`**:
  - Added `StoredPlanSession` and `ledger_plan_sessions` table plus replay handlers (`plan.session.opened`, `PLAN_PROFILE_VIOLATION`, `plan.session.closed`) in `rebuild_projections_tx` / `apply_projection_event_tx`.
  - Sticky fail-closed state: `plan.session.closed` preserves `INVALIDATED`, `get_latest_plan_session_by_thread` orders by `created_seq DESC LIMIT 1`, and `close_plan_session` returns idempotently without bumping `updated_seq` when already `CLOSED`.
- **`crates/core/src/plan_mode.rs` (`#![forbid(unsafe_code)]`)**:
  - `open_plan_session` refuses re-opening over `ACTIVE` or `INVALIDATED` thread sessions, rejects protected governance (`N16`) / lock (`N15`) targets (using lexically normalized `windows(2)` matching for `docs/adr`), lexically normalizes `workspace_root` & `plan_path` (including Windows drive prefixes), and checks ancestor reparse points (`N4`).
  - `resolve_and_evaluate_propose_with_plan_session` enforces strict `(project_id, thread_id)` binding against `mission_id`, automatically binds the thread's latest `ACTIVE`/`INVALIDATED` session even when `plan_session_id` is omitted, and enforces `D1` & `N1..N8`, `N15`, `N16`:
    - Denies `Skip` overrides, out-of-plan writes (`N1..N3`), Windows ADS / 8.3 short names / trailing dots/spaces / trailing slashes / `.` or `..` write segments (`N5`), symlinks and intermediate or leaf NTFS junctions (`N4`), `process.*`/`shell.*`/`terminal.*`/`pty.*`/`git.*` mutations (`N6`/`N7`), non-`mcp_readonly_manifest` MCP calls (`N8`), direct `plan.lock.json` writes (`N15`), and `AGENTS.md`/`GLOSSARY.md`/`docs/adr` edits (`N16`).
    - Permits safe read-only queries (`fs.read`, `git.read`, `brain.query`, `code_index.*`) and `fs.write` strictly confined inside `plan_path` (`D1`).
- **`crates/core/src/effect_engine.rs`**:
  - Preserves ALL `PolicyDecision::Deny` results (project `blocked` rules, floors, explicit denies) ahead of `PLAN_READONLY` allows.
  - Persists `plan_session_id` on `effect.propose` events, includes it in `OPID-01` conflict detection, re-evaluates cached `ALLOW` grants against active plan sessions, and enforces `T13` grant revalidation in `revalidate_grant_against_policy` at `dispatch_effect` time (refusing `D1` grants once a plan session becomes `INVALIDATED` or `CLOSED`).

### Shared Contracts (`@thehalfmoon/contracts`)

- **`packages/contracts/src/planMode.ts`**:
  - Effect schemas (`PlanSessionStateSchema`, `PlanEnforcementCoverageSchema`, `PlanSessionSnapshotSchema`, `PlanEnforcementDisplaySchema`, open/invalidate/close request & response schemas).
  - `computePlanEnforcementDisplay` (`COV-07`: renders `"Not enforced (UNKNOWN coverage)"` and `enforced: false` on `UNKNOWN`; `"Invalidated (violation)"` and `canApprove: false` on `INVALIDATED`; `"Core PLAN_READONLY"` on active `MEDIATED_ONLY`; plus `mutationIgnoreUnknownCoverageLabel`).
  - `evaluatePlanWorkerEligibility` (`N10`: blocks `"pty-cli"` transport and `cli`, `terminal`, `terminal-cli`, `pty`, `pty-cli`, `cli_agent`, `opencode`, `pi` and prefixes `pty:`, `cli:`, `opencode:`, `pi:`, `terminal:`, `cli_agent:`; plus `mutationAllowCliWorkerInPlanMode`).
  - `derivePlanCoverageForProvider(providerKind, executionTransport?)`: grants `"MEDIATED_ONLY"` only for non-PTY `"claude"`; otherwise `"UNKNOWN"`.

### Server & Web UI

- **`apps/server/src/coreBridge/CoreBridgeSession.ts` & `CoreBridgeService.ts`**: Added `planSessionId` to `proposeEffect`, added `openPlanSession` (enforcing `N10` and deriving/clamping `coverageStatus` server-side), `getPlanSession`, `invalidatePlanSession`, `closePlanSession`.
- **`apps/server/src/security/PlanModeEnforcement.ts`** (zero `node:child_process` imports per `PH-07`): `assertPlanWorkerEligible`, `captureOutOfPlanWorktreeHashes` (cycle-guarded `(dev, ino)` walk, case-insensitive skipped dirs and Windows `planPath` exclusion, non-following symlink/junction hashing), and `verifyTurnEndOutOfPlanDiff` (`N9`, invoking Core `invalidate_plan_session` with `PLAN_PROFILE_VIOLATION` plus `skipTurnEndOutOfPlanDiff` mutation control).
- **`apps/server/src/orchestration-v2/RuntimePolicy.ts`**: Infers `executionTransport`, enforces `assertPlanWorkerEligible` (`N10`), clamps `runtimeMode` to `"approval-required"` in `interactionMode: "plan"` (preventing `full-access` / `allowBypassPermissions: true` on `skip` projects), fails closed if Core's thread plan session is `INVALIDATED`, and passes active `planSessionId` into S1 `proposeEffect`.
- **`apps/server/src/security/approvalHttp.ts`**: Added authenticated `/api/core/plan/open`, `/api/core/plan/status`, `/api/core/plan/invalidate`, `/api/core/plan/close` routes with hoisted schemas, `N10` worker refusal (`403`), server-side `coverageStatus` clamping, and `cache-control: private, no-store` / `x-content-type-options: nosniff`.
- **`apps/web/src/components/chat/ComposerFooterControls.tsx` & `ProposedPlanCard.tsx`**: Extended with optional `planEnforcement` and `onApprovePlan` props while preserving all `L-01` defaults when omitted; renders `COV-07` (`Not enforced (UNKNOWN coverage)`), `Core PLAN_READONLY`, and `INVALIDATED` `role="alert"` + disabled Approve button.
