import type { NativeEngineStatusSnapshot, NativeEngineSwarmNode } from "@thehalfmoon/contracts";

export const EMPTY_NATIVE_ENGINE_SNAPSHOT: NativeEngineStatusSnapshot = {
  engineBinaryFound: false,
  daemonRunning: false,
  coreMediationEnforced: false,
  fencingEpoch: null,
  activeSessionCount: 0,
  sessions: [],
  swarmPlanVersion: 0,
  swarmNodes: [],
  updatedAtMs: 0,
};

export interface SwarmDagColumn {
  readonly level: number;
  readonly isFallbackCycle: boolean;
  readonly nodes: ReadonlyArray<NativeEngineSwarmNode>;
}

export interface SwarmNodeDelta {
  readonly id: string;
  readonly status?: string | undefined;
  readonly assignedTo?: string | undefined;
  readonly updatedAtMs?: number | undefined;
}

export interface ContextUtilizationSummary {
  readonly pct: number;
  readonly tone: "default" | "warning" | "danger";
  readonly label: string;
}

const COMPACT_NUMBER = new Intl.NumberFormat();

export function formatContextUtilization(
  tokensEstimate: number,
  effectiveBudget: number,
): ContextUtilizationSummary {
  const safeBudget =
    Number.isFinite(effectiveBudget) && effectiveBudget > 0 ? effectiveBudget : 128_000;
  const safeTokens = Number.isFinite(tokensEstimate) && tokensEstimate >= 0 ? tokensEstimate : 0;
  const rawPct = (safeTokens / safeBudget) * 100;
  const pct = Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10));
  const tone = pct >= 90 ? "danger" : pct >= 75 ? "warning" : "default";
  return {
    pct,
    tone,
    label: `${COMPACT_NUMBER.format(Math.round(safeTokens))} / ${COMPACT_NUMBER.format(Math.round(safeBudget))} tok (${pct}%)`,
  };
}

/**
 * Groups Swarm DAG nodes into parallel topological levels using Kahn's O(V + E) algorithm.
 * Unknown dependency references are ignored so partial snapshots stay renderable, and cycles
 * degrade cleanly into a trailing fallback column without throwing.
 */
export function computeSwarmDagLevels(
  nodes: ReadonlyArray<NativeEngineSwarmNode>,
): ReadonlyArray<SwarmDagColumn> {
  if (nodes.length === 0) {
    return [];
  }

  const byId = new Map<string, NativeEngineSwarmNode>();
  const children = new Map<string, string[]>();
  const indegree = new Map<string, number>();

  for (const node of nodes) {
    byId.set(node.id, node);
    children.set(node.id, []);
    indegree.set(node.id, 0);
  }

  for (const node of nodes) {
    let validDeps = 0;
    const seenDeps = new Set<string>();
    for (const dep of node.blockedBy) {
      if (dep === node.id || !byId.has(dep) || seenDeps.has(dep)) {
        continue;
      }
      seenDeps.add(dep);
      children.get(dep)!.push(node.id);
      validDeps++;
    }
    indegree.set(node.id, validDeps);
  }

  let frontier: string[] = [];
  for (const node of nodes) {
    if ((indegree.get(node.id) ?? 0) === 0) {
      frontier.push(node.id);
    }
  }
  frontier.sort();

  const placed = new Set<string>();
  const columns: SwarmDagColumn[] = [];
  let level = 0;

  while (frontier.length > 0) {
    const levelNodes: NativeEngineSwarmNode[] = [];
    const nextFrontier: string[] = [];

    for (const id of frontier) {
      if (placed.has(id)) continue;
      placed.add(id);
      const node = byId.get(id);
      if (node !== undefined) {
        levelNodes.push(node);
      }
      for (const childId of children.get(id) ?? []) {
        const nextDegree = (indegree.get(childId) ?? 1) - 1;
        indegree.set(childId, nextDegree);
        if (nextDegree === 0) {
          nextFrontier.push(childId);
        }
      }
    }

    if (levelNodes.length > 0) {
      columns.push({ level, isFallbackCycle: false, nodes: levelNodes });
      level++;
    }
    nextFrontier.sort();
    frontier = nextFrontier;
  }

  if (placed.size < nodes.length) {
    const remaining = nodes
      .filter((node) => !placed.has(node.id))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (remaining.length > 0) {
      columns.push({ level, isFallbackCycle: true, nodes: remaining });
    }
  }

  return columns;
}

/**
 * Applies incremental stream updates while preserving referential identity for unchanged nodes
 * so memoized Swarm cards skip redundant re-renders during multi-agent bursts.
 */
export function applySwarmStreamDelta(
  previous: ReadonlyArray<NativeEngineSwarmNode>,
  deltas: ReadonlyArray<SwarmNodeDelta>,
): ReadonlyArray<NativeEngineSwarmNode> {
  if (deltas.length === 0) {
    return previous;
  }
  const byId = new Map<string, SwarmNodeDelta>();
  for (const delta of deltas) {
    byId.set(delta.id, delta);
  }
  let changed = false;
  const next = previous.map((node) => {
    const patch = byId.get(node.id);
    if (patch === undefined) {
      return node;
    }
    const nextStatus = patch.status ?? node.status;
    const nextAssigned = patch.assignedTo ?? node.assignedTo;
    const nextUpdated = patch.updatedAtMs ?? node.updatedAtMs;
    if (
      nextStatus === node.status &&
      nextAssigned === node.assignedTo &&
      nextUpdated === node.updatedAtMs
    ) {
      return node;
    }
    changed = true;
    return {
      ...node,
      status: nextStatus,
      ...(nextAssigned !== undefined ? { assignedTo: nextAssigned } : {}),
      ...(nextUpdated !== undefined ? { updatedAtMs: nextUpdated } : {}),
    };
  });
  return changed ? next : previous;
}
