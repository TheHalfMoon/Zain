import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { APPROVAL_CLAIM_TEMPLATES, APPROVAL_NOT_CLAIMED_TEMPLATES } from "./approval.ts";
import {
  R1_BASE_NOT_CLAIMED,
  R1_REQUIRED_PEM_CELL_IDS,
  R1BoundedClaimsStatementSchema,
  generateR1BoundedClaimsStatement,
  verifyR1BoundedClaimsCompliance,
  type PemQualificationCell,
  type R1BoundedClaimsInput,
} from "./boundedClaims.ts";

function makeAllPassingCells(): Array<PemQualificationCell> {
  return R1_REQUIRED_PEM_CELL_IDS.map((cellId) => ({
    cellId,
    provider: cellId.startsWith("PEM-CDX")
      ? "codex"
      : cellId.startsWith("PEM-ACP")
        ? "acp"
        : "claude",
    operationLabel: `Qualified operation ${cellId}`,
    status: "PASS" as const,
    evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
  }));
}

function makeBaseInput(overrides: Partial<R1BoundedClaimsInput> = {}): R1BoundedClaimsInput {
  return {
    coreMode: "ENFORCE",
    enrolled: true,
    activeLevel: "A2",
    cells: makeAllPassingCells(),
    subsystems: {
      outcomesQualified: true,
      coverageQualified: true,
      ledgerQualified: true,
      browserBlockedInR1: true,
      reviewQualified: true,
    },
    ...overrides,
  };
}

