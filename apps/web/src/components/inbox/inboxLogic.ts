import type {
  CoreInboxExpiredItem,
  CoreInboxOutcomeRecord,
  CoreInboxPendingApproval,
  CoreInboxSnapshot,
  CoreInboxUnknownOutcome,
  CoreTrustIndicator,
  LedgerVerifyReport,
} from "@thehalfmoon/contracts";

export type InboxFilterTab = "actionable" | "approvals" | "unknown" | "history";

export const INBOX_TABS: ReadonlyArray<{
  readonly id: InboxFilterTab;
  readonly label: string;
}> = [
  { id: "actionable", label: "Actionable" },
  { id: "approvals", label: "Pending Approvals" },
  { id: "unknown", label: "Unknown Outcomes" },
  { id: "history", label: "Expiries & Ledger History" },
];

export interface FabricatedWsOutcomeEvent {
  readonly recordId: string;
  readonly projectId: string;
  readonly missionId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly status: string;
  readonly replayClass: string;
  readonly ledgerSeq?: number;
  readonly ledgerHash?: string;
  readonly source: "ws_unverified";
}

export interface VerifiedCoreInboxView {
  readonly generatedAtMs: number;
  readonly trustIndicator: CoreTrustIndicator;
  readonly pendingApprovals: ReadonlyArray<CoreInboxPendingApproval>;
  readonly unknownOutcomes: ReadonlyArray<CoreInboxUnknownOutcome>;
  readonly expiredItems: ReadonlyArray<CoreInboxExpiredItem>;
  readonly recentOutcomes: ReadonlyArray<CoreInboxOutcomeRecord>;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function isVerifiedLedgerProvenance(item: {
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
}): boolean {
  return (
    Number.isInteger(item.ledgerSeq) && item.ledgerSeq > 0 && SHA256_HEX_RE.test(item.ledgerHash)
  );
}

/**
 * Projects an `INBOX-01` verified view strictly from Core's `CoreInboxSnapshot`.
 * Unverified WebSocket events are ignored unless `allowUnverifiedWsOutcomes` is explicitly
 * enabled for mutation-control testing.
 */
export function selectVerifiedCoreInboxSnapshot(
  snapshot: CoreInboxSnapshot | null,
  wsOutcomeEvents: ReadonlyArray<FabricatedWsOutcomeEvent>,
  options?: { readonly allowUnverifiedWsOutcomes?: boolean },
): VerifiedCoreInboxView | null {
  if (snapshot === null) {
    return null;
  }

  const pendingApprovals = snapshot.pendingApprovals.filter(isVerifiedLedgerProvenance);
  const unknownOutcomes = snapshot.unknownOutcomes.filter(isVerifiedLedgerProvenance);
  const expiredItems = snapshot.expiredItems.filter(isVerifiedLedgerProvenance);
  const baseRecent = snapshot.recentOutcomes.filter(isVerifiedLedgerProvenance);

  const injectedRecent: ReadonlyArray<CoreInboxOutcomeRecord> =
    options?.allowUnverifiedWsOutcomes === true
      ? wsOutcomeEvents.map((event) => ({
          recordId: event.recordId,
          recordKind: "dispatch",
          projectId: event.projectId,
          missionId: event.missionId,
          effectClass: event.effectClass,
          exactTarget: event.exactTarget,
          status: event.status,
          replayClass: event.replayClass,
          ledgerSeq: event.ledgerSeq ?? 0,
          ledgerHash: event.ledgerHash ?? "",
        }))
      : [];

  return {
    generatedAtMs: snapshot.generatedAtMs,
    trustIndicator: snapshot.trustIndicator,
    pendingApprovals,
    unknownOutcomes,
    expiredItems,
    recentOutcomes: [...injectedRecent, ...baseRecent],
  };
}

export function formatAnchorCoverageSummary(report: LedgerVerifyReport): {
  readonly badgeLabel: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly detail: string;
} {
  if (
    !report.valid ||
    report.anchorStatus === "DIVERGED_PREFIX_REWRITTEN" ||
    report.anchorStatus === "DIVERGED_TRUNCATED_BELOW_ANCHOR" ||
    report.anchorStatus === "ANCHOR_SIGNATURE_INVALID"
  ) {
    return {
      badgeLabel: "Anchor / Ledger Divergence",
      tone: "danger",
      detail: report.integrityNotice,
    };
  }

  if (report.anchorStatus === "ANCHORED_COMPLETE") {
    return {
      badgeLabel: `Anchored 1..${report.anchoredThroughSeq}`,
      tone: "ok",
      detail: report.integrityNotice,
    };
  }

  if (report.anchorStatus === "ANCHORED_PARTIAL") {
    const start = report.unanchoredStartSeq ?? report.anchoredThroughSeq + 1;
    const end = report.unanchoredEndSeq ?? report.headSeq;
    return {
      badgeLabel: `Anchored 1..${report.anchoredThroughSeq} · Unanchored ${start}..${end}`,
      tone: "warn",
      detail: report.integrityNotice,
    };
  }

  return {
    badgeLabel:
      report.headSeq > 0 ? `Unanchored 1..${report.headSeq}` : "Unanchored (Empty Ledger)",
    tone: "warn",
    detail: report.integrityNotice,
  };
}

export function formatTimestampUtc(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export function computeActionableInboxCount(view: VerifiedCoreInboxView | null): number {
  if (view === null) {
    return 0;
  }
  return view.pendingApprovals.length + view.unknownOutcomes.length;
}
