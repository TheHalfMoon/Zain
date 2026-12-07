# Wave 2C-13 (`C-24`): Provider x Operation Enforcement Matrix Qualification (R2)

- **Date:** `2026-12-07`
- **Branch:** `build/first-working` (above `5f33ddd8`)
- **Task:** `C-24` (`specs/008-wepld-v3-unified-replan/18_PROVIDER_ENFORCEMENT_MATRIX.md`, `SEC-23`, `PR-02`)
- **Qualification Source:** `apps/server/src/security/C24ProviderEnforcementQualification.ts` (`C24_R2_PROVIDER_ENFORCEMENT_MATRIX`, `resolveC24TrustedTierCells`, `verifyC24ProviderMatrixQualification`, `isC24ProviderOperationTrusted`)
- **R1 Scope Parity:** `apps/server/src/security/R1QualificationManifest.ts` remains **untouched**; R1 keeps OpenCode and Pi `EXCLUDED`, and `corepack pnpm run r1:claims:check` passes after `r1:claims:sync` restored markdown table padding in `R1_BOUNDED_CLAIMS_STATEMENT.md`.

---

## 1. Architectural Changes Implemented

### 1.1 Shared Core PEP Boundary & Live Server PEP (`ProviderCorePep`)

1. **`packages/provider-core/src/server/ProviderCorePep.ts`** (exported at `./server/ProviderCorePep` in `packages/provider-core/package.json`):
   - Defines `ProviderCorePepService`, `ProviderCorePepServiceShape`, `PendingProviderCoreProposal`, and `isEnvironmentCoreMediationEnforced(env)` (`ZAIN_REQUIRE_CORE_MEDIATION === "1" || ZAIN_PACKAGED_RELEASE === "1"`).
2. **`apps/server/src/security/GrantLifecycle.ts`**:
   - Widens `AdapterGrantProvider` and `PRINCIPAL_SESSION_PATTERN` to `"claude" | "codex" | "acp" | "opencode" | "pi"` so Core revocation (`propagateGrantRevocation`) and fencing epoch bumps (`propagateFencingEpochBump`) match and restart OpenCode & Pi sessions automatically.
3. **`apps/server/src/security/ProviderApprovalMediation.ts`**:
   - Extends `ProviderApprovalMediationBypassFlags` with test-only `allowSessionApprovalCache` and `allowOpenCodeAlwaysReply`.
   - Exports `normalizeOpenCodePermissionReplyForWire`, `mediateOpenCodeToolApproval`, and `mediatePiToolConfirmation`.
   - Classifies `webfetch`/`websearch`/`codesearch`/`web_fetch`/`web_search` as `net.web_fetch` prior to `toolKind === "read"`, and clamps `:subagent:` principals to `effectiveScope = "once"` (`shouldIssueStandingGrant = false`) in `completeHumanApprovedProviderTool`.
4. **`apps/server/src/security/ProviderCorePepLive.ts`** & **`apps/server/src/server.ts`**:
   - Implements live Core PEP mediation (`proposeEffect`/`dispatchEffect`, WebAuthn/TOTP `approvalSubmission`/`approvedGrantId`/`approvedScopedGrantId` resolution, `registerAdapterGrantInvalidator`, `allocateIsolatedProviderDirSync`, and runtime `isC24ProviderOperationTrusted` check) wired into `layerRuntimeCoreDependencies`.

### 1.2 OpenCode Hardening (`v1` & `v2`)

- **`packages/provider-opencode/src/server/OpenCodeRuntime.ts`**: Removes `"always"` replies (`toOpenCodePermissionReply` emits `"once"` / `"reject"` only); forces `OPENCODE_CONFIG_CONTENT: "{}"` and scrubs ambient `OPENCODE_CONFIG_DIR`/`XDG_CONFIG_HOME` when Core-mediated (unless an explicit `provider-isolation` directory is active).
- **`packages/provider-opencode/src/server/adapter.ts`**:
  - Replaces legacy `"allow"` rules with `"ask"` across `*`, `read`, `glob`, `grep`, `lsp`, `bash`, `edit` (`"deny"` when `interactionMode === "plan"`), `webfetch`, `websearch`, `codesearch`, `external_directory`, `doom_loop`, `mcp` (child sessions strip `"allow"` overrides as well).
  - Routes all permission prompts through `ProviderCorePepService.mediateToolRequest` and `resolveToolApproval`, failing closed (SDK `"reject"`) if `ProviderCorePepService` is missing or refuses under mediation.
  - Fails closed when `ZAIN_REQUIRE_CORE_MEDIATION=1` / `ZAIN_PACKAGED_RELEASE=1` even if `coreRuntimeGrant` is absent (`effectivePolicy`), isolates `OPENCODE_CONFIG_DIR`/`XDG_CONFIG_HOME`, rejects non-`replay://` external `serverUrl` under mediation, applies mediated rules on `forkThread` and `session.created`, classifies `websearch`/`codesearch` as `"command"` before `.includes("search")`, and registers `registerSessionInvalidator`.