describe("X-01 R1 bounded-claims generator and CLM-01/CLM-02 guards", () => {
  it("generates full 21 §3 R1 statement when all 18 PEM cells pass and validates round-trip schema", () => {
    const input = makeBaseInput({ activeLevel: "A1" });
    const statement = generateR1BoundedClaimsStatement(input);

    expect(statement.passingCellIds).toHaveLength(18);
    expect(statement.failingCellIds).toHaveLength(0);
    expect(statement.clauses).toHaveLength(8);
    expect(statement.clauses.every((c) => c.claimed)).toBe(true);
    expect(statement.renderedText).toContain(
      "Zain Trusted Starter (Windows x64). What Zain claims:",
    );
    expect(statement.renderedText).toContain(APPROVAL_CLAIM_TEMPLATES.A1);
    expect(statement.renderedText).toContain(R1_BASE_NOT_CLAIMED);
    expect(statement.notClaimed).toContain(
      `Approval level A1 boundary: ${APPROVAL_NOT_CLAIMED_TEMPLATES.A1}.`,
    );

    const check = verifyR1BoundedClaimsCompliance(statement, input);
    expect(check.ok).toBe(true);
    expect(check.violations).toEqual([]);

    const encode = Schema.encodeSync(Schema.fromJsonString(R1BoundedClaimsStatementSchema));
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(R1BoundedClaimsStatementSchema));
    const roundTripped = decode(encode(statement));
    expect(roundTripped).toEqual(statement);
  });

  it("CLM-01: omits failing or missing PEM cells from claims and fails mutation control if static copy is used", () => {
    const cells = makeAllPassingCells().map((cell) =>
      cell.cellId === "PEM-CLA-02"
        ? {
            ...cell,
            operationLabel: "Claude Bash launch (PreToolUse)",
            status: "FAIL" as const,
          }
        : cell,
    );
    const input = makeBaseInput({ cells });
    const statement = generateR1BoundedClaimsStatement(input);

    expect(statement.failingCellIds).toEqual(["PEM-CLA-02"]);
    expect(statement.claimedOperations).not.toContain("Claude Bash launch (PreToolUse)");
    expect(statement.unclaimedOperations).toContain("Claude Bash launch (PreToolUse)");
    expect(statement.clauses[0]?.text).not.toContain("Claude Bash launch (PreToolUse)");
    expect(statement.notClaimed.some((line) => line.includes("PEM-CLA-02"))).toBe(true);
    expect(verifyR1BoundedClaimsCompliance(statement, input).ok).toBe(true);

    // Grant cell failure must mark Clause 2 unclaimed
    const grantFailCells = makeAllPassingCells().map((cell) =>
      cell.cellId === "PEM-GEN-01" ? { ...cell, status: "FAIL" as const } : cell,
    );
    const grantFailInput = makeBaseInput({ cells: grantFailCells });
    const grantFailStmt = generateR1BoundedClaimsStatement(grantFailInput);
    expect(grantFailStmt.clauses[1]?.claimed).toBe(false);
    expect(verifyR1BoundedClaimsCompliance(grantFailStmt, grantFailInput).ok).toBe(true);

    // Missing required cell fails closed
    const missingCellInput = makeBaseInput({
      cells: makeAllPassingCells().filter((cell) => cell.cellId !== "PEM-CDX-01"),
    });
    const missingCellStmt = generateR1BoundedClaimsStatement(missingCellInput);
    expect(missingCellStmt.failingCellIds).toContain("PEM-CDX-01");
    expect(verifyR1BoundedClaimsCompliance(missingCellStmt, missingCellInput).ok).toBe(true);

    // CLM-01 single-guard mutation control
    const mutatedStatement = generateR1BoundedClaimsStatement(input, {
      mutationStaticClaimText: true,
    });
    const mutatedCheck = verifyR1BoundedClaimsCompliance(mutatedStatement, input);
    expect(mutatedCheck.ok).toBe(false);
    expect(mutatedCheck.violations.some((v) => v.includes("CLM-01 violation"))).toBe(true);
  });

  it("CLM-02: selects exact 17 §4.5 template matching active approval level and fails mutation control if A1 is hardcoded", () => {
    for (const level of ["A1", "A2", "A3", "UNENROLLED"] as const) {
      const input = makeBaseInput({
        activeLevel: level,
        enrolled: level !== "UNENROLLED",
      });
      const statement = generateR1BoundedClaimsStatement(input);
      const approvalsClause = statement.clauses.find((c) => c.id === "approvals");
      expect(statement.approvalClaimText).toBe(APPROVAL_CLAIM_TEMPLATES[level]);
      expect(approvalsClause?.text).toContain(APPROVAL_CLAIM_TEMPLATES[level]);
      expect(verifyR1BoundedClaimsCompliance(statement, input).ok).toBe(true);
    }

    // CLM-02 single-guard mutation control: A2/A3 active but fixed A1 template emitted
    for (const level of ["A2", "A3"] as const) {
      const input = makeBaseInput({ activeLevel: level });
      const mutated = generateR1BoundedClaimsStatement(input, {
        mutationFixedA1Template: true,
      });
      const check = verifyR1BoundedClaimsCompliance(mutated, input);
      expect(check.ok).toBe(false);
      expect(check.violations.some((v) => v.includes("CLM-02 violation"))).toBe(true);
    }
  });

  it("withholds enforcement and ledger claims in OBSERVE mode or when ledger anchor diverges", () => {
    const observeInput = makeBaseInput({ coreMode: "OBSERVE" });
    const observeStmt = generateR1BoundedClaimsStatement(observeInput);
    expect(observeStmt.clauses[0]?.claimed).toBe(false);
    expect(observeStmt.clauses[1]?.claimed).toBe(false);
    expect(observeStmt.renderedText).toContain("[OBSERVE MODE: ENFORCEMENT SUSPENDED]");
    expect(verifyR1BoundedClaimsCompliance(observeStmt, observeInput).ok).toBe(true);

    const divergedInput = makeBaseInput({
      ledgerIntegrity: {
        valid: false,
        eventCount: 10,
        headSeq: 10,
        headHash: "a".repeat(64),
        anchorStatus: "DIVERGED_PREFIX_REWRITTEN",
        anchoredThroughSeq: 5,
        unanchoredEventCount: 5,
        unanchoredChainTamperDetectable: false,
        integrityNotice: "Anchor prefix mismatch",
        invalidAnchorTags: [],
      },
    });
    const divergedStmt = generateR1BoundedClaimsStatement(divergedInput);
    const ledgerClause = divergedStmt.clauses.find((c) => c.id === "ledger");
    expect(ledgerClause?.claimed).toBe(false);
    expect(ledgerClause?.text).toContain("DIVERGED_PREFIX_REWRITTEN");
    expect(verifyR1BoundedClaimsCompliance(divergedStmt, divergedInput).ok).toBe(true);

    // Explicit divergence status triggers withholding even if `valid` flag were spoofed true
    const anchorOnlyDiverged = generateR1BoundedClaimsStatement(
      makeBaseInput({
        ledgerIntegrity: {
          ...divergedInput.ledgerIntegrity!,
          valid: true,
          anchorStatus: "ANCHOR_SIGNATURE_INVALID",
        },
      }),
    );
    expect(anchorOnlyDiverged.clauses.find((c) => c.id === "ledger")?.claimed).toBe(false);

    // Non-compliant forged ledger claimed=true during divergence must be rejected
    const forgedLedgerClaim = {
      ...divergedStmt,
      clauses: divergedStmt.clauses.map((c) => (c.id === "ledger" ? { ...c, claimed: true } : c)),
    };
    const forgedCheck = verifyR1BoundedClaimsCompliance(forgedLedgerClaim, divergedInput);
    expect(forgedCheck.ok).toBe(false);
    expect(forgedCheck.violations.some((v) => v.includes("ledger clause"))).toBe(true);
  });
});
