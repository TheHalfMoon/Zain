import {
  APPROVAL_CLAIM_TEMPLATES,
  APPROVAL_NOT_CLAIMED_TEMPLATES,
  R1_BASE_NOT_CLAIMED,
  generateR1BoundedClaimsStatement,
  verifyR1BoundedClaimsCompliance,
  type ApprovalDisplayLevel,
  type CoreTrustIndicator,
  type GenerateR1BoundedClaimsOptions,
  type PemQualificationCell,
  type R1BoundedClaimsStatement,
  type R1SubsystemQualification,
} from "@thehalfmoon/contracts";
import * as Context from "effect/Context";

export interface R1QualificationManifestData {
  readonly cells: ReadonlyArray<PemQualificationCell>;
  readonly subsystems: R1SubsystemQualification;
  readonly subsystemEvidenceRefs: Readonly<Record<keyof R1SubsystemQualification, string>>;
}

export interface R1QualificationManifestOverrideShape {
  readonly cells?: ReadonlyArray<PemQualificationCell> | undefined;
  readonly subsystems?: R1SubsystemQualification | undefined;
  readonly generatorOptions?: GenerateR1BoundedClaimsOptions | undefined;
}

/** Optional test/qualification override service for `CLM-01` / `CLM-02` verification. */
export class R1QualificationManifestOverride extends Context.Service<
  R1QualificationManifestOverride,
  R1QualificationManifestOverrideShape
>()("zain/security/R1QualificationManifest/R1QualificationManifestOverride") {}

/** Canonical `18 §4` R1 qualification manifest backed by existing server and browser suites. */
export const R1_QUALIFICATION_MANIFEST: R1QualificationManifestData = {
  cells: [
    {
      cellId: "PEM-CLA-01",
      provider: "claude",
      operationLabel: "Claude file read and edit (PreToolUse)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CLA-02",
      provider: "claude",
      operationLabel: "Claude Bash launch (PreToolUse)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CLA-03",
      provider: "claude",
      operationLabel: "Claude WebFetch/WebSearch (PreToolUse)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CLA-04",
      provider: "claude",
      operationLabel: "Claude Zain MCP tool calls (PreToolUse)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CLA-05",
      provider: "claude",
      operationLabel: "Claude subagent inherited tool checks (PreToolUse)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CDX-01",
      provider: "codex",
      operationLabel: "Codex command execution approval (untrusted policy)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CDX-02",
      provider: "codex",
      operationLabel: "Codex file change / patch approval",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CDX-03",
      provider: "codex",
      operationLabel: "Codex permission escalation approval",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CDX-04",
      provider: "codex",
      operationLabel: "Codex repeated command re-approval without cache",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CDX-05",
      provider: "codex",
      operationLabel: "Codex approval response normalization (no session allowance)",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-CDX-06",
      provider: "codex",
      operationLabel: "Codex isolated CODEX_HOME and MCP config",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-ACP-01",
      provider: "acp",
      operationLabel: "ACP fs/* client methods via Core",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-ACP-02",
      provider: "acp",
      operationLabel: "ACP terminal/create launch via Core",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-ACP-03",
      provider: "acp",
      operationLabel: "ACP session/request_permission without client cache",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    },
    {
      cellId: "PEM-GEN-01",
      provider: "claude",
      operationLabel: "Core grant revocation stops execution and restarts cached sessions",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
    },
    {
      cellId: "PEM-GEN-02",
      provider: "codex",
      operationLabel: "Core grant expiry enforced on dispatch",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
    },
    {
      cellId: "PEM-GEN-03",
      provider: "acp",
      operationLabel: "Core restart fencing epoch invalidates prior grants",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
    },
    {
      cellId: "PEM-GEN-04",
      provider: "claude",
      operationLabel: "One-time (once) grant consumed after single dispatch",
      status: "PASS",
      evidenceRef: "apps/server/src/security/Wave2C4GrantLifecycle.test.ts",
    },
  ],
  subsystems: {
    outcomesQualified: true,
    coverageQualified: true,
    ledgerQualified: true,
    browserBlockedInR1: true,
    reviewQualified: true,
  },
  subsystemEvidenceRefs: {
    outcomesQualified: "apps/server/src/security/Wave2C4RecoveryHarness.test.ts",
    coverageQualified: "apps/server/src/security/Wave2C1PolicyAndCoverage.test.ts",
    ledgerQualified: "apps/server/src/security/Wave2C3InboxAndLedgerAnchor.test.ts",
    browserBlockedInR1: "apps/server/src/security/Wave2B2c1ContainmentAndGuards.test.ts",
    reviewQualified: "apps/server/src/review/Wave2C6CodeReviewCoreAndDelegated.test.ts",
  },
};

export function buildLiveR1BoundedClaims(
  trustIndicator: CoreTrustIndicator,
  override?: R1QualificationManifestOverrideShape | undefined,
): R1BoundedClaimsStatement {
  return generateR1BoundedClaimsStatement(
    {
      coreMode: trustIndicator.coreMode,
      enrolled: trustIndicator.enrolled,
      activeLevel: trustIndicator.activeLevel,
      ...(trustIndicator.downgradedFrom !== undefined
        ? { downgradedFrom: trustIndicator.downgradedFrom }
        : {}),
      ledgerIntegrity: trustIndicator.ledgerIntegrity,
      cells: override?.cells ?? R1_QUALIFICATION_MANIFEST.cells,
      subsystems: override?.subsystems ?? R1_QUALIFICATION_MANIFEST.subsystems,
    },
    override?.generatorOptions,
  );
}

