import * as Schema from "effect/Schema";

import {
  APPROVAL_CLAIM_TEMPLATES,
  APPROVAL_NOT_CLAIMED_TEMPLATES,
  ApprovalDisplayLevel,
  ApprovalLevel,
  CoreOperatingMode,
  LedgerVerifyReportSchema,
  type LedgerVerifyReport,
} from "./approvalPrimitives.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PemProviderIdSchema = Schema.Literals(["claude", "codex", "acp", "opencode", "pi"]);
export type PemProviderId = typeof PemProviderIdSchema.Type;

export const PemCellStatusSchema = Schema.Literals(["PASS", "FAIL", "EXCLUDED"]);
export type PemCellStatus = typeof PemCellStatusSchema.Type;

export const R1_REQUIRED_PEM_CELL_IDS = [
  "PEM-CLA-01",
  "PEM-CLA-02",
  "PEM-CLA-03",
  "PEM-CLA-04",
  "PEM-CLA-05",
  "PEM-CDX-01",
  "PEM-CDX-02",
  "PEM-CDX-03",
  "PEM-CDX-04",
  "PEM-CDX-05",
  "PEM-CDX-06",
  "PEM-ACP-01",
  "PEM-ACP-02",
  "PEM-ACP-03",
  "PEM-GEN-01",
  "PEM-GEN-02",
  "PEM-GEN-03",
  "PEM-GEN-04",
] as const;

export const R1_DECISION_PEM_CELL_IDS = [
  "PEM-CLA-01",
  "PEM-CLA-02",
  "PEM-CLA-03",
  "PEM-CLA-04",
  "PEM-CLA-05",
  "PEM-CDX-01",
  "PEM-CDX-02",
  "PEM-CDX-03",
  "PEM-CDX-04",
  "PEM-CDX-05",
  "PEM-CDX-06",
  "PEM-ACP-01",
  "PEM-ACP-02",
  "PEM-ACP-03",
] as const;

export const R1_GRANT_PEM_CELL_IDS = [
  "PEM-GEN-01",
  "PEM-GEN-02",
  "PEM-GEN-03",
  "PEM-GEN-04",
] as const;

export const R1PemCellIdSchema = Schema.Literals([...R1_REQUIRED_PEM_CELL_IDS]);
export type R1PemCellId = typeof R1PemCellIdSchema.Type;

const DEFAULT_CELL_METADATA: Readonly<
  Record<R1PemCellId, { readonly provider: PemProviderId; readonly operationLabel: string }>
> = {
  "PEM-CLA-01": { provider: "claude", operationLabel: "Claude file read and edit (PreToolUse)" },
  "PEM-CLA-02": { provider: "claude", operationLabel: "Claude Bash launch (PreToolUse)" },
  "PEM-CLA-03": {
    provider: "claude",
    operationLabel: "Claude WebFetch/WebSearch (PreToolUse)",
  },
  "PEM-CLA-04": { provider: "claude", operationLabel: "Claude Zain MCP tool calls (PreToolUse)" },
  "PEM-CLA-05": {
    provider: "claude",
    operationLabel: "Claude subagent inherited tool checks (PreToolUse)",
  },
  "PEM-CDX-01": {
    provider: "codex",
    operationLabel: "Codex command execution approval (untrusted policy)",
  },
  "PEM-CDX-02": { provider: "codex", operationLabel: "Codex file change / patch approval" },
  "PEM-CDX-03": { provider: "codex", operationLabel: "Codex permission escalation approval" },
  "PEM-CDX-04": {
    provider: "codex",
    operationLabel: "Codex repeated command re-approval without cache",
  },
  "PEM-CDX-05": {
    provider: "codex",
    operationLabel: "Codex approval response normalization (no session allowance)",
  },
  "PEM-CDX-06": { provider: "codex", operationLabel: "Codex isolated CODEX_HOME and MCP config" },
  "PEM-ACP-01": { provider: "acp", operationLabel: "ACP fs/* client methods via Core" },
  "PEM-ACP-02": {
    provider: "acp",
    operationLabel: "ACP terminal/create launch via Core",
  },
  "PEM-ACP-03": {
    provider: "acp",
    operationLabel: "ACP session/request_permission without client cache",
  },
  "PEM-GEN-01": {
    provider: "claude",
    operationLabel: "Core grant revocation stops execution and restarts cached sessions",
  },
  "PEM-GEN-02": { provider: "codex", operationLabel: "Core grant expiry enforced on dispatch" },
  "PEM-GEN-03": {
    provider: "acp",
    operationLabel: "Core restart fencing epoch invalidates prior grants",
  },
  "PEM-GEN-04": {
    provider: "claude",
    operationLabel: "One-time (once) grant consumed after single dispatch",
  },
};

