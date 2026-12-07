import type {
  EnvironmentId,
  NativeEngineContextSession,
  NativeEngineStatusSnapshot,
  NativeEngineSwarmNode,
} from "@thehalfmoon/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@thehalfmoon/client-runtime/state/runtime";
import { useEffect, useState } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  applySwarmStreamDelta,
  computeSwarmDagLevels,
  EMPTY_NATIVE_ENGINE_SNAPSHOT,
  formatContextUtilization,
} from "./NativeEngineInspector.logic";
import { SettingsSection } from "./settingsLayout";

function statusPillClass(status: string): string {
  switch (status) {
    case "completed":
      return "bg-success/15 text-success";
    case "in_progress":
    case "running":
      return "bg-info/15 text-info";
    case "failed":
    case "stopped":
      return "bg-destructive/15 text-destructive";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function mergeIncomingSnapshot(
  prev: NativeEngineStatusSnapshot,
  incoming: NativeEngineStatusSnapshot,
): NativeEngineStatusSnapshot {
  const samePlanShape =
    incoming.swarmPlanVersion === prev.swarmPlanVersion &&
    incoming.swarmNodes.length === prev.swarmNodes.length &&
    incoming.swarmNodes.length > 0 &&
    prev.swarmNodes.every((node, index) => node.id === incoming.swarmNodes[index]?.id);

  return {
    ...incoming,
    swarmNodes: samePlanShape
      ? applySwarmStreamDelta(
          prev.swarmNodes,
          incoming.swarmNodes.map((n) => ({
            id: n.id,
            status: n.status,
            ...(n.assignedTo !== undefined ? { assignedTo: n.assignedTo } : {}),
            ...(n.updatedAtMs !== undefined ? { updatedAtMs: n.updatedAtMs } : {}),
          })),
        )
      : incoming.swarmNodes,
  };
}

function SwarmTaskCard({ node }: { node: NativeEngineSwarmNode }) {
  return (
    <div className="rounded-md border border-border/60 bg-background/60 p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono font-medium text-foreground">{node.id}</span>
        <span
          className={cn(
            "inline-flex shrink-0 rounded px-1.5 py-0.5 font-mono text-3xs uppercase",
            statusPillClass(node.status),
          )}
        >
          {node.status}
        </span>
      </div>
      <div className="mt-1 line-clamp-2 text-muted-foreground">{node.content}</div>
      {(node.assignedTo || node.blockedBy.length > 0 || node.fileScope.length > 0) && (
        <div className="mt-2 flex flex-wrap gap-1 text-3xs text-muted-foreground/80">
          {node.assignedTo ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{node.assignedTo}</span>
          ) : null}
          {node.blockedBy.length > 0 ? (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
              deps:{node.blockedBy.join(",")}
            </span>
          ) : null}
          {node.fileScope.length > 0 ? (
            <span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono">
              scope:{node.fileScope.length}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ContextSessionRow({ session }: { session: NativeEngineContextSession }) {
  const usage = formatContextUtilization(session.tokensEstimate, session.effectiveBudget);
  return (
    <div className="border-t border-border/60 px-4 py-3 text-xs sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono font-medium text-foreground">
            {session.sessionId}
          </span>
          <span
            className={cn(
              "inline-flex rounded px-1.5 py-0.5 font-mono text-3xs uppercase",
              statusPillClass(session.status),
            )}
          >
            {session.status}
          </span>
        </div>
        <span className="font-mono text-muted-foreground tabular-nums">{usage.label}</span>
      </div>

      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full transition-[width] duration-150",
            usage.tone === "danger"
              ? "bg-destructive"
              : usage.tone === "warning"
                ? "bg-warning"
                : "bg-success",
          )}
          style={{ width: `${usage.pct}%` }}
        />
      </div>

      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-2xs text-muted-foreground">
        <span>Compactions: {session.compactionCount}</span>
        <span>Preserved anchors: {session.preservedAnchors}</span>
        {session.autonomy ? (
          <span>
            Autonomy: {session.autonomy.iteration}/{session.autonomy.maxIterations} (open{" "}
            {session.autonomy.incompleteTodos}, verified{" "}
            {session.autonomy.verificationPassed ? "yes" : "no"}, gate{" "}
            {session.autonomy.pausedForApproval
              ? "paused"
              : session.autonomy.approvalGranted
                ? "approved"
                : "idle"}
            )
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function NativeEngineInspector({
  environmentId,
  initialSnapshot,
}: {
  environmentId: EnvironmentId | null;
  initialSnapshot?: NativeEngineStatusSnapshot | undefined;
}) {
  const inspectNativeEngine = useAtomCommand(serverEnvironment.inspectNativeEngine, {
    reportFailure: false,
  });
  const [snapshot, setSnapshot] = useState<NativeEngineStatusSnapshot>(
    initialSnapshot ?? EMPTY_NATIVE_ENGINE_SNAPSHOT,
  );
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    if (environmentId === null) return;
    setIsPending(true);
    setError(null);
    try {
      const result = await inspectNativeEngine({ environmentId, input: {} });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setError(String(squashAtomCommandFailure(result)));
        }
        return;
      }
      setSnapshot((prev) => mergeIncomingSnapshot(prev, result.value));
    } finally {
      setIsPending(false);
    }
  };

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- loads live native-engine diagnostics snapshot when Diagnostics attaches
  useEffect(() => {
    if (initialSnapshot !== undefined || environmentId === null) {
      return;
    }
    let cancelled = false;
    void inspectNativeEngine({ environmentId, input: {} }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setError(String(squashAtomCommandFailure(result)));
        }
        return;
      }
      setError(null);
      setSnapshot((prev) => mergeIncomingSnapshot(prev, result.value));
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, initialSnapshot, inspectNativeEngine]);

  const dagColumns = computeSwarmDagLevels(snapshot.swarmNodes);

  return (
    <SettingsSection
      title="Native Engine (Rust)"
      headerAction={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          disabled={isPending || environmentId === null}
          onClick={() => void refresh()}
          aria-label="Refresh native engine status"
        >
          <RefreshIcon refreshing={isPending} />
        </Button>
      }
    >
      <div className="grid grid-cols-2 border-border/60 sm:grid-cols-4">
        <div className="px-4 py-3 sm:px-5">
          <div className="text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
            Binary
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-foreground">
            {snapshot.engineBinaryFound ? "Ready" : "Missing"}
          </div>
        </div>
        <div className="px-4 py-3 sm:px-5">
          <div className="text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
            Daemon
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-foreground">
            {snapshot.daemonRunning ? "Running" : "Standby"}
          </div>
        </div>
        <div className="px-4 py-3 sm:px-5">
          <div className="text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
            Core Mediation
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-foreground">
            {snapshot.coreMediationEnforced ? "Enforced" : "Standby"}
          </div>
        </div>
        <div className="px-4 py-3 sm:px-5">
          <div className="text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
            Sessions / Epoch
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-foreground tabular-nums">
            {snapshot.activeSessionCount} /{" "}
            {snapshot.fencingEpoch === null ? "-" : snapshot.fencingEpoch}
          </div>
        </div>
      </div>

      {error ? (
        <div className="border-t border-border/60 px-4 py-2.5 text-xs text-destructive sm:px-5">
          {error}
        </div>
      ) : null}

      {snapshot.sessions.length > 0 ? (
        <div>
          {snapshot.sessions.map((session) => (
            <ContextSessionRow key={session.sessionId} session={session} />
          ))}
        </div>
      ) : (
        <div className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
          No active native engine sessions. Enable in Settings &gt; Beta to route native sessions.
        </div>
      )}

      {dagColumns.length > 0 ? (
        <div className="border-t border-border/60 px-4 py-3 sm:px-5">
          <div className="mb-2 flex items-center justify-between text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
            <span>Swarm DAG (v{snapshot.swarmPlanVersion})</span>
            <span>{snapshot.swarmNodes.length} tasks</span>
          </div>
          <div className="flex gap-3 overflow-x-auto pb-1">
            {dagColumns.map((col) => (
              <div key={col.level} className="min-w-[200px] flex-1 space-y-2">
                <div className="font-mono text-3xs uppercase text-muted-foreground">
                  {col.isFallbackCycle
                    ? `Stage ${col.level + 1} (cycle)`
                    : `Stage ${col.level + 1}`}
                </div>
                {col.nodes.map((node) => (
                  <SwarmTaskCard key={node.id} node={node} />
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </SettingsSection>
  );
}
