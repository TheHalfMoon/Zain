import type {
  CodeReviewDismissReason,
  CodeReviewFinding,
  CodeReviewMode,
  CodeReviewSeverity,
} from "@thehalfmoon/contracts";
import {
  CheckCircle2Icon,
  DownloadIcon,
  FileCode2Icon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import {
  applyFindingDispositionInStore,
  fetchReviewSarifJson,
  refreshProjectCodeReview,
  runAndStoreProjectReview,
  useProjectCodeReview,
} from "./codeReviewClient";
import { sanitizeFindingHtml } from "./sanitizeFindingContent";

export interface CodeReviewPanelProps {
  readonly projectId: string | null;
  readonly workspaceRoot: string | undefined;
  readonly onOpenFile: (filePath: string, line?: number) => void;
}

const SEVERITY_ORDER: Record<CodeReviewSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const SEVERITY_LABEL: Record<CodeReviewSeverity, string> = {
  critical: "P0 · Critical",
  high: "P1 · High",
  medium: "P2 · Medium",
  low: "P3 · Low",
};

const SEVERITY_BADGE_VARIANT: Record<
  CodeReviewSeverity,
  "error" | "warning" | "info" | "secondary"
> = {
  critical: "error",
  high: "warning",
  medium: "info",
  low: "secondary",
};

const DISMISS_REASON_LABELS: Record<CodeReviewDismissReason, string> = {
  false_positive: "False positive",
  wont_fix: "Won't fix",
  duplicate: "Duplicate",
  out_of_scope: "Out of scope",
};

type StateFilter = "open" | "accepted" | "dismissed" | "all";
type SeverityFilter = "all" | CodeReviewSeverity;

function matchesSeverityFilter(
  findingSeverity: CodeReviewSeverity,
  filter: SeverityFilter,
): boolean {
  if (filter === "all") return true;
  return SEVERITY_ORDER[findingSeverity] <= SEVERITY_ORDER[filter];
}

function matchesStateFilter(state: CodeReviewFinding["state"], filter: StateFilter): boolean {
  if (filter === "all") return true;
  if (filter === "open") {
    return (
      state === "OPEN" ||
      state === "PROPOSED_ACCEPTED" ||
      state === "PROPOSED_DISMISSED" ||
      state === "FIX_PROPOSED"
    );
  }
  if (filter === "accepted") {
    return state === "ACCEPTED" || state === "FIX_APPLIED" || state === "VERIFIED";
  }
  return state === "DISMISSED" || state === "STALE";
}

function SafeFindingBody({ content }: { readonly content: string }) {
  const sanitized = sanitizeFindingHtml(content);
  return (
    <div
      data-testid="review-finding-body"
      className="text-xs leading-relaxed text-foreground/95 wrap-break-word"
      // Safe: sanitized by `sanitizeFindingHtml` (entity-escaped raw HTML, https/http allowlist, DOMPurify pass).
      dangerouslySetInnerHTML={{ __html: sanitized }}
    />
  );
}

function FindingCard({
  finding,
  onOpenFile,
  onDispose,
}: {
  readonly finding: CodeReviewFinding;
  readonly onOpenFile: (filePath: string, line?: number) => void;
  readonly onDispose: (input: {
    readonly findingId: string;
    readonly state: "ACCEPTED" | "DISMISSED";
    readonly reason?: CodeReviewDismissReason;
    readonly note?: string;
  }) => Promise<boolean>;
}) {
  const [dismissOpen, setDismissOpen] = useState(false);
  const [dismissReason, setDismissReason] = useState<CodeReviewDismissReason>("false_positive");
  const [dismissNote, setDismissNote] = useState("");
  const [busy, setBusy] = useState(false);

  const lineLabel =
    finding.startLine === finding.endLine
      ? `L${finding.startLine}`
      : `L${finding.startLine}–${finding.endLine}`;

  const runDispose = async (state: "ACCEPTED" | "DISMISSED") => {
    setBusy(true);
    try {
      const ok = await onDispose({
        findingId: finding.findingId,
        state,
        ...(state === "DISMISSED" ? { reason: dismissReason } : {}),
        ...(state === "DISMISSED" && dismissNote.trim().length > 0
          ? { note: dismissNote.trim() }
          : {}),
      });
      if (ok && state === "DISMISSED") {
        setDismissOpen(false);
        setDismissNote("");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid={`review-finding-card-${finding.findingId}`}
      className="space-y-2 rounded-md border border-border/80 bg-card/60 p-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge size="sm" variant={SEVERITY_BADGE_VARIANT[finding.severity]}>
            {SEVERITY_LABEL[finding.severity]}
          </Badge>
          <Badge size="sm" variant="outline">
            {finding.category}
          </Badge>
          <span className="font-mono text-2xs text-muted-foreground">{lineLabel}</span>
          {finding.state !== "OPEN" ? (
            <Badge size="sm" variant="secondary">
              {finding.state}
            </Badge>
          ) : null}
          {finding.previouslyDismissedId !== null ? (
            <Badge
              size="sm"
              variant="outline"
              data-testid={`previously-dismissed-badge-${finding.findingId}`}
              title={`Previously dismissed (${finding.previouslyDismissedId})`}
            >
              Previously dismissed
            </Badge>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="ghost"
          type="button"
          onClick={() => onOpenFile(finding.path, finding.startLine)}
        >
          <FileCode2Icon className="mr-1 size-3" />
          Open
        </Button>
      </div>

      <SafeFindingBody content={finding.content} />

      {finding.existingCode || finding.suggestionCode ? (
        <div className="space-y-1 rounded border border-border/60 bg-background/70 p-2 font-mono text-2xs">
          {finding.existingCode ? (
            <pre className="overflow-x-auto text-destructive/90">
              <code>{finding.existingCode}</code>
            </pre>
          ) : null}
          {finding.suggestionCode ? (
            <pre className="overflow-x-auto text-success-foreground">
              <code>{finding.suggestionCode}</code>
            </pre>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-2xs text-muted-foreground">
        <span className="truncate">
          Rule: {finding.rule.source}
          {finding.rule.pattern ? ` (${finding.rule.pattern})` : ""}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            type="button"
            disabled={busy || finding.state === "ACCEPTED"}
            onClick={() => {
              void runDispose("ACCEPTED");
            }}
          >
            <CheckCircle2Icon className="mr-1 size-3" />
            Accept
          </Button>
          <Button
            size="xs"
            variant="outline"
            type="button"
            disabled={busy}
            onClick={() => setDismissOpen((current) => !current)}
          >
            <XCircleIcon className="mr-1 size-3" />
            Dismiss
          </Button>
        </div>
      </div>

      {dismissOpen ? (
        <div className="space-y-2 rounded border border-border/70 bg-background/80 p-2">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-2xs text-muted-foreground">
              Reason
              <select
                aria-label="Dismiss reason"
                className="ml-1.5 rounded border border-input bg-background px-1.5 py-0.5 text-2xs text-foreground"
                value={dismissReason}
                onChange={(event) =>
                  setDismissReason(event.target.value as CodeReviewDismissReason)
                }
              >
                {Object.entries(DISMISS_REASON_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <Input
              aria-label="Dismiss note"
              placeholder="Optional note..."
              value={dismissNote}
              onChange={(event) => setDismissNote(event.target.value)}
              size="compact"
              className="flex-1"
            />
          </div>
          <div className="flex justify-end gap-1.5">
            <Button size="xs" variant="ghost" type="button" onClick={() => setDismissOpen(false)}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant="destructive"
              type="button"
              disabled={busy}
              onClick={() => {
                void runDispose("DISMISSED");
              }}
            >
              Confirm Dismiss
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function CodeReviewPanel({ projectId, workspaceRoot, onOpenFile }: CodeReviewPanelProps) {
  const snapshot = useProjectCodeReview(projectId);
  const [mode, setMode] = useState<CodeReviewMode>("delegated");
  const [driverKind, setDriverKind] = useState("ollama");
  const [modelId, setModelId] = useState("qwen2.5-coder:14b");
  const [cloudEgressApproved, setCloudEgressApproved] = useState(false);
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [stateFilter, setStateFilter] = useState<StateFilter>("open");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [hidePreviouslyDismissed, setHidePreviouslyDismissed] = useState(true);

  if (!projectId || !workspaceRoot) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
        Select an active project workspace to run Zain Code Review.
      </div>
    );
  }

  const handleStartReview = async () => {
    const isLocalDriver =
      driverKind === "local" || driverKind === "ollama" || driverKind === "lmstudio";
    const routeId = isLocalDriver ? `local:${driverKind}` : `hosted:${driverKind}-review`;
    await runAndStoreProjectReview({
      projectId,
      workspaceRoot,
      mode,
      driverKind,
      routeId,
      modelId: modelId.trim() || "qwen2.5-coder:14b",
      useLoopbackProxy: true,
      ...(!isLocalDriver && cloudEgressApproved ? { cloudEgressApproved: true } : {}),
    });
  };

  const handleExportSarif = async () => {
    const runId = snapshot.activeRun?.runId;
    if (!runId) return;
    try {
      const sarifJson = await fetchReviewSarifJson(runId);
      const blob = new Blob([sarifJson], { type: "application/sarif+json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `zain-review-${runId}.sarif.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "SARIF export failed",
        description: err instanceof Error ? err.message : "Could not export review SARIF.",
      });
    }
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleFindings = snapshot.findings.filter((finding) => {
    if (!matchesStateFilter(finding.state, stateFilter)) return false;
    if (!matchesSeverityFilter(finding.severity, severityFilter)) return false;
    if (categoryFilter !== "all" && finding.category !== categoryFilter) return false;
    if (hidePreviouslyDismissed && finding.previouslyDismissedId !== null) return false;
    if (normalizedQuery.length > 0) {
      const haystack = `${finding.path}\n${finding.content}\n${finding.category}`.toLowerCase();
      if (!haystack.includes(normalizedQuery)) return false;
    }
    return true;
  });

  const findingsByFile = new Map<string, Array<CodeReviewFinding>>();
  for (const finding of visibleFindings) {
    const bucket = findingsByFile.get(finding.path);
    if (bucket) bucket.push(finding);
    else findingsByFile.set(finding.path, [finding]);
  }

  const categories = Array.from(new Set(snapshot.findings.map((f) => f.category))).sort();
  const activeRun = snapshot.activeRun;

  return (
    <div
      data-testid="code-review-panel"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="space-y-2 border-b border-border/70 p-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label="Review execution mode"
            className="h-7 rounded border border-input bg-background px-1.5 text-xs text-foreground"
            value={mode}
            onChange={(event) => setMode(event.target.value as CodeReviewMode)}
          >
            <option value="delegated">Delegated</option>
            <option value="engine">Direct engine</option>
          </select>
          <select
            aria-label="Reviewer driver"
            className="h-7 rounded border border-input bg-background px-1.5 text-xs text-foreground"
            value={driverKind}
            onChange={(event) => setDriverKind(event.target.value)}
          >
            <option value="ollama">Local (Ollama)</option>
            <option value="openai">Hosted (OpenAI)</option>
            <option value="claudeagent">Hosted (Claude)</option>
          </select>
          <Input
            aria-label="Reviewer model"
            value={modelId}
            onChange={(event) => setModelId(event.target.value)}
            size="compact"
            font="mono"
            className="min-w-28 flex-1"
            placeholder="Model ID"
          />
          <Button
            size="xs"
            type="button"
            disabled={snapshot.starting}
            onClick={() => {
              void handleStartReview();
            }}
          >
            {snapshot.starting ? (
              <Spinner className="mr-1 size-3" />
            ) : (
              <PlayIcon className="mr-1 size-3" />
            )}
            Run Review
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            type="button"
            aria-label="Refresh code reviews"
            disabled={snapshot.loading}
            onClick={() => {
              void refreshProjectCodeReview(projectId, activeRun?.runId ?? null);
            }}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
          {activeRun ? (
            <Button
              size="xs"
              variant="outline"
              type="button"
              onClick={() => {
                void handleExportSarif();
              }}
            >
              <DownloadIcon className="mr-1 size-3" />
              SARIF
            </Button>
          ) : null}
        </div>

        {driverKind !== "ollama" ? (
          <label className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            <input
              type="checkbox"
              checked={cloudEgressApproved}
              onChange={(event) => setCloudEgressApproved(event.target.checked)}
            />
            Request cloud egress approval for non-local review route
          </label>
        ) : null}

        {snapshot.runs.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Select review run"
              className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-1.5 text-xs text-foreground"
              value={activeRun?.runId ?? ""}
              onChange={(event) => {
                const nextRunId = event.target.value;
                if (nextRunId) {
                  void refreshProjectCodeReview(projectId, nextRunId);
                }
              }}
            >
              {snapshot.runs.map((run) => (
                <option key={run.runId} value={run.runId}>
                  {run.runId} · {run.status} ({run.coverage.completed}/{run.coverage.selected}{" "}
                  groups)
                </option>
              ))}
            </select>
          </div>
        ) : null}

        {activeRun ? (
          <div
            data-testid="code-review-run-summary"
            className="flex flex-wrap items-center gap-1.5 rounded border border-border/60 bg-muted/30 px-2 py-1.5 text-2xs"
          >
            <Badge size="sm" variant={activeRun.isLocalRoute ? "success" : "warning"}>
              {activeRun.isLocalRoute ? (
                <ShieldCheckIcon className="mr-1 size-3" />
              ) : (
                <ShieldAlertIcon className="mr-1 size-3" />
              )}
              {activeRun.isLocalRoute ? "Local" : "Cloud"}
            </Badge>
            <span className="font-mono text-foreground">{activeRun.modelId}</span>
            <span className="text-muted-foreground">mode: {activeRun.mode}</span>
            <span className="text-muted-foreground">status: {activeRun.status}</span>
            <span className="text-muted-foreground">
              coverage: {activeRun.coverage.completed}/{activeRun.coverage.selected} groups
              {activeRun.coverage.failed > 0 ? ` (${activeRun.coverage.failed} failed)` : ""}
            </span>
          </div>
        ) : null}

        {snapshot.error ? (
          <div
            role="alert"
            className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
          >
            <p>{snapshot.error}</p>
            {snapshot.approvalProposalId ? (
              <p className="mt-0.5 font-mono text-foreground/90">
                Core approval required (proposalId: {snapshot.approvalProposalId}). Approve in the
                Trusted Core Inbox and retry.
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex min-w-36 flex-1 items-center gap-1.5">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              aria-label="Filter findings"
              placeholder="Search file or finding..."
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              size="compact"
              className="flex-1"
            />
          </div>
          <select
            aria-label="Filter severity"
            className="h-7 rounded border border-input bg-background px-1.5 text-xs text-foreground"
            value={severityFilter}
            onChange={(event) => setSeverityFilter(event.target.value as SeverityFilter)}
          >
            <option value="all">All severities</option>
            <option value="critical">P0 only</option>
            <option value="high">P1+</option>
            <option value="medium">P2+</option>
            <option value="low">P3+</option>
          </select>
          <select
            aria-label="Filter category"
            className="h-7 rounded border border-input bg-background px-1.5 text-xs text-foreground"
            value={categoryFilter}
            onChange={(event) => setCategoryFilter(event.target.value)}
          >
            <option value="all">All categories</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter disposition state"
            className="h-7 rounded border border-input bg-background px-1.5 text-xs text-foreground"
            value={stateFilter}
            onChange={(event) => setStateFilter(event.target.value as StateFilter)}
          >
            <option value="open">Open</option>
            <option value="accepted">Accepted</option>
            <option value="dismissed">Dismissed</option>
            <option value="all">All states</option>
          </select>
          <label className="flex items-center gap-1 text-2xs text-muted-foreground">
            <input
              type="checkbox"
              checked={hidePreviouslyDismissed}
              onChange={(event) => setHidePreviouslyDismissed(event.target.checked)}
            />
            Hide repeat dismissed
          </label>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5">
        {snapshot.loading && snapshot.findings.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Spinner className="size-4" />
            Loading code review findings...
          </div>
        ) : visibleFindings.length === 0 ? (
          <div className="py-8 text-center text-xs text-muted-foreground">
            {activeRun
              ? "No findings match the current filters."
              : "No review runs yet. Click Run Review to analyze uncommitted changes."}
          </div>
        ) : (
          Array.from(findingsByFile.entries()).map(([filePath, fileFindings]) => (
            <section key={filePath} className="space-y-1.5">
              <header className="flex items-center justify-between gap-2 px-0.5 text-xs font-medium text-foreground">
                <span className="truncate font-mono">{filePath}</span>
                <span className="text-2xs text-muted-foreground">
                  {fileFindings.length} {fileFindings.length === 1 ? "finding" : "findings"}
                </span>
              </header>
              <div className="space-y-1.5">
                {fileFindings.map((finding) => (
                  <FindingCard
                    key={finding.findingId}
                    finding={finding}
                    onOpenFile={onOpenFile}
                    onDispose={async ({ findingId, state, reason, note }) =>
                      await applyFindingDispositionInStore(findingId, {
                        state,
                        ...(reason !== undefined ? { reason } : {}),
                        ...(note !== undefined ? { note } : {}),
                      })
                    }
                  />
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