export const PemQualificationCellSchema = Schema.Struct({
  cellId: R1PemCellIdSchema,
  provider: PemProviderIdSchema,
  operationLabel: TrimmedNonEmptyString,
  status: PemCellStatusSchema,
  evidenceRef: TrimmedNonEmptyString,
});
export type PemQualificationCell = typeof PemQualificationCellSchema.Type;

export const R1SubsystemQualificationSchema = Schema.Struct({
  outcomesQualified: Schema.Boolean,
  coverageQualified: Schema.Boolean,
  ledgerQualified: Schema.Boolean,
  browserBlockedInR1: Schema.Boolean,
  reviewQualified: Schema.Boolean,
});
export type R1SubsystemQualification = typeof R1SubsystemQualificationSchema.Type;

export const R1BoundedClaimsInputSchema = Schema.Struct({
  coreMode: CoreOperatingMode,
  enrolled: Schema.Boolean,
  activeLevel: ApprovalDisplayLevel,
  downgradedFrom: Schema.optionalKey(ApprovalLevel),
  ledgerIntegrity: Schema.optionalKey(LedgerVerifyReportSchema),
  cells: Schema.Array(PemQualificationCellSchema),
  subsystems: R1SubsystemQualificationSchema,
});
export type R1BoundedClaimsInput = typeof R1BoundedClaimsInputSchema.Type;

export const R1ClaimClauseIdSchema = Schema.Literals([
  "decisions",
  "grants",
  "approvals",
  "outcomes",
  "coverage",
  "ledger",
  "browser",
  "review",
]);
export type R1ClaimClauseId = typeof R1ClaimClauseIdSchema.Type;

export const R1ClaimClauseSchema = Schema.Struct({
  number: Schema.Number,
  id: R1ClaimClauseIdSchema,
  title: TrimmedNonEmptyString,
  claimed: Schema.Boolean,
  text: TrimmedNonEmptyString,
});
export type R1ClaimClause = typeof R1ClaimClauseSchema.Type;

export const R1BoundedClaimsStatementSchema = Schema.Struct({
  releaseTier: Schema.Literal("R1"),
  releaseName: Schema.Literal("Zain Trusted Starter"),
  platform: Schema.Literal("Windows x64"),
  coreMode: CoreOperatingMode,
  enrolled: Schema.Boolean,
  activeLevel: ApprovalDisplayLevel,
  approvalClaimText: TrimmedNonEmptyString,
  approvalNotClaimed: TrimmedNonEmptyString,
  downgradedFrom: Schema.optionalKey(ApprovalLevel),
  passingCellIds: Schema.Array(R1PemCellIdSchema),
  failingCellIds: Schema.Array(R1PemCellIdSchema),
  excludedCellIds: Schema.Array(R1PemCellIdSchema),
  claimedOperations: Schema.Array(TrimmedNonEmptyString),
  unclaimedOperations: Schema.Array(TrimmedNonEmptyString),
  clauses: Schema.Array(R1ClaimClauseSchema),
  notClaimed: Schema.Array(TrimmedNonEmptyString),
  shortSummary: TrimmedNonEmptyString,
  renderedText: TrimmedNonEmptyString,
});
export type R1BoundedClaimsStatement = typeof R1BoundedClaimsStatementSchema.Type;

export const R1_BASE_NOT_CLAIMED =
  "protection against a compromised Zain Server, same-user malware, processes escaping via system services, network effects of shells, or anything on macOS/Linux.";

export interface GenerateR1BoundedClaimsOptions {
  /** Test-only CLM-01 mutation control: emits static claims regardless of failing cells. */
  readonly mutationStaticClaimText?: boolean | undefined;
  /** Test-only CLM-02 mutation control: forces fixed A1 wording regardless of active level. */
  readonly mutationFixedA1Template?: boolean | undefined;
}

