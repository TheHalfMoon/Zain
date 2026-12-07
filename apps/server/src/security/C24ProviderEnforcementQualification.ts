/**
 * C-24 R2 Provider Enforcement Matrix (`18 §1`): R1 excludes OpenCode/Pi; C-24 fails closed to
 * `EXCLUDED` on missing PEM evidence and marks shell/subagent descendants `UNKNOWN-COV` (`17 §2`).
 */

export type C24ProviderId = "claude" | "codex" | "acp" | "opencode" | "pi";

export type C24OperationKey =
  | "file_read"
  | "file_write_edit"
  | "shell_command"
  | "network_web_fetch"
  | "mcp_tool_calls"
  | "subagent_spawn"
  | "permission_mode_change"
  | "approval_caching"
  | "plan_mode_readonly";

export type C24CellClassification = "ENFORCED" | "UNKNOWN-COV" | "EXCLUDED" | "N/A";

export interface C24MatrixCell {
  readonly cellId: string;
  readonly provider: C24ProviderId;
  readonly operation: C24OperationKey;
  readonly classification: C24CellClassification;
  readonly operationLabel: string;
  readonly coverageNote: string;
  readonly requiredPemTests: ReadonlyArray<string>;
  readonly evidenceRef: string;
}

export const C24_PROVIDERS: ReadonlyArray<C24ProviderId> = [
  "claude",
  "codex",
  "acp",
  "opencode",
  "pi",
];

export const C24_OPERATIONS: ReadonlyArray<C24OperationKey> = [
  "file_read",
  "file_write_edit",
  "shell_command",
  "network_web_fetch",
  "mcp_tool_calls",
  "subagent_spawn",
  "permission_mode_change",
  "approval_caching",
  "plan_mode_readonly",
];

const R1_CLAUDE_EVIDENCE = "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts";
const R1_CODEX_EVIDENCE = "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts";
const R1_ACP_EVIDENCE = "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts";
const C24_EVIDENCE = "apps/server/src/security/Wave2C13C24OpenCodePiQualification.test.ts";