- **`packages/provider-opencode/src/server/v2/OpenCode2Server.ts` & `packages/provider-opencode/src/server/v2/adapter.ts`**:
  - Unconditionally deletes `OPENCODE_CONFIG_DIR` & `XDG_CONFIG_HOME` and sets `OPENCODE_CONFIG_CONTENT: "{}"` when mediated via env or `ProviderCorePepService`, and refuses external non-`replay://` `serverUrl` via `withConnection`.
  - Disables `state.grants.push(...)` and forces `"ask"` (`"deny"` for `edit` in `plan` mode) across all tools and `${mcpServerName}_*`, always refreshes `writeRules` on `attachChild` and child `session.created` under mediation, sets `subagentId` even pre-`attachChild`, routes permissions through `ProviderCorePepService`, and registers `registerSessionInvalidator`.

### 1.3 Pi Hardening

- **`packages/provider-pi/src/server/mcpExtensionSource.ts` & `packages/provider-pi/src/server/mcpInjection.ts`**:
  - Defaults `T3_PI_RUNTIME_MODE` fail-closed to `"approval-required"` and bypasses `full-access`, `READ_ONLY_TOOLS`, `isReadOnlyMcpTool`, and `FILE_CHANGE_TOOLS` short-circuits whenever `T3_PI_CORE_MEDIATED === "1"`.
  - Strips `--approve`, `-a`, `--no-approve`, `-na`, `--no-extensions`, `-ne`, `--extension`, and `-e` from `launchArgs`, clears inherited `PI_CODING_AGENT_DIR`, and injects `isolatedAgentDir`, `T3_PI_CORE_MEDIATED="1"`, and `T3_PI_RUNTIME_MODE="approval-required"` when Core-mediated.
- **`packages/provider-pi/src/server/adapter.ts`**:
  - Disables `sessionApprovals` local auto-confirm caching when Core-mediated or by default (`allowSessionApprovalCache` test-only and never honored under mediation).
  - Routes every `confirm` request through `ProviderCorePepService.mediateToolRequest` / `resolveToolApproval`, failing closed (`{ confirmed: false }`) when absent or refused; registers `registerSessionInvalidator` and isolated `PI_CODING_AGENT_DIR` finalizer cleanup.
  - Updates `PiProviderCapabilitiesV2.approvals.supportsFileReadApproval` to `true` (preserving `approvalsCanOriginateFromSubagents: false`), classifies read tools (`read`, `grep`, `find`, `ls`, `tool_search`) as `"file-read"`, and honors `"acceptAlways"` when returned safely via Core wire response.

---

## 2. Qualified R2 Provider x Operation Matrix (`5 x 9 = 45 Cells`)

- **Total Matrix Cells:** `45` (`claude`, `codex`, `acp`, `opencode`, `pi` across `file_read`, `file_write_edit`, `shell_command`, `network_web_fetch`, `mcp_tool_calls`, `subagent_spawn`, `permission_mode_change`, `approval_caching`, `plan_mode_readonly`).
- **Trusted Tier / N/A Cells (`41`):**
  - `ENFORCED`: Claude (`file_read`, `file_write_edit`, `network_web_fetch`, `mcp_tool_calls`, `permission_mode_change`, `approval_caching`, `plan_mode_readonly`), Codex (`file_write_edit`, `mcp_tool_calls`, `permission_mode_change`, `approval_caching`), ACP (`file_write_edit`, `mcp_tool_calls`, `permission_mode_change`, `approval_caching`, `plan_mode_readonly`), OpenCode (`file_read`, `file_write_edit`, `network_web_fetch`, `mcp_tool_calls`, `permission_mode_change`, `approval_caching`), Pi (`file_read`, `file_write_edit`, `network_web_fetch`, `mcp_tool_calls`, `permission_mode_change`, `approval_caching`).
  - `UNKNOWN-COV`: Claude (`shell_command`, `subagent_spawn`), Codex (`file_read`, `shell_command`, `network_web_fetch`, `plan_mode_readonly`), ACP (`file_read`, `shell_command`, `network_web_fetch`), OpenCode (`shell_command`, `subagent_spawn`), Pi (`shell_command`).
  - `N/A`: Codex (`subagent_spawn`).
- **`EXCLUDED` Cells (`4`):** `ACP-SUBAGENT`, `PI-SUBAGENT` (consistent with `approvalsCanOriginateFromSubagents: false`), `OPENCODE-PLAN`, and `PI-PLAN` (consistent with fail-closed `packages/contracts/src/planMode.ts` Plan Mode worker refusal).
- **`STATUS_RULE` Enforcement:** `resolveC24TrustedTierCells` downgrades any cell missing required `PEM-*` test evidence to `EXCLUDED`, and `verifyC24ProviderMatrixQualification` rejects any shell or subagent cell claiming `ENFORCED` without `UNKNOWN-COV` disclaimer.

---

## 3. Build Learning

Eliminating provider-side allow rules and local caches alone leaves a dead-code gap unless adapters fail closed on ambient config directories, inherited env vars, missing `ProviderCorePepService`, and live Core `proposeEffect`/`dispatchEffect`/revocation callbacks across both v1 and v2 transports.
