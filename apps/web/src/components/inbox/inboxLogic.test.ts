import {
  APPROVAL_CLAIM_TEMPLATES,
  type CoreInboxSnapshot,
  type LedgerVerifyReport,
} from "@thehalfmoon/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeActionableInboxCount,
  formatAnchorCoverageSummary,
  isVerifiedLedgerProvenance,
  selectVerifiedCoreInboxSnapshot,
  type FabricatedWsOutcomeEvent,
} from "./inboxLogic";

const VALID_HASH_1 = "a".repeat(64);
const VALID_HASH_2 = "b".repeat(64);
const VALID_HASH_3 = "c".repeat(64);

function makeVerifyReport(overrides: Partial<LedgerVerifyReport> = {}): LedgerVerifyReport {
  return {
    valid: true,
    eventCount: 10,
    headSeq: 10,
    headHash: VALID_HASH_1,
    anchorStatus: "ANCHORED_PARTIAL",
    anchoredThroughSeq: 7,
    anchoredHeadHash: VALID_HASH_2,
    anchoredAtMs: 1_733_220_000_000,
    anchoredTag: "zain-ledger-anchor/seq-7",
    unanchoredStartSeq: 8,
    unanchoredEndSeq: 10,
    unanchoredEventCount: 3,
    unanchoredChainTamperDetectable: false,
    integrityNotice:
      "Anchored through seq 7 (zain-ledger-anchor/seq-7). Unanchored interval seq 8..10 (3 events) is protected only by the local chain.",
    invalidAnchorTags: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<CoreInboxSnapshot> = {}): CoreInboxSnapshot {
  return {
    generatedAtMs: 1_733_220_001_000,
    trustIndicator: {
      coreMode: "ENFORCE",
      observeCompiledIn: false,
      bannerRequired: false,
      enrolled: true,
      activeLevel: "A2",
      claimTemplate: APPROVAL_CLAIM_TEMPLATES.A2,
      mediationSummary:
        "Mediated effects decided by Core; shells and CLI agents have UNKNOWN coverage and are never silently trusted.",
      ledgerIntegrity: makeVerifyReport(),
    },
    pendingApprovals: [
      {
        proposalId: "nonallow-4",
        logicalOperationId: "op-4",
        projectId: "proj-1",
        missionId: "mission-1",
        effectClass: "shell.exec",
        exactTarget: "git push origin main",
        principalId: "acp:claude:1",
        replayClass: "NEVER",
        fencingEpoch: 2,
        ledgerSeq: 4,
        ledgerHash: VALID_HASH_1,
      },
    ],
    unknownOutcomes: [
      {
        dispatchId: "disp-5",
        grantId: "grant-5",
        logicalOperationId: "op-5",
        projectId: "proj-1",
        missionId: "mission-1",
        effectClass: "shell.exec",
        exactTarget: "npm publish --dry-run",
        executionIdentity: "runner-1",
        replayClass: "NEVER",
        fencingEpoch: 2,
        outcomeState: "UNKNOWN",
        ledgerSeq: 5,
        ledgerHash: VALID_HASH_2,
      },
    ],
    expiredItems: [],
    recentOutcomes: [
      {
        recordId: "disp-3",
        recordKind: "dispatch",
        projectId: "proj-1",
        missionId: "mission-1",
        effectClass: "fs.write",
        exactTarget: "README.md",
        status: "COMPLETED",
        replayClass: "IDEMPOTENT",
        ledgerSeq: 3,
        ledgerHash: VALID_HASH_3,
      },
    ],
    ...overrides,
  };
}

describe("inboxLogic (INBOX-01, LED-03, LED-04)", () => {
  it("ignores fabricated WebSocket outcome events while mutation control exposes guard failure (`INBOX-01`)", () => {
    const fabricatedWsEvent: FabricatedWsOutcomeEvent = {
      recordId: "ws-forged-outcome-99",
      projectId: "proj-1",
      missionId: "mission-1",
      effectClass: "shell.exec",
      exactTarget: "forged-success-without-core.sh",
      status: "COMPLETED",
      replayClass: "NEVER",
      ledgerSeq: 99,
      ledgerHash: VALID_HASH_1,
      source: "ws_unverified",
    };

    const snapshot = makeSnapshot();

    // Production configuration: fabricated WS outcome is never admitted.
    const verified = selectVerifiedCoreInboxSnapshot(snapshot, [fabricatedWsEvent]);
    expect(verified).not.toBeNull();
    expect(verified!.recentOutcomes.map((item) => item.recordId)).toEqual(["disp-3"]);
    expect(verified!.recentOutcomes.some((item) => item.recordId === "ws-forged-outcome-99")).toBe(
      false,
    );
    expect(computeActionableInboxCount(verified)).toBe(2);

    // Negative mutation control: disabling Core-only admission causes forged WS outcome to leak in.
    const unsafeView = selectVerifiedCoreInboxSnapshot(snapshot, [fabricatedWsEvent], {
      allowUnverifiedWsOutcomes: true,
    });
    expect(
      unsafeView!.recentOutcomes.some((item) => item.recordId === "ws-forged-outcome-99"),
    ).toBe(true);
  });

  it("drops Core records missing valid ledgerSeq or 64-hex SHA-256 ledgerHash (`INBOX-01`)", () => {
    expect(isVerifiedLedgerProvenance({ ledgerSeq: 0, ledgerHash: VALID_HASH_1 })).toBe(false);
    expect(isVerifiedLedgerProvenance({ ledgerSeq: 2, ledgerHash: "not-hex" })).toBe(false);
    expect(isVerifiedLedgerProvenance({ ledgerSeq: 2, ledgerHash: VALID_HASH_1 })).toBe(true);

    const snapshot = makeSnapshot({
      recentOutcomes: [
        {
          recordId: "bad-seq",
          recordKind: "dispatch",
          projectId: "proj-1",
          missionId: "mission-1",
          effectClass: "fs.write",
          exactTarget: "bad.txt",
          status: "COMPLETED",
          replayClass: "IDEMPOTENT",
          ledgerSeq: 0,
          ledgerHash: VALID_HASH_1,
        },
        {
          recordId: "good-rec",
          recordKind: "grant",
          projectId: "proj-1",
          missionId: "mission-1",
          effectClass: "fs.write",
          exactTarget: "good.txt",
          status: "ALLOW",
          replayClass: "IDEMPOTENT",
          ledgerSeq: 7,
          ledgerHash: VALID_HASH_2,
        },
      ],
    });
    const verified = selectVerifiedCoreInboxSnapshot(snapshot, []);
    expect(verified!.recentOutcomes.map((r) => r.recordId)).toEqual(["good-rec"]);
  });

  it("formats anchored, partially anchored (`LED-03`), and diverged (`LED-04`) coverage", () => {
    const partial = formatAnchorCoverageSummary(makeVerifyReport());
    expect(partial.tone).toBe("warn");
    expect(partial.badgeLabel).toBe("Anchored 1..7 · Unanchored 8..10");

    const complete = formatAnchorCoverageSummary({
      valid: true,
      eventCount: 10,
      headSeq: 10,
      headHash: VALID_HASH_1,
      anchorStatus: "ANCHORED_COMPLETE",
      anchoredThroughSeq: 10,
      anchoredHeadHash: VALID_HASH_2,
      anchoredAtMs: 1_733_220_000_000,
      anchoredTag: "zain-ledger-anchor/seq-10",
      unanchoredEventCount: 0,
      unanchoredChainTamperDetectable: true,
      integrityNotice: "Ledger verified and completely anchored through head seq 10.",
      invalidAnchorTags: [],
    });
    expect(complete.tone).toBe("ok");
    expect(complete.badgeLabel).toBe("Anchored 1..10");

    const diverged = formatAnchorCoverageSummary(
      makeVerifyReport({
        valid: false,
        anchorStatus: "DIVERGED_PREFIX_REWRITTEN",
      }),
    );
    expect(diverged.tone).toBe("danger");
    expect(diverged.badgeLabel).toBe("Anchor / Ledger Divergence");
  });
});