export const C24_R2_PROVIDER_ENFORCEMENT_MATRIX: ReadonlyArray<C24MatrixCell> = [
  // Claude (Agent SDK, API key)
  {
    cellId: "CLAUDE-FILE-READ",
    provider: "claude",
    operation: "file_read",
    classification: "ENFORCED",
    operationLabel: "PreToolUse on Read/Grep/Glob routed through Core",
    coverageNote: "Every tool invocation reaches PreToolUse before execution.",
    requiredPemTests: ["PEM-CLA-01", "CC-T01"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-FILE-WRITE",
    provider: "claude",
    operation: "file_write_edit",
    classification: "ENFORCED",
    operationLabel: "PreToolUse on Write/Edit routed through Core",
    coverageNote: "Decision enforced by Core; writes confined via FsGate.",
    requiredPemTests: ["PEM-CLA-01", "CC-T02"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-SHELL",
    provider: "claude",
    operation: "shell_command",
    classification: "UNKNOWN-COV",
    operationLabel: "PreToolUse Bash launch decision enforced; descendants UNKNOWN",
    coverageNote:
      "Bash launch is Core-decided, but descendant subprocess effects have UNKNOWN coverage (17 §2).",
    requiredPemTests: ["PEM-CLA-01", "CC-T01"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-NETWORK",
    provider: "claude",
    operation: "network_web_fetch",
    classification: "ENFORCED",
    operationLabel: "PreToolUse WebFetch/WebSearch routed through Core",
    coverageNote: "Local tool egress is Core-mediated; model-side provider search is external.",
    requiredPemTests: ["PEM-CLA-01"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-MCP",
    provider: "claude",
    operation: "mcp_tool_calls",
    classification: "ENFORCED",
    operationLabel: "PreToolUse mcp__* routed through Core",
    coverageNote: "Only Zain-injected MCP tools run with settingSources: [].",
    requiredPemTests: ["PEM-CLA-01", "PEM-CLA-04"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-SUBAGENT",
    provider: "claude",
    operation: "subagent_spawn",
    classification: "UNKNOWN-COV",
    operationLabel:
      "Subagent tool calls pass PreToolUse with isolated principal; nested context UNKNOWN",
    coverageNote:
      "Tool calls reach PreToolUse, while subagent internal context coverage is UNKNOWN.",
    requiredPemTests: ["PEM-CLA-01", "PEM-CLA-04"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-PERM-MODE",
    provider: "claude",
    operation: "permission_mode_change",
    classification: "ENFORCED",
    operationLabel: "SDK permissionMode fixed to default; Core controls policy mode",
    coverageNote:
      "Mode changes require Core policy compilation and WebAuthn/TOTP assertion when enrolled.",
    requiredPemTests: ["PEM-CLA-02", "PEM-CLA-03"],
    evidenceRef: R1_CLAUDE_EVIDENCE,
  },
  {
    cellId: "CLAUDE-CACHE",
    provider: "claude",
    operation: "approval_caching",
    classification: "ENFORCED",
    operationLabel: "No provider allow rules or settingSources; grants cached only in Core",
    coverageNote: "Revocation or epoch bump restarts cached Claude sessions (PEM-GEN-01..04).",
    requiredPemTests: ["PEM-CLA-02", "PEM-GEN-01", "PEM-GEN-03"],
    evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
  },
  {
    cellId: "CLAUDE-PLAN",
    provider: "claude",
    operation: "plan_mode_readonly",
    classification: "ENFORCED",
    operationLabel: "Plan mode enforced by PreToolUse + Core PLAN_READONLY",
    coverageNote: "Writes and exec effects denied in Core PLAN_READONLY mode.",
    requiredPemTests: ["PEM-CLA-01"],
    evidenceRef: "apps/server/src/security/Wave2C12PlanModeEnforced.test.ts",
  },

  // Codex (app-server)
  {
    cellId: "CODEX-FILE-READ",
    provider: "codex",
    operation: "file_read",
    classification: "UNKNOWN-COV",
    operationLabel: "Known-safe reads auto-run inside Codex workspace-write sandbox",
    coverageNote:
      "Codex-internal read heuristics do not always issue requestApproval callbacks (UNKNOWN coverage).",
    requiredPemTests: ["PEM-CDX-01", "PEM-CDX-06"],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-FILE-WRITE",
    provider: "codex",
    operation: "file_write_edit",
    classification: "ENFORCED",
    operationLabel: "fileChange/requestApproval and applyPatchApproval routed through Core",
    coverageNote: "All write approvals go through Core propose/dispatch before affirmative reply.",
    requiredPemTests: ["PEM-CDX-02", "PEM-CDX-05"],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-SHELL",
    provider: "codex",
    operation: "shell_command",
    classification: "UNKNOWN-COV",
    operationLabel: "commandExecution/requestApproval decision enforced; descendants UNKNOWN",
    coverageNote:
      "Codex command launch goes through Core, while shell descendants remain UNKNOWN (17 §2).",
    requiredPemTests: ["PEM-CDX-01", "PEM-CDX-05"],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-NETWORK",
    provider: "codex",
    operation: "network_web_fetch",
    classification: "UNKNOWN-COV",
    operationLabel: "Server-side web search controlled by sandbox network setting",
    coverageNote: "Provider-side search operates outside Zain local tool hooks (UNKNOWN coverage).",
    requiredPemTests: ["PEM-CDX-06"],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-MCP",
    provider: "codex",
    operation: "mcp_tool_calls",
    classification: "ENFORCED",
    operationLabel: "Isolated CODEX_HOME strips ambient MCP servers; Zain MCP tools Core-mediated",
    coverageNote: "Third-party MCP servers are excluded in mediated CODEX_HOME.",
    requiredPemTests: ["PEM-CDX-03", "PEM-CDX-06"],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-SUBAGENT",
    provider: "codex",
    operation: "subagent_spawn",
    classification: "N/A",
    operationLabel: "Not exposed as an independent trusted primitive in Codex app-server",
    coverageNote: "Codex subagent execution is not an independent surface in 18 §1.",
    requiredPemTests: [],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-PERM-MODE",
    provider: "codex",
    operation: "permission_mode_change",
    classification: "ENFORCED",
    operationLabel: "approvalPolicy clamped to untrusted and danger-full-access unreachable",
    coverageNote: "Unsafe CLI flags and config overrides stripped under mediation.",
    requiredPemTests: ["PEM-CDX-01", "PEM-CDX-05"],
    evidenceRef: R1_CODEX_EVIDENCE,
  },
  {
    cellId: "CODEX-CACHE",
    provider: "codex",
    operation: "approval_caching",
    classification: "ENFORCED",
    operationLabel: "Zain never emits ApprovedForSession; grants reside only in Core",
    coverageNote: "Revocation or epoch bump restarts Codex sessions (PEM-GEN-01..04).",
    requiredPemTests: ["PEM-CDX-05", "PEM-GEN-02"],
    evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
  },
  {
    cellId: "CODEX-PLAN",
    provider: "codex",
    operation: "plan_mode_readonly",
    classification: "UNKNOWN-COV",
    operationLabel: "Plan decisions enforced via Core PLAN_READONLY; internal reads UNKNOWN",
    coverageNote:
      "Writes/exec refused in Core PLAN_READONLY; Codex internal read heuristics remain UNKNOWN-COV.",
    requiredPemTests: ["PEM-CDX-02"],
    evidenceRef: "apps/server/src/security/Wave2C12PlanModeEnforced.test.ts",
  },

  // ACP agents
  {
    cellId: "ACP-FILE-READ",
    provider: "acp",
    operation: "file_read",
    classification: "UNKNOWN-COV",
    operationLabel: "fs/read_text_file mediated by Core; agent-internal reads UNKNOWN",
    coverageNote:
      "Client-routed fs/read_text_file is Core-enforced; internal agent reads are UNKNOWN.",
    requiredPemTests: ["PEM-ACP-01"],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-FILE-WRITE",
    provider: "acp",
    operation: "file_write_edit",
    classification: "ENFORCED",
    operationLabel: "ACP fs/write_text_file routed through Core and FsGate",
    coverageNote: "Write paths confined and authorized in Core before execution.",
    requiredPemTests: ["PEM-ACP-01"],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-SHELL",
    provider: "acp",
    operation: "shell_command",
    classification: "UNKNOWN-COV",
    operationLabel: "ACP terminal/create launch enforced by Core; descendants UNKNOWN",
    coverageNote:
      "Terminal spawn is Core-decided while descendant shell processes remain UNKNOWN (17 §2).",
    requiredPemTests: ["PEM-ACP-02"],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-NETWORK",
    provider: "acp",
    operation: "network_web_fetch",
    classification: "UNKNOWN-COV",
    operationLabel: "Agent-internal network activity outside Zain ACP client methods",
    coverageNote:
      "Only ACP permission-prompted network requests traverse Core; internal egress is UNKNOWN.",
    requiredPemTests: ["PEM-ACP-03"],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-MCP",
    provider: "acp",
    operation: "mcp_tool_calls",
    classification: "ENFORCED",
    operationLabel: "Zain MCP tools Core-mediated; ambient agent-configured MCP excluded",
    coverageNote:
      "Third-party ACP MCP configurations are disallowed for qualified trusted sessions.",
    requiredPemTests: ["PEM-ACP-03"],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-SUBAGENT",
    provider: "acp",
    operation: "subagent_spawn",
    classification: "EXCLUDED",
    operationLabel: "Agent-specific subagents excluded unless declared",
    coverageNote: "Excluded from trusted-tier subagent claims unless individually qualified.",
    requiredPemTests: [],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-PERM-MODE",
    provider: "acp",
    operation: "permission_mode_change",
    classification: "ENFORCED",
    operationLabel: "Zain ACP client policy binds Core effective mode",
    coverageNote: "Client adapters cannot escalate permissions above Core policy.",
    requiredPemTests: ["PEM-ACP-03"],
    evidenceRef: R1_ACP_EVIDENCE,
  },
  {
    cellId: "ACP-CACHE",
    provider: "acp",
    operation: "approval_caching",
    classification: "ENFORCED",
    operationLabel: "ACP allow_always normalized to single-use wire decision; cache held in Core",
    coverageNote: "Revocation or epoch bump restarts ACP sessions (PEM-GEN-01..04).",
    requiredPemTests: ["PEM-ACP-03", "PEM-GEN-03"],
    evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
  },
  {
    cellId: "ACP-PLAN",
    provider: "acp",
    operation: "plan_mode_readonly",
    classification: "ENFORCED",
    operationLabel: "ACP Core PEP enforces Core PLAN_READONLY on writes and terminal/create",
    coverageNote: "Agent-internal unmediated tools remain excluded or UNKNOWN per agent.",
    requiredPemTests: ["PEM-ACP-01", "PEM-ACP-02"],
    evidenceRef: R1_ACP_EVIDENCE,
  },

  // OpenCode (C-24 qualified in R2)
  {
    cellId: "OPENCODE-FILE-READ",
    provider: "opencode",
    operation: "file_read",
    classification: "ENFORCED",
    operationLabel: "Mediated OpenCode v1/v2 permission rules set read/glob/grep to ask",
    coverageNote:
      "No upstream allow rules survive when coreRuntimeGrant.mediated is true; requests reach Core.",
    requiredPemTests: ["PEM-OPC-01", "PEM-OPC-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-FILE-WRITE",
    provider: "opencode",
    operation: "file_write_edit",
    classification: "ENFORCED",
    operationLabel: "OpenCode edit rule forced to ask (deny in plan) and routed through Core",
    coverageNote:
      "Mediated OpenCode never auto-allows edits under auto-accept-edits or full-access.",
    requiredPemTests: ["PEM-OPC-01", "PEM-OPC-02", "PEM-OPC-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-SHELL",
    provider: "opencode",
    operation: "shell_command",
    classification: "UNKNOWN-COV",
    operationLabel:
      "OpenCode bash/shell launch forced to ask and Core-mediated; descendants UNKNOWN",
    coverageNote:
      "Shell launch decision is Core-enforced, but descendant subprocess effects have UNKNOWN coverage (17 §2).",
    requiredPemTests: ["PEM-OPC-01", "PEM-OPC-02", "PEM-OPC-03", "PEM-GEN-01"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-NETWORK",
    provider: "opencode",
    operation: "network_web_fetch",
    classification: "ENFORCED",
    operationLabel:
      "OpenCode webfetch/websearch/codesearch rules replaced with ask and routed to Core",
    coverageNote:
      "Upstream network allow rules stripped under Core mediation; Core classifies net.web_fetch.",
    requiredPemTests: ["PEM-OPC-01", "PEM-OPC-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-MCP",
    provider: "opencode",
    operation: "mcp_tool_calls",
    classification: "ENFORCED",
    operationLabel: "OpenCode mcp and zain_* rules forced to ask; foreign zain-* denied",
    coverageNote: "Every Zain MCP tool call triggers permission ask -> Core propose/dispatch.",
    requiredPemTests: ["PEM-OPC-01", "PEM-OPC-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-SUBAGENT",
    provider: "opencode",
    operation: "subagent_spawn",
    classification: "UNKNOWN-COV",
    operationLabel:
      "Child permission inheritance strips allow rules with subagent principal isolation; context UNKNOWN",
    coverageNote:
      "Child session rules remain ask/deny with opencode:subagent:* principal; child internal execution stays UNKNOWN.",
    requiredPemTests: ["PEM-OPC-01", "PEM-OPC-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-PERM-MODE",
    provider: "opencode",
    operation: "permission_mode_change",
    classification: "ENFORCED",
    operationLabel: "Core policy controls OpenCode permission surface across all runtime modes",
    coverageNote: "Mediated full-access and auto-accept-edits cannot override ask rules.",
    requiredPemTests: ["PEM-OPC-01", "PEM-GEN-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-CACHE",
    provider: "opencode",
    operation: "approval_caching",
    classification: "ENFORCED",
    operationLabel:
      "OpenCode always reply eliminated (once only) and v2 local grants cache disabled",
    coverageNote:
      "Core-held grants respect once/session/expiry/epoch and restart OpenCode sessions on revocation.",
    requiredPemTests: ["PEM-OPC-02", "PEM-GEN-01", "PEM-GEN-02", "PEM-GEN-03", "PEM-GEN-04"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "OPENCODE-PLAN",
    provider: "opencode",
    operation: "plan_mode_readonly",
    classification: "EXCLUDED",
    operationLabel: "Plan Mode worker execution refused fail-closed per contracts/planMode.ts",
    coverageNote:
      "OpenCode edit is denied in rules, while Plan Mode orchestration continues to refuse OpenCode workers.",
    requiredPemTests: [],
    evidenceRef: C24_EVIDENCE,
  },

  // Pi (C-24 qualified in R2)
  {
    cellId: "PI-FILE-READ",
    provider: "pi",
    operation: "file_read",
    classification: "ENFORCED",
    operationLabel:
      "Pi extension bypasses read-only short-circuit when Core-mediated and confirms via Core",
    coverageNote:
      "T3_PI_CORE_MEDIATED=1 requires ctx.ui.confirm and Core mediation even for read/grep/ls.",
    requiredPemTests: ["PEM-PI-02", "PEM-PI-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-FILE-WRITE",
    provider: "pi",
    operation: "file_write_edit",
    classification: "ENFORCED",
    operationLabel:
      "Pi auto-accept-edits short-circuit bypassed under Core mediation; writes gated by Core",
    coverageNote:
      "Every write/edit confirmation routes through Core propose/dispatch before confirmation.",
    requiredPemTests: ["PEM-PI-01", "PEM-PI-02", "PEM-PI-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-SHELL",
    provider: "pi",
    operation: "shell_command",
    classification: "UNKNOWN-COV",
    operationLabel: "Pi bash tool_call routed through Core; spawned shell descendants UNKNOWN",
    coverageNote:
      "Command launch requires Core authorization, while child subprocess effects have UNKNOWN coverage (17 §2).",
    requiredPemTests: ["PEM-PI-01", "PEM-PI-02", "PEM-PI-03", "PEM-GEN-01"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-NETWORK",
    provider: "pi",
    operation: "network_web_fetch",
    classification: "ENFORCED",
    operationLabel: "Pi extension fails closed to approval-required and mediates web tools in Core",
    coverageNote:
      "Missing T3_PI_RUNTIME_MODE defaults to approval-required; Core mediation classifies net.web_fetch.",
    requiredPemTests: ["PEM-PI-02", "PEM-PI-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-MCP",
    provider: "pi",
    operation: "mcp_tool_calls",
    classification: "ENFORCED",
    operationLabel: "Pi extension disables isReadOnlyMcpTool bypass when T3_PI_CORE_MEDIATED=1",
    coverageNote: "All mcp__* calls confirm via host RPC and Core propose/dispatch.",
    requiredPemTests: ["PEM-PI-02", "PEM-PI-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-SUBAGENT",
    provider: "pi",
    operation: "subagent_spawn",
    classification: "EXCLUDED",
    operationLabel:
      "Pi subagent approval attribution excluded (approvalsCanOriginateFromSubagents=false)",
    coverageNote: "Pi capabilities do not claim subagent approval isolation in R2.",
    requiredPemTests: [],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-PERM-MODE",
    provider: "pi",
    operation: "permission_mode_change",
    classification: "ENFORCED",
    operationLabel:
      "Pi RPC launch strips inherited env and pins T3_PI_CORE_MEDIATED=1 + approval-required",
    coverageNote:
      "Runtime mode switching in-session is disabled so permission hooks remain immutable.",
    requiredPemTests: ["PEM-PI-02", "PEM-GEN-03"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-CACHE",
    provider: "pi",
    operation: "approval_caching",
    classification: "ENFORCED",
    operationLabel:
      "Pi sessionApprovals local auto-confirm cache removed; grants live in Core only",
    coverageNote:
      "Revocation, expiry, one-time consumption, and epoch restart enforced via Core and GrantLifecycle.",
    requiredPemTests: ["PEM-PI-01", "PEM-GEN-01", "PEM-GEN-02", "PEM-GEN-03", "PEM-GEN-04"],
    evidenceRef: C24_EVIDENCE,
  },
  {
    cellId: "PI-PLAN",
    provider: "pi",
    operation: "plan_mode_readonly",
    classification: "EXCLUDED",
    operationLabel: "Plan Mode worker execution refused fail-closed per contracts/planMode.ts",
    coverageNote:
      "Pi extension gates confirm prompts, while Plan Mode orchestration continues to refuse Pi workers.",
    requiredPemTests: [],
    evidenceRef: C24_EVIDENCE,
  },
];

export interface ResolvedC24MatrixCell extends C24MatrixCell {
  readonly effectiveClassification: C24CellClassification;
  readonly inTrustedTier: boolean;
}

/**
 * `18` `STATUS_RULE`: unverified `ENFORCED` or `UNKNOWN-COV` cells degrade fail-closed to
 * `EXCLUDED` until every listed `requiredPemTests` identifier is in `passingPemTests`.
 */
export function resolveC24TrustedTierCells(
  matrix: ReadonlyArray<C24MatrixCell>,
  passingPemTests: ReadonlySet<string>,
): ReadonlyArray<ResolvedC24MatrixCell> {
  return matrix.map((cell) => {
    const isClaimed = cell.classification === "ENFORCED" || cell.classification === "UNKNOWN-COV";
    const allRequiredPassed =
      cell.requiredPemTests.length > 0 &&
      cell.requiredPemTests.every((testId) => passingPemTests.has(testId));
    const effectiveClassification: C24CellClassification =
      isClaimed && !allRequiredPassed ? "EXCLUDED" : cell.classification;
    const inTrustedTier =
      effectiveClassification === "ENFORCED" || effectiveClassification === "UNKNOWN-COV";
    return {
      ...cell,
      effectiveClassification,
      inTrustedTier,
    };
  });
}

export interface C24MatrixVerificationResult {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<string>;
  readonly trustedTierCount: number;
  readonly excludedCount: number;
}

export function verifyC24ProviderMatrixQualification(
  matrix: ReadonlyArray<C24MatrixCell>,
  passingPemTests: ReadonlySet<string>,
): C24MatrixVerificationResult {
  const violations: Array<string> = [];
  const seenKeys = new Set<string>();

  for (const cell of matrix) {
    const key = `${cell.provider}:${cell.operation}`;
    if (seenKeys.has(key)) {
      violations.push(`Duplicate provider x operation cell: ${key}`);
    }
    seenKeys.add(key);

    if (
      cell.classification !== "ENFORCED" &&
      cell.classification !== "UNKNOWN-COV" &&
      cell.classification !== "EXCLUDED" &&
      cell.classification !== "N/A"
    ) {
      violations.push(`Invalid classification on ${cell.cellId}: ${String(cell.classification)}`);
    }

    if (cell.classification === "ENFORCED" || cell.classification === "UNKNOWN-COV") {
      if (cell.requiredPemTests.length === 0) {
        violations.push(`Cell ${cell.cellId} missing requiredPemTests`);
      }
      if (cell.evidenceRef.trim().length === 0) {
        violations.push(`Cell ${cell.cellId} missing evidenceRef`);
      }
      const missingTests = cell.requiredPemTests.filter((id) => !passingPemTests.has(id));
      if (missingTests.length > 0) {
        violations.push(
          `Cell ${cell.cellId} lacks passing PEM evidence: ${missingTests.join(", ")}`,
        );
      }
    }

    if (cell.operation === "shell_command" && cell.classification === "ENFORCED") {
      violations.push(
        `Shell cell ${cell.cellId} cannot be labelled ENFORCED without UNKNOWN-COV descendant disclaimer`,
      );
    }

    if (cell.operation === "subagent_spawn" && cell.classification === "ENFORCED") {
      violations.push(
        `Subagent cell ${cell.cellId} cannot be labelled ENFORCED without UNKNOWN-COV nested context disclaimer`,
      );
    }
  }

  for (const provider of C24_PROVIDERS) {
    for (const operation of C24_OPERATIONS) {
      const key = `${provider}:${operation}`;
      if (!seenKeys.has(key)) {
        violations.push(`Missing provider x operation cell: ${key}`);
      }
    }
  }

  const resolved = resolveC24TrustedTierCells(matrix, passingPemTests);
  const trustedTierCount = resolved.filter((cell) => cell.inTrustedTier).length;
  const excludedCount = resolved.filter(
    (cell) => cell.effectiveClassification === "EXCLUDED",
  ).length;

  return {
    ok: violations.length === 0,
    violations,
    trustedTierCount,
    excludedCount,
  };
}

export const C24_QUALIFIED_PEM_TESTS: ReadonlySet<string> = new Set([
  "CC-T01",
  "CC-T02",
  "PEM-CLA-01",
  "PEM-CLA-02",
  "PEM-CLA-03",
  "PEM-CLA-04",
  "PEM-CDX-01",
  "PEM-CDX-02",
  "PEM-CDX-03",
  "PEM-CDX-05",
  "PEM-CDX-06",
  "PEM-ACP-01",
  "PEM-ACP-02",
  "PEM-ACP-03",
  "PEM-OPC-01",
  "PEM-OPC-02",
  "PEM-OPC-03",
  "PEM-PI-01",
  "PEM-PI-02",
  "PEM-PI-03",
  "PEM-GEN-01",
  "PEM-GEN-02",
  "PEM-GEN-03",
  "PEM-GEN-04",
]);

/** Runtime check verifying whether a provider x operation cell belongs to the qualified C-24 trusted tier. */
export function isC24ProviderOperationTrusted(
  provider: C24ProviderId,
  operation: C24OperationKey,
  passingPemTests: ReadonlySet<string> = C24_QUALIFIED_PEM_TESTS,
): boolean {
  const cell = resolveC24TrustedTierCells(C24_R2_PROVIDER_ENFORCEMENT_MATRIX, passingPemTests).find(
    (entry) => entry.provider === provider && entry.operation === operation,
  );
  return cell?.inTrustedTier === true;
}
