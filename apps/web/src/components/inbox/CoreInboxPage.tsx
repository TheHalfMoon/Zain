import type {
  CoreInboxExpiredItem,
  CoreInboxOutcomeRecord,
  CoreInboxPendingApproval,
  CoreInboxUnknownOutcome,
} from "@thehalfmoon/contracts";
import { RefreshCwIcon, ShieldAlertIcon, ShieldCheckIcon, ShieldOffIcon } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import { isElectron } from "../../env";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { refreshCoreInbox, submitInboxApprovalDecision, useCoreInboxStore } from "./coreInboxStore";
import {
  formatAnchorCoverageSummary,
  formatTimestampUtc,
  INBOX_TABS,
  type InboxFilterTab,
} from "./inboxLogic";

function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
}

function unknownReplayGuidance(item: CoreInboxUnknownOutcome): string {
  if (item.replayClass === "NEVER") {
    return "Replay class NEVER: side effect may already have occurred; never auto-retried; inspect target manually before re-running.";
  }
  return item.retrySafety ?? `Replay class ${item.replayClass}: verify outcome before retrying.`;
}

function PendingApprovalCard({
  item,
  busy,
  canResolve,
  disabledReason,
  onResolve,
}: {
  readonly item: CoreInboxPendingApproval;
  readonly busy: boolean;
  readonly canResolve: boolean;
  readonly disabledReason: string | null;
  readonly onResolve: (item: CoreInboxPendingApproval, decision: "ALLOW" | "DENY") => void;
}) {
  return (
    <article
      aria-label={`Pending approval ${item.effectClass} on ${item.exactTarget}`}
      className="flex flex-col gap-3 rounded-lg border border-border/70 bg-card/60 p-4"
      data-testid={`inbox-pending-${item.proposalId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge size="sm" variant="warning">
              Pending Approval
            </Badge>
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              {item.effectClass}
            </code>
            <span className="text-muted-foreground text-xs">Replay: {item.replayClass}</span>
          </div>
          <p className="break-all font-mono text-sm text-foreground">{item.exactTarget}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            disabled={busy || !canResolve}
            onClick={() => onResolve(item, "DENY")}
            size="sm"
            variant="outline"
          >
            Deny
          </Button>
          <Button
            disabled={busy || !canResolve}
            onClick={() => onResolve(item, "ALLOW")}
            size="sm"
            variant="default"
          >
            Approve (Once)
          </Button>
        </div>
      </div>

      {!canResolve && disabledReason ? (
        <p className="text-muted-foreground text-xs">{disabledReason}</p>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground sm:grid-cols-4">
        <div>
          <dt className="inline font-medium text-foreground/80">Project: </dt>
          <dd className="inline break-all">{item.projectId}</dd>
        </div>
        <div>
          <dt className="inline font-medium text-foreground/80">Mission: </dt>
          <dd className="inline break-all">{item.missionId || "None"}</dd>
        </div>
        <div>
          <dt className="inline font-medium text-foreground/80">Principal: </dt>
          <dd className="inline break-all">{item.principalId}</dd>
        </div>
        <div>
          <dt className="inline font-medium text-foreground/80">Core Ledger: </dt>
          <dd className="inline font-mono">
            seq #{item.ledgerSeq} · {shortHash(item.ledgerHash)}
          </dd>
        </div>
      </dl>
    </article>
  );
}

function UnknownOutcomeCard({ item }: { readonly item: CoreInboxUnknownOutcome }) {
  return (
    <article
      aria-label={`Unknown outcome ${item.effectClass} on ${item.exactTarget}`}
      className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/5 p-4"
      data-testid={`inbox-unknown-${item.dispatchId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge size="sm" variant="warning">
            {item.outcomeState}
          </Badge>
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
            {item.effectClass}
          </code>
          <span className="text-muted-foreground text-xs">
            Epoch {item.fencingEpoch} · Replay: {item.replayClass}
          </span>
        </div>
        <span className="font-mono text-muted-foreground text-xs">
          seq #{item.ledgerSeq} · {shortHash(item.ledgerHash)}
        </span>
      </div>
      <p className="break-all font-mono text-sm text-foreground">{item.exactTarget}</p>
      <p className="text-xs text-warning-foreground">{unknownReplayGuidance(item)}</p>
      {item.contentObservation ? (
        <p className="text-muted-foreground text-xs">Observation: {item.contentObservation}</p>
      ) : null}
      <div className="text-muted-foreground text-xs">
        Dispatch: <span className="font-mono">{item.dispatchId}</span> · Execution:{" "}
        <span className="font-mono">{item.executionIdentity}</span>
      </div>
    </article>
  );
}

function ExpiredItemRow({ item }: { readonly item: CoreInboxExpiredItem }) {
  return (
    <article
      aria-label={`Expired ${item.itemKind} ${item.effectClass}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/40 px-4 py-3 text-xs"
      data-testid={`inbox-expired-${item.itemId}`}
    >
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          <Badge size="sm" variant="outline">
            Expired {item.itemKind}
          </Badge>
          <code className="font-mono text-foreground">{item.effectClass}</code>
        </div>
        <p className="break-all font-mono text-foreground">{item.exactTarget}</p>
      </div>
      <div className="text-right font-mono text-muted-foreground">
        <div>Expired {formatTimestampUtc(item.expiredAtMs)}</div>
        <div>
          seq #{item.ledgerSeq} · {shortHash(item.ledgerHash)}
        </div>
      </div>
    </article>
  );
}

function RecentOutcomeRow({ item }: { readonly item: CoreInboxOutcomeRecord }) {
  return (
    <article
      aria-label={`Core ${item.recordKind} ${item.status} ${item.effectClass}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/40 px-4 py-3 text-xs"
      data-testid={`inbox-outcome-${item.recordId}`}
    >
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          <Badge
            size="sm"
            variant={item.status === "FAILED" || item.status === "DENY" ? "error" : "secondary"}
          >
            {item.recordKind}: {item.status}
          </Badge>
          <code className="font-mono text-foreground">{item.effectClass}</code>
        </div>
        <p className="break-all font-mono text-foreground">{item.exactTarget}</p>
      </div>
      <div className="text-right font-mono text-muted-foreground">
        <div>Replay: {item.replayClass}</div>
        <div>
          seq #{item.ledgerSeq} · {shortHash(item.ledgerHash)}
        </div>
      </div>
    </article>
  );
}

export function CoreInboxPage({
  initialTab = "actionable",
}: {
  readonly initialTab?: InboxFilterTab | undefined;
}) {
  const inbox = useCoreInboxStore();
  const [selectedTab, setSelectedTab] = useState<InboxFilterTab>(initialTab);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const tabButtonRefs = useRef<Partial<Record<InboxFilterTab, HTMLButtonElement | null>>>({});

  const view = inbox.view;
  const trust = view?.trustIndicator ?? null;
  const boundedClaims = trust?.boundedClaims ?? null;
  const withheldClaimCount = boundedClaims
    ? boundedClaims.failingCellIds.length + boundedClaims.excludedCellIds.length
    : 0;
  const anchorSummary = trust ? formatAnchorCoverageSummary(trust.ledgerIntegrity) : null;

  const hasDesktopCeremony =
    typeof window !== "undefined" && window.desktopBridge?.openCoreApprovalCeremony !== undefined;
  const canResolveInInbox = Boolean(trust?.enrolled) && hasDesktopCeremony;
  const disabledReason = !hasDesktopCeremony
    ? "Open Zain Desktop to resolve proposals through the isolated Core approval ceremony."
    : !trust?.enrolled
      ? "Enroll a device authenticator in Settings (or respond in the active thread while unenrolled) before resolving proposals here."
      : null;

  const isUnavailable = inbox.status === "unavailable";
  const isObserve = trust?.coreMode === "OBSERVE";
  const hasDivergence = trust !== null && !trust.ledgerIntegrity.valid;
  const StatusIcon = isUnavailable
    ? ShieldOffIcon
    : isObserve || hasDivergence || trust?.bannerRequired
      ? ShieldAlertIcon
      : ShieldCheckIcon;

  const handleRefresh = async () => {
    setResolveError(null);
    setLiveAnnouncement("Verifying Trusted Core ledger and refreshing Security Inbox.");
    await refreshCoreInbox();
    setLiveAnnouncement("Security Inbox refreshed from Trusted Core.");
  };

  const handleResolve = async (item: CoreInboxPendingApproval, decision: "ALLOW" | "DENY") => {
    setBusyProposalId(item.proposalId);
    setResolveError(null);
    const result = await submitInboxApprovalDecision({
      proposalId: item.proposalId,
      logicalOperationId: item.logicalOperationId,
      projectId: item.projectId,
      decision,
    });
    setBusyProposalId(null);
    if (!result.ok) {
      setResolveError(result.message);
    }
    setLiveAnnouncement(result.message);
  };

  const selectTab = (nextTab: InboxFilterTab, moveFocus: boolean) => {
    setSelectedTab(nextTab);
    const tabMeta = INBOX_TABS.find((t) => t.id === nextTab);
    if (tabMeta) {
      setLiveAnnouncement(`Showing ${tabMeta.label}.`);
    }
    if (moveFocus) {
      tabButtonRefs.current[nextTab]?.focus();
    }
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let targetIndex: number | null = null;
    if (event.key === "ArrowRight") {
      targetIndex = (currentIndex + 1) % INBOX_TABS.length;
    } else if (event.key === "ArrowLeft") {
      targetIndex = (currentIndex - 1 + INBOX_TABS.length) % INBOX_TABS.length;
    } else if (event.key === "Home") {
      targetIndex = 0;
    } else if (event.key === "End") {
      targetIndex = INBOX_TABS.length - 1;
    }

    if (targetIndex !== null) {
      const next = INBOX_TABS[targetIndex];
      if (next) {
        event.preventDefault();
        selectTab(next.id, true);
      }
    }
  };

  const pendingApprovals = view?.pendingApprovals ?? [];
  const unknownOutcomes = view?.unknownOutcomes ?? [];
  const expiredItems = view?.expiredItems ?? [];
  const recentOutcomes = view?.recentOutcomes ?? [];

  const tabCount = (tabId: InboxFilterTab): number => {
    if (tabId === "actionable") return pendingApprovals.length + unknownOutcomes.length;
    if (tabId === "approvals") return pendingApprovals.length;
    if (tabId === "unknown") return unknownOutcomes.length;
    return expiredItems.length + recentOutcomes.length;
  };

  return (
    <SidebarInset
      aria-label="Security Inbox"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between border-b border-border/60"
      >
        <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
          <StatusIcon className="size-4 text-foreground" />
          <h1 className="font-semibold text-sm text-foreground">Security Inbox</h1>
        </div>
        <Button
          className="[-webkit-app-region:no-drag]"
          onClick={() => {
            void handleRefresh();
          }}
          size="sm"
          variant="outline"
        >
          <RefreshCwIcon className="size-3.5" />
          Verify Ledger
        </Button>
      </WorkspacePageHeader>

      <div className="flex-1 overflow-y-auto scrollbar-gutter-both px-6 py-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-5">
          <div aria-live="polite" className="sr-only" data-testid="inbox-live-status" role="status">
            {liveAnnouncement}
          </div>

          {isUnavailable ? (
            <div
              className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive-foreground"
              role="alert"
            >
              <strong className="font-semibold">Trusted Core Unavailable: </strong>
              {inbox.errorMessage ?? "Trusted Core unavailable: gated effects refused."}
            </div>
          ) : null}

          {resolveError !== null ? (
            <div
              className="flex items-center justify-between gap-3 rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive-foreground"
              data-testid="inbox-resolve-error"
              role="alert"
            >
              <div>
                <strong className="font-semibold">Approval Resolution Error: </strong>
                {resolveError}
              </div>
              <Button onClick={() => setResolveError(null)} size="xs" variant="outline">
                Dismiss
              </Button>
            </div>
          ) : null}

          {isObserve ? (
            <div
              className="rounded-lg border border-warning/50 bg-warning/10 p-4 text-sm text-warning-foreground"
              role="alert"
            >
              <strong className="font-semibold">OBSERVE MODE ACTIVE: </strong>
              Gated effects are logged without blocking. Do not rely on OBSERVE mode for
              enforcement.
            </div>
          ) : null}

          {trust?.recoveryBannerUntilMs !== undefined ? (
            <div
              className="rounded-lg border border-warning/50 bg-warning/10 p-4 text-sm text-warning-foreground"
              role="alert"
            >
              Recovery code reset active (expires {formatTimestampUtc(trust.recoveryBannerUntilMs)}
              ).
            </div>
          ) : null}

          {trust?.downgradedFrom ? (
            <div
              className="rounded-lg border border-warning/50 bg-warning/10 p-4 text-sm text-warning-foreground"
              role="alert"
            >
              Security approval level downgraded from {trust.downgradedFrom} to {trust.activeLevel}.
            </div>
          ) : null}

          {hasDivergence ? (
            <div
              className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive-foreground"
              role="alert"
            >
              <strong className="font-semibold">
                Ledger Verification Alert ({trust.ledgerIntegrity.anchorStatus}):{" "}
              </strong>
              {trust.ledgerIntegrity.integrityNotice}
            </div>
          ) : null}

          <section
            aria-labelledby="inbox-trust-heading"
            className="rounded-lg border border-border/70 bg-card/50 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold text-sm text-foreground" id="inbox-trust-heading">
                Trust &amp; Ledger Integrity
              </h2>
              {anchorSummary ? (
                <Badge
                  size="sm"
                  variant={
                    anchorSummary.tone === "danger"
                      ? "error"
                      : anchorSummary.tone === "warn"
                        ? "warning"
                        : "success"
                  }
                >
                  {anchorSummary.badgeLabel}
                </Badge>
              ) : null}
            </div>
            {trust ? (
              <div className="mt-3 space-y-2 text-xs text-muted-foreground">
                <div className="flex flex-wrap gap-4">
                  <span>
                    Core Mode: <strong className="text-foreground">{trust.coreMode}</strong>
                  </span>
                  <span>
                    Approval Level:{" "}
                    <strong className="text-foreground">
                      {trust.enrolled ? trust.activeLevel : "Unenrolled"}
                    </strong>
                  </span>
                  <span>
                    Ledger Head:{" "}
                    <strong className="font-mono text-foreground">
                      seq #{trust.ledgerIntegrity.headSeq}
                    </strong>
                  </span>
                  <span>
                    Anchored Through:{" "}
                    <strong className="font-mono text-foreground">
                      seq #{trust.ledgerIntegrity.anchoredThroughSeq}
                    </strong>
                  </span>
                </div>
                <p className="text-foreground/90">{trust.claimTemplate}</p>
                <p>{trust.mediationSummary}</p>
                <p className="font-medium text-foreground/85">
                  {trust.ledgerIntegrity.integrityNotice}
                </p>
              </div>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground">
                {inbox.status === "loading"
                  ? "Loading verified ledger state from Trusted Core..."
                  : "Waiting for Trusted Core connection."}
              </p>
            )}
          </section>

          {trust ? (
            <section
              aria-labelledby="inbox-bounded-claims-heading"
              className="rounded-lg border border-border/70 bg-card/50 p-4"
              data-testid="r1-bounded-claims-section"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2
                  className="font-semibold text-sm text-foreground"
                  id="inbox-bounded-claims-heading"
                >
                  R1 Bounded-Claims Statement (21 §3)
                </h2>
                {boundedClaims ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge size="sm" variant="outline">
                      {boundedClaims.releaseName}
                    </Badge>
                    <Badge
                      data-testid="r1-claims-approval-level"
                      size="sm"
                      variant={boundedClaims.activeLevel === "A1" ? "success" : "secondary"}
                    >
                      {boundedClaims.enrolled ? boundedClaims.activeLevel : "UNENROLLED"}
                    </Badge>
                    <Badge
                      data-testid="r1-claims-cell-counts"
                      size="sm"
                      variant={
                        withheldClaimCount > 0 || boundedClaims.coreMode === "OBSERVE"
                          ? "warning"
                          : "success"
                      }
                    >
                      {boundedClaims.passingCellIds.length} qualified · {withheldClaimCount}{" "}
                      withheld
                    </Badge>
                  </div>
                ) : null}
              </div>

              {boundedClaims ? (
                <div className="mt-3 space-y-3 text-xs">
                  <p className="text-muted-foreground">{boundedClaims.shortSummary}</p>

                  <ol className="space-y-2">
                    {boundedClaims.clauses.map((clause) => (
                      <li
                        className="rounded-md border border-border/50 bg-background/50 p-2.5"
                        data-testid={`r1-claim-clause-${clause.id}`}
                        key={clause.id}
                      >
                        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-foreground">
                            {clause.number}. {clause.title}
                          </span>
                          <Badge size="sm" variant={clause.claimed ? "success" : "warning"}>
                            {clause.claimed ? "Claimed" : "Withheld"}
                          </Badge>
                        </div>
                        <p className="text-muted-foreground leading-relaxed">{clause.text}</p>
                      </li>
                    ))}
                  </ol>

                  <div
                    className="rounded-md border border-border/60 bg-muted/30 p-3"
                    data-testid="r1-not-claimed-list"
                  >
                    <h3 className="font-medium text-foreground">Not claimed</h3>
                    <ul className="mt-1.5 list-disc space-y-1 pl-4 text-muted-foreground">
                      {boundedClaims.notClaimed.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>

                  <details className="rounded-md border border-border/50 bg-background/40 p-2.5">
                    <summary className="cursor-pointer font-medium text-foreground">
                      Canonical 21 §3 Statement Text
                    </summary>
                    <pre
                      className="mt-2 whitespace-pre-wrap break-words font-mono text-2xs text-muted-foreground"
                      data-testid="r1-bounded-claims-rendered-text"
                    >
                      {boundedClaims.renderedText}
                    </pre>
                  </details>
                </div>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground">
                  Bounded-claims manifest not attached by server.
                </p>
              )}
            </section>
          ) : null}

          <section aria-label="Security Inbox records" className="flex flex-col gap-3">
            <div
              aria-label="Security Inbox views"
              className="flex flex-wrap items-center gap-1 border-b border-border/60 pb-2"
              role="tablist"
            >
              {INBOX_TABS.map((tab, index) => {
                const isSelected = selectedTab === tab.id;
                return (
                  <Button
                    aria-controls={`inbox-panel-${tab.id}`}
                    aria-selected={isSelected}
                    id={`inbox-tab-${tab.id}`}
                    key={tab.id}
                    onClick={() => selectTab(tab.id, false)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                    ref={(el) => {
                      tabButtonRefs.current[tab.id] = el;
                    }}
                    role="tab"
                    size="sm"
                    tabIndex={isSelected ? 0 : -1}
                    variant={isSelected ? "outline" : "ghost"}
                  >
                    <span>{tab.label}</span>
                    <Badge size="sm" variant={isSelected ? "default" : "outline"}>
                      {tabCount(tab.id)}
                    </Badge>
                  </Button>
                );
              })}
            </div>

            <div
              aria-labelledby={`inbox-tab-${selectedTab}`}
              className="flex flex-col gap-3"
              id={`inbox-panel-${selectedTab}`}
              role="tabpanel"
              tabIndex={0}
            >
              {selectedTab === "actionable" ? (
                pendingApprovals.length === 0 && unknownOutcomes.length === 0 ? (
                  <p className="rounded-lg border border-border/50 p-6 text-center text-sm text-muted-foreground">
                    No actionable pending approvals or unknown outcomes recorded by Trusted Core.
                  </p>
                ) : (
                  <>
                    {pendingApprovals.map((item) => (
                      <PendingApprovalCard
                        busy={busyProposalId === item.proposalId}
                        canResolve={canResolveInInbox}
                        disabledReason={disabledReason}
                        item={item}
                        key={item.proposalId}
                        onResolve={(target, decision) => {
                          void handleResolve(target, decision);
                        }}
                      />
                    ))}
                    {unknownOutcomes.map((item) => (
                      <UnknownOutcomeCard item={item} key={item.dispatchId} />
                    ))}
                  </>
                )
              ) : null}

              {selectedTab === "approvals" ? (
                pendingApprovals.length === 0 ? (
                  <p className="rounded-lg border border-border/50 p-6 text-center text-sm text-muted-foreground">
                    No pending Core approvals.
                  </p>
                ) : (
                  pendingApprovals.map((item) => (
                    <PendingApprovalCard
                      busy={busyProposalId === item.proposalId}
                      canResolve={canResolveInInbox}
                      disabledReason={disabledReason}
                      item={item}
                      key={item.proposalId}
                      onResolve={(target, decision) => {
                        void handleResolve(target, decision);
                      }}
                    />
                  ))
                )
              ) : null}

              {selectedTab === "unknown" ? (
                unknownOutcomes.length === 0 ? (
                  <p className="rounded-lg border border-border/50 p-6 text-center text-sm text-muted-foreground">
                    No unknown or unsettled Core dispatches.
                  </p>
                ) : (
                  unknownOutcomes.map((item) => (
                    <UnknownOutcomeCard item={item} key={item.dispatchId} />
                  ))
                )
              ) : null}

              {selectedTab === "history" ? (
                expiredItems.length === 0 && recentOutcomes.length === 0 ? (
                  <p className="rounded-lg border border-border/50 p-6 text-center text-sm text-muted-foreground">
                    No expired items or recent Core ledger outcomes recorded yet.
                  </p>
                ) : (
                  <>
                    {expiredItems.map((item) => (
                      <ExpiredItemRow item={item} key={item.itemId} />
                    ))}
                    {recentOutcomes.map((item) => (
                      <RecentOutcomeRow item={item} key={item.recordId} />
                    ))}
                  </>
                )
              ) : null}
            </div>
          </section>
        </div>
      </div>
    </SidebarInset>
  );
}