/** Deterministically renders `docs/zain-master-plan/work/R1_BOUNDED_CLAIMS_STATEMENT.md`. */
export function renderR1BoundedClaimsMarkdown(): string {
  const levels: ReadonlyArray<ApprovalDisplayLevel> = ["A1", "A2", "A3", "UNENROLLED"];
  const lines: Array<string> = [
    "# R1 Bounded-Claims Statement: Zain Trusted Starter (Generated)",
    "",
    "> Generated deterministically from `R1_QUALIFICATION_MANIFEST` and `@thehalfmoon/contracts` (`21 §3`, `17 §4.5`, `18 §4`).",
    "> Do not hand-edit. Run `corepack pnpm run r1:claims:sync` to regenerate and `corepack pnpm run r1:claims:check` to verify.",
    "",
    "## 1. Qualified R1 Provider × Operation Surface (`18 §4`)",
    "",
    "| Cell ID | Provider | Status | Qualified Operation | Evidence Reference |",
    "|---|---|---|---|---|",
    ...R1_QUALIFICATION_MANIFEST.cells.map(
      (cell) =>
        `| \`${cell.cellId}\` | ${cell.provider} | \`${cell.status}\` | ${cell.operationLabel} | \`${cell.evidenceRef}\` |`,
    ),
    "| `EXCLUDED` | opencode | `EXCLUDED` | All operations (untrusted worker until C-24 in R2) | `18 §4` |",
    "| `EXCLUDED` | pi | `EXCLUDED` | All operations (untrusted worker until C-24 in R2) | `18 §4` |",
    "",
    "## 2. Subsystem Qualification Evidence (`21 §3` Clauses 4–8)",
    "",
    "| Clause | Subsystem | Qualified | Evidence Reference |",
    "|---|---|---|---|",
    `| Outcomes (17 §1) | Reconciliation contracts | \`${R1_QUALIFICATION_MANIFEST.subsystems.outcomesQualified}\` | \`${R1_QUALIFICATION_MANIFEST.subsystemEvidenceRefs.outcomesQualified}\` |`,
    `| Coverage (17 §2) | Shell/descendant UNKNOWN tracking | \`${R1_QUALIFICATION_MANIFEST.subsystems.coverageQualified}\` | \`${R1_QUALIFICATION_MANIFEST.subsystemEvidenceRefs.coverageQualified}\` |`,
    `| Ledger (17 §5) | Hash chain & external anchors | \`${R1_QUALIFICATION_MANIFEST.subsystems.ledgerQualified}\` | \`${R1_QUALIFICATION_MANIFEST.subsystemEvidenceRefs.ledgerQualified}\` |`,
    `| Browser (R1) | Agent browser access blocked | \`${R1_QUALIFICATION_MANIFEST.subsystems.browserBlockedInR1}\` | \`${R1_QUALIFICATION_MANIFEST.subsystemEvidenceRefs.browserBlockedInR1}\` |`,
    `| Review (K-04/K-08) | Snapshot-isolated delegated review | \`${R1_QUALIFICATION_MANIFEST.subsystems.reviewQualified}\` | \`${R1_QUALIFICATION_MANIFEST.subsystemEvidenceRefs.reviewQualified}\` |`,
    "",
    "## 3. Canonical Bounded-Claims Statements by Active Approval Level (`17 §4.5` & `21 §3`)",
    "",
  ];

  for (const level of levels) {
    const input = {
      coreMode: "ENFORCE" as const,
      enrolled: level !== "UNENROLLED",
      activeLevel: level,
      cells: R1_QUALIFICATION_MANIFEST.cells,
      subsystems: R1_QUALIFICATION_MANIFEST.subsystems,
    };
    const statement = generateR1BoundedClaimsStatement(input);
    const check = verifyR1BoundedClaimsCompliance(statement, input);
    if (!check.ok) {
      throw new Error(
        `Refusing to emit non-compliant bounded-claims doc for ${level}: ${check.violations.join("; ")}`,
      );
    }
    lines.push(
      `### Approval Level \`${level}\``,
      "",
      `- **17 §4.5 Approval Claim:** "${APPROVAL_CLAIM_TEMPLATES[level]}"`,
      `- **17 §4.5 Not Claimed:** ${APPROVAL_NOT_CLAIMED_TEMPLATES[level]}`,
      `- **Short Summary:** \`${statement.shortSummary}\``,
      "",
      "```text",
      statement.renderedText,
      "```",
      "",
    );
  }

  lines.push(
    "## 4. Explicit Release Boundary (`21 §3`)",
    "",
    `- **Not claimed in R1:** ${R1_BASE_NOT_CLAIMED}`,
    "- OpenCode, Pi, and arbitrary CLI agents in terminals are untrusted workers in R1.",
    "",
  );

  return lines.join("\n");
}
