import { useNavigate } from "@tanstack/react-router";
import { ShieldAlertIcon, ShieldCheckIcon, ShieldOffIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { refreshCoreInbox, useCoreInboxStore } from "./coreInboxStore";
import {
  computeActionableInboxCount,
  formatAnchorCoverageSummary,
  formatTimestampUtc,
} from "./inboxLogic";

export function TrustIndicatorPill() {
  const navigate = useNavigate();
  const inbox = useCoreInboxStore();
  const [open, setOpen] = useState(false);

  const trust = inbox.view?.trustIndicator ?? null;
  const boundedClaims = trust?.boundedClaims ?? null;
  const pemTotalCount = boundedClaims
    ? boundedClaims.passingCellIds.length +
      boundedClaims.failingCellIds.length +
      boundedClaims.excludedCellIds.length
    : 0;
  const pemHasFailure = boundedClaims
    ? boundedClaims.failingCellIds.length > 0 || boundedClaims.excludedCellIds.length > 0
    : false;
  const actionableCount = computeActionableInboxCount(inbox.view);
  const anchorSummary = trust ? formatAnchorCoverageSummary(trust.ledgerIntegrity) : null;

  const isUnavailable = inbox.status === "unavailable";
  const isObserve = trust?.coreMode === "OBSERVE";
  const isWarning =
    isUnavailable ||
    isObserve ||
    pemHasFailure ||
    (trust !== null && (trust.bannerRequired || !trust.ledgerIntegrity.valid));

  const StatusIcon = isUnavailable ? ShieldOffIcon : isWarning ? ShieldAlertIcon : ShieldCheckIcon;
  const modeLabel = isUnavailable ? "Core Off" : (trust?.coreMode ?? "Connecting");
  const levelLabel = trust ? (trust.enrolled ? trust.activeLevel : "Unenrolled") : "None";

  const triggerLabel = trust
    ? `Security status: Core ${trust.coreMode}, level ${levelLabel}, ${actionableCount} actionable items`
    : isUnavailable
      ? "Security status: Trusted Core unavailable"
      : "Security status: connecting to Trusted Core";

  return (
    <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              aria-label={triggerLabel}
              className="w-full"
              data-testid="trust-indicator-trigger"
              size="xs"
              variant={isWarning ? "warning-outline" : "outline"}
            />
          }
        >
          <span className="flex w-full min-w-0 items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <StatusIcon className="size-3.5 shrink-0" />
              <span className="truncate font-medium">
                {modeLabel} · {levelLabel}
              </span>
            </span>
            {actionableCount > 0 ? (
              <>
                <span className="sr-only"> - </span>
                <Badge
                  aria-label={`${actionableCount} actionable security items`}
                  size="sm"
                  variant={isWarning ? "warning" : "secondary"}
                >
                  {actionableCount}
                </Badge>
              </>
            ) : null}
          </span>
        </PopoverTrigger>
        <PopoverPopup align="start" side="top" width="md">
          <div className="flex flex-col gap-3 text-xs">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="font-semibold text-sm text-foreground">Trusted Core Posture</h2>
                <p className="text-muted-foreground">
                  {isUnavailable
                    ? (inbox.errorMessage ?? "Trusted Core unavailable: gated effects refused.")
                    : (trust?.mediationSummary ?? "Connecting to Trusted Core...")}
                </p>
              </div>
              <Badge size="sm" variant={isWarning ? "warning" : "success"}>
                {modeLabel}
              </Badge>
            </div>

            {trust?.coreMode === "OBSERVE" ? (
              <div className="rounded-md border border-warning/50 bg-warning/10 p-2 text-warning-foreground">
                OBSERVE MODE ACTIVE: Gated effects are logged without blocking.
              </div>
            ) : null}

            {trust?.recoveryBannerUntilMs !== undefined ? (
              <div className="rounded-md border border-warning/50 bg-warning/10 p-2 text-warning-foreground">
                Recovery code reset active (expires{" "}
                {formatTimestampUtc(trust.recoveryBannerUntilMs)}).
              </div>
            ) : null}

            {trust?.downgradedFrom ? (
              <div className="rounded-md border border-warning/50 bg-warning/10 p-2 text-warning-foreground">
                Approval level downgraded from {trust.downgradedFrom} to {trust.activeLevel}.
              </div>
            ) : null}

            {trust ? (
              <div className="space-y-1.5 rounded-md border border-border/60 bg-muted/30 p-2">
                <div
                  className="font-medium text-foreground"
                  data-testid="trust-indicator-approval-level"
                >
                  Approval Guarantee ({trust.enrolled ? trust.activeLevel : "Unenrolled"})
                </div>
                <p
                  className="text-muted-foreground leading-relaxed"
                  data-testid="trust-indicator-claim-template"
                >
                  {trust.claimTemplate}
                </p>
              </div>
            ) : null}

            {boundedClaims ? (
              <div
                className="space-y-1 rounded-md border border-border/60 bg-muted/30 p-2"
                data-testid="trust-indicator-bounded-claims"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    {boundedClaims.releaseName} Scope
                  </span>
                  <Badge size="sm" variant={pemHasFailure || isObserve ? "warning" : "success"}>
                    {boundedClaims.passingCellIds.length}/{pemTotalCount} R1 PEM
                  </Badge>
                </div>
                <p
                  className="text-muted-foreground leading-relaxed"
                  data-testid="trust-indicator-bounded-claims-summary"
                >
                  {boundedClaims.shortSummary}
                </p>
                <p
                  className="text-muted-foreground leading-relaxed"
                  data-testid="trust-indicator-not-claimed"
                >
                  Not claimed: {boundedClaims.approvalNotClaimed}.
                </p>
                {boundedClaims.failingCellIds.length + boundedClaims.excludedCellIds.length > 0 ? (
                  <p className="text-warning-foreground leading-relaxed">
                    Withheld:{" "}
                    {[...boundedClaims.failingCellIds, ...boundedClaims.excludedCellIds].join(", ")}
                  </p>
                ) : null}
              </div>
            ) : null}

            {anchorSummary ? (
              <div className="space-y-1 rounded-md border border-border/60 bg-muted/30 p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">External Anchor Coverage</span>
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
                </div>
                <p className="text-muted-foreground leading-relaxed">{anchorSummary.detail}</p>
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button
                onClick={() => {
                  void refreshCoreInbox();
                }}
                size="xs"
                variant="outline"
              >
                Refresh
              </Button>
              <Button
                onClick={() => {
                  setOpen(false);
                  void navigate({ to: "/inbox" });
                }}
                size="xs"
                variant="default"
              >
                Open Security Inbox
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </div>
  );
}