const GRANT_CELL_SET: ReadonlySet<R1PemCellId> = new Set(R1_GRANT_PEM_CELL_IDS);

function normalizeCellsFailClosed(
  cells: ReadonlyArray<PemQualificationCell>,
): ReadonlyArray<PemQualificationCell> {
  const byId = new Map<R1PemCellId, PemQualificationCell>();
  for (const cell of cells) {
    const existing = byId.get(cell.cellId);
    // If duplicate cell IDs appear and either is non-PASS, stay fail-closed.
    if (!existing || cell.status !== "PASS") {
      byId.set(cell.cellId, cell);
    }
  }
  return R1_REQUIRED_PEM_CELL_IDS.map((cellId) => {
    const present = byId.get(cellId);
    if (present) {
      return present;
    }
    const defaults = DEFAULT_CELL_METADATA[cellId];
    return {
      cellId,
      provider: defaults.provider,
      operationLabel: defaults.operationLabel,
      status: "FAIL",
      evidenceRef: "missing-manifest-entry",
    } satisfies PemQualificationCell;
  });
}

function isLedgerIntegrityReportHealthy(report: LedgerVerifyReport | undefined): boolean {
  if (!report) {
    return true;
  }
  return (
    report.valid &&
    report.anchorStatus !== "DIVERGED_PREFIX_REWRITTEN" &&
    report.anchorStatus !== "DIVERGED_TRUNCATED_BELOW_ANCHOR" &&
    report.anchorStatus !== "ANCHOR_SIGNATURE_INVALID"
  );
}

function formatLedgerLiveNote(report: LedgerVerifyReport | undefined): string {
  if (!report) {
    return "";
  }
  if (!isLedgerIntegrityReportHealthy(report)) {
    return ` LIVE LEDGER ALERT (${report.anchorStatus}): chain or external anchor verification failed.`;
  }
  if (report.anchorStatus === "ANCHORED_COMPLETE") {
    return ` Live state: anchored cleanly through seq #${report.anchoredThroughSeq}.`;
  }
  if (report.anchorStatus === "ANCHORED_PARTIAL") {
    const start = report.unanchoredStartSeq ?? report.anchoredThroughSeq + 1;
    const end = report.unanchoredEndSeq ?? report.headSeq;
    return ` Live state: anchored through seq #${report.anchoredThroughSeq}; unanchored interval seq #${start}..#${end} (${report.unanchoredEventCount} events).`;
  }
  return ` Live state: unanchored (${report.headSeq} events in local chain only).`;
}

/**
 * Generates the authoritative `21 §3` R1 bounded-claims statement strictly from passing
 * `18 §4` qualification cells and the live `17 §4.5` active approval level.
 */
export function generateR1BoundedClaimsStatement(
  input: R1BoundedClaimsInput,
  options?: GenerateR1BoundedClaimsOptions,
): R1BoundedClaimsStatement {
  const normalizedCells = normalizeCellsFailClosed(input.cells);
  const passingCellIds: Array<R1PemCellId> = [];
  const failingCellIds: Array<R1PemCellId> = [];
  const excludedCellIds: Array<R1PemCellId> = [];

  for (const cell of normalizedCells) {
    if (cell.status === "PASS") {
      passingCellIds.push(cell.cellId);
    } else if (cell.status === "EXCLUDED") {
      excludedCellIds.push(cell.cellId);
    } else {
      failingCellIds.push(cell.cellId);
    }
  }

  const decisionCells = normalizedCells.filter((cell) => !GRANT_CELL_SET.has(cell.cellId));
  const grantCells = normalizedCells.filter((cell) => GRANT_CELL_SET.has(cell.cellId));

  const useStaticMutation = options?.mutationStaticClaimText === true;
  const effectiveApprovalLevel: ApprovalDisplayLevel =
    options?.mutationFixedA1Template === true ? "A1" : input.activeLevel;
  const approvalClaimText = APPROVAL_CLAIM_TEMPLATES[effectiveApprovalLevel];
  const approvalNotClaimed = APPROVAL_NOT_CLAIMED_TEMPLATES[effectiveApprovalLevel];

  const enforceActive = input.coreMode === "ENFORCE";
  const claimedOperations: Array<string> = [];
  const unclaimedOperations: Array<string> = [];

  for (const cell of decisionCells) {
    if (useStaticMutation || (enforceActive && cell.status === "PASS")) {
      claimedOperations.push(cell.operationLabel);
    } else {
      unclaimedOperations.push(cell.operationLabel);
    }
  }

  const failingDecisionCells = decisionCells.filter((cell) => cell.status !== "PASS");
  const failingGrantCells = grantCells.filter((cell) => cell.status !== "PASS");
  const grantsQualified = enforceActive && failingGrantCells.length === 0;

  let decisionsText: string;
  if (useStaticMutation) {
    decisionsText = `Zain Core decides, before execution: ${decisionCells.map((c) => c.operationLabel).join("; ")}. Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.`;
  } else if (!enforceActive) {
    decisionsText =
      "Enforcement suspended because Core mode is OBSERVE (audit logging only; no pre-execution blocking). Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.";
  } else if (claimedOperations.length === 0) {
    decisionsText = `No provider decision cells are currently qualified (${failingDecisionCells.length} decision cells failing/withheld). Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.`;
  } else {
    const withheldSummary =
      failingDecisionCells.length > 0
        ? ` Withheld (${failingDecisionCells.map((c) => c.cellId).join(", ")} failing qualification).`
        : "";
    decisionsText = `Zain Core decides, before execution: ${claimedOperations.join("; ")}.${withheldSummary} Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.`;
  }

  const grantsText =
    useStaticMutation || grantsQualified
      ? "approvals and grants are scoped, expire, and stop working after revocation or a Core restart epoch."
      : !enforceActive
        ? "Grant enforcement suspended because Core mode is OBSERVE."
        : `Withheld: grant lifecycle qualification incomplete (${failingGrantCells.map((c) => c.cellId).join(", ")}).`;

  const downgradeClause = input.downgradedFrom ? ` (downgraded from ${input.downgradedFrom})` : "";
  const approvalsText = `${approvalClaimText} [Active level: ${effectiveApprovalLevel}${downgradeClause}]`;

  const outcomesClaimed = input.subsystems.outcomesQualified;
  const outcomesText = outcomesClaimed
    ? "interrupted operations are recorded as UNKNOWN unless an operation-specific receipt proves APPLIED or NOT_APPLIED (17 §1); Zain does not retry them automatically."
    : "Withheld: reconciliation contract qualification incomplete.";

  const coverageClaimed = input.subsystems.coverageQualified;
  const coverageText = coverageClaimed
    ? "when an agent runs a shell, interpreter or test runner, Zain cannot observe what that process does; this is shown as UNKNOWN. R1 makes no mission completion decision."
    : "Withheld: coverage tracking qualification incomplete.";

  const ledgerValid = isLedgerIntegrityReportHealthy(input.ledgerIntegrity);
  const ledgerClaimed = input.subsystems.ledgerQualified && ledgerValid;
  const ledgerText = ledgerClaimed
    ? `tamper-evident against corruption; anchored history verifiable against signed anchors; the unanchored recent interval is shown and is not protected against a same-user attacker.${formatLedgerLiveNote(input.ledgerIntegrity)}`
    : `Withheld: ledger or anchor integrity not currently verified.${formatLedgerLiveNote(input.ledgerIntegrity)}`;

  const browserClaimed = input.subsystems.browserBlockedInR1;
  const browserText = browserClaimed
    ? "agents cannot drive the browser in this release."
    : "Withheld: browser containment status not verified.";

  const reviewClaimed = input.subsystems.reviewQualified;
  const reviewText = reviewClaimed
    ? "delegated review on qualified routes reads only the approved snapshot; it is advisory, not acceptance authority."
    : "Withheld: delegated review snapshot isolation qualification incomplete.";

  const clauses: Array<R1ClaimClause> = [
    {
      number: 1,
      id: "decisions",
      title: "Decisions (18 §4)",
      claimed: useStaticMutation || (enforceActive && claimedOperations.length > 0),
      text: decisionsText,
    },
    {
      number: 2,
      id: "grants",
      title: "Grants (C-28)",
      claimed: useStaticMutation || grantsQualified,
      text: grantsText,
    },
    {
      number: 3,
      id: "approvals",
      title: "Approvals (17 §4.5)",
      claimed: input.enrolled && effectiveApprovalLevel !== "UNENROLLED",
      text: approvalsText,
    },
    {
      number: 4,
      id: "outcomes",
      title: "Outcomes (17 §1)",
      claimed: outcomesClaimed,
      text: outcomesText,
    },
    {
      number: 5,
      id: "coverage",
      title: "Coverage (17 §2)",
      claimed: coverageClaimed,
      text: coverageText,
    },
    {
      number: 6,
      id: "ledger",
      title: "Ledger (17 §5)",
      claimed: ledgerClaimed,
      text: ledgerText,
    },
    {
      number: 7,
      id: "browser",
      title: "Browser (R1 boundary)",
      claimed: browserClaimed,
      text: browserText,
    },
    {
      number: 8,
      id: "review",
      title: "Review (K-04/K-08)",
      claimed: reviewClaimed,
      text: reviewText,
    },
  ];

  const notClaimed: Array<string> = [
    R1_BASE_NOT_CLAIMED,
    `Approval level ${effectiveApprovalLevel} boundary: ${approvalNotClaimed}.`,
  ];
  if (!enforceActive) {
    notClaimed.push("Core OBSERVE mode: pre-execution blocking is disabled across all providers.");
  }
  for (const cell of normalizedCells) {
    if (cell.status !== "PASS") {
      notClaimed.push(`Withheld (${cell.cellId} ${cell.status}): ${cell.operationLabel}.`);
    }
  }
  if (!ledgerValid) {
    notClaimed.push("Ledger integrity: verification failed or anchor diverged.");
  }

  const headerPrefix = enforceActive
    ? "Zain Trusted Starter (Windows x64). What Zain claims:"
    : "[OBSERVE MODE: ENFORCEMENT SUSPENDED] Zain Trusted Starter (Windows x64). Current posture:";

  const renderedLines = [
    headerPrefix,
    ...clauses.map((clause) => `${clause.number}. ${clause.title}: ${clause.text}`),
    "Not claimed:",
    ...notClaimed.map((line) => `- ${line}`),
  ];

  const totalCells = normalizedCells.length;
  const shortSummary = !enforceActive
    ? `OBSERVE MODE · Enforcement suspended · Level ${effectiveApprovalLevel}`
    : failingCellIds.length === 0 && excludedCellIds.length === 0 && ledgerValid
      ? `R1 Trusted Starter · ${passingCellIds.length}/${totalCells} PEM cells qualified · Level ${effectiveApprovalLevel}`
      : `R1 Degraded · ${passingCellIds.length}/${totalCells} PEM cells qualified (${failingCellIds.length + excludedCellIds.length} withheld) · Level ${effectiveApprovalLevel}`;

  return {
    releaseTier: "R1",
    releaseName: "Zain Trusted Starter",
    platform: "Windows x64",
    coreMode: input.coreMode,
    enrolled: input.enrolled,
    activeLevel: effectiveApprovalLevel,
    approvalClaimText,
    approvalNotClaimed,
    ...(input.downgradedFrom ? { downgradedFrom: input.downgradedFrom } : {}),
    passingCellIds,
    failingCellIds,
    excludedCellIds,
    claimedOperations,
    unclaimedOperations,
    clauses,
    notClaimed,
    shortSummary,
    renderedText: renderedLines.join("\n"),
  };
}

/**
 * Verifies CLM-01 (no failing PEM cell claimed), CLM-02 (exact active-level 17 §4.5 wording),
 * and R1 bounded-claims invariants (untrusted workers disclosed, no macOS/Linux/mission overclaim).
 */
export function verifyR1BoundedClaimsCompliance(
  statement: R1BoundedClaimsStatement,
  input: R1BoundedClaimsInput,
): { readonly ok: boolean; readonly violations: ReadonlyArray<string> } {
  const violations: Array<string> = [];
  const normalizedCells = normalizeCellsFailClosed(input.cells);
  const failingCells = normalizedCells.filter((cell) => cell.status !== "PASS");
  const failingDecisionCells = failingCells.filter((cell) => !GRANT_CELL_SET.has(cell.cellId));
  const failingGrantCells = failingCells.filter((cell) => GRANT_CELL_SET.has(cell.cellId));

  const decisionsClause = statement.clauses.find((clause) => clause.id === "decisions");
  const grantsClause = statement.clauses.find((clause) => clause.id === "grants");
  const approvalsClause = statement.clauses.find((clause) => clause.id === "approvals");
  const ledgerClause = statement.clauses.find((clause) => clause.id === "ledger");

  // CLM-01: no failing/excluded PEM cell may appear in claimedOperations or Clause 1 positive claims.
  const claimedOpsSet = new Set(statement.claimedOperations);
  for (const cell of failingDecisionCells) {
    if (claimedOpsSet.has(cell.operationLabel)) {
      violations.push(
        `CLM-01 violation: failing cell ${cell.cellId} (${cell.operationLabel}) appeared in claimedOperations`,
      );
    }
    if (decisionsClause && decisionsClause.text.includes(cell.operationLabel)) {
      violations.push(
        `CLM-01 violation: failing cell ${cell.cellId} (${cell.operationLabel}) appeared in decisions clause text`,
      );
    }
  }
  const allDecisionCellsFailed = decisionCellsCountFailClosed(normalizedCells);
  if (allDecisionCellsFailed && decisionsClause?.claimed) {
    violations.push(
      "CLM-01 violation: decisions clause marked claimed despite zero passing decision cells",
    );
  }
  if (failingGrantCells.length > 0 && grantsClause?.claimed) {
    violations.push(
      `CLM-01 violation: grant lifecycle clause marked claimed while ${failingGrantCells.map((c) => c.cellId).join(", ")} failed`,
    );
  }
  if (input.coreMode === "OBSERVE" && (decisionsClause?.claimed || grantsClause?.claimed)) {
    violations.push("CLM-01 violation: enforcement clauses marked claimed during OBSERVE mode");
  }
  if (
    (!input.subsystems.ledgerQualified || !isLedgerIntegrityReportHealthy(input.ledgerIntegrity)) &&
    ledgerClause?.claimed
  ) {
    violations.push(
      "CLM-01 violation: ledger clause marked claimed despite invalid or unqualified ledger integrity",
    );
  }

  // CLM-02: exact §17.4.5 claim template matches activeLevel and never leaks another level's template.
  const expectedTemplate = APPROVAL_CLAIM_TEMPLATES[input.activeLevel];
  if (statement.activeLevel !== input.activeLevel) {
    violations.push(
      `CLM-02 violation: statement.activeLevel (${statement.activeLevel}) !== input.activeLevel (${input.activeLevel})`,
    );
  }
  if (statement.approvalClaimText !== expectedTemplate) {
    violations.push(
      `CLM-02 violation: approvalClaimText does not match exact ${input.activeLevel} template`,
    );
  }
  if (!approvalsClause || !approvalsClause.text.includes(expectedTemplate)) {
    violations.push(
      `CLM-02 violation: approvals clause missing exact ${input.activeLevel} template`,
    );
  }
  const allLevels: ReadonlyArray<ApprovalDisplayLevel> = ["A1", "A2", "A3", "UNENROLLED"];
  for (const level of allLevels) {
    if (
      level !== input.activeLevel &&
      approvalsClause?.text.includes(APPROVAL_CLAIM_TEMPLATES[level])
    ) {
      violations.push(
        `CLM-02 violation: approvals clause leaked ${level} template while ${input.activeLevel} is active`,
      );
    }
  }

  // Bounded-claims boundary invariants (21 §3)
  if (!statement.renderedText.includes(R1_BASE_NOT_CLAIMED)) {
    violations.push("Boundary violation: missing R1_BASE_NOT_CLAIMED disclosure");
  }
  if (
    !statement.renderedText.includes(
      "OpenCode, Pi and CLI agents in terminals are untrusted workers.",
    )
  ) {
    violations.push("Boundary violation: missing untrusted worker disclosure");
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

function decisionCellsCountFailClosed(
  normalizedCells: ReadonlyArray<PemQualificationCell>,
): boolean {
  return normalizedCells
    .filter((cell) => !GRANT_CELL_SET.has(cell.cellId))
    .every((cell) => cell.status !== "PASS");
}
