// @effect-diagnostics globalDate:off - In-memory diagnostics registry stamps wall-clock millis synchronously.
/**
 * In-memory registry surfacing live Native Engine status, Context, Autonomy, and Swarm DAG snapshots.
 */

import type {
  NativeEngineContextSession,
  NativeEngineStatusSnapshot,
  NativeEngineSwarmNode,
  NativeEngineTodoSummary,
} from "@thehalfmoon/contracts";

import { resolveZainEnginePath } from "./resolveZainEnginePath.ts";

const MAX_TRACKED_SESSIONS = 128;

interface InspectorMutableState {
  engineBinaryFound: boolean;
  daemonRunning: boolean;
  coreMediationEnforced: boolean;
  fencingEpoch: number | null;
  env: NodeJS.ProcessEnv | null;
  platform: NodeJS.Platform | null;
  sessions: Map<string, NativeEngineContextSession>;
  swarmPlanVersion: number;
  swarmNodes: NativeEngineSwarmNode[];
  updatedAtMs: number;
}

const inspectorState: InspectorMutableState = {
  engineBinaryFound: false,
  daemonRunning: false,
  coreMediationEnforced: false,
  fencingEpoch: null,
  env: null,
  platform: null,
  sessions: new Map(),
  swarmPlanVersion: 0,
  swarmNodes: [],
  updatedAtMs: 0,
};

function touchNow(): number {
  const now = Date.now();
  inspectorState.updatedAtMs = now;
  return now;
}

export function recordNativeEngineDaemonState(input: {
  readonly daemonRunning: boolean;
  readonly engineBinaryFound?: boolean | undefined;
  readonly coreMediationEnforced?: boolean | undefined;
  readonly fencingEpoch?: number | null | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): void {
  inspectorState.daemonRunning = input.daemonRunning;
  if (input.engineBinaryFound !== undefined) {
    inspectorState.engineBinaryFound = input.engineBinaryFound;
  }
  if (input.coreMediationEnforced !== undefined) {
    inspectorState.coreMediationEnforced = input.coreMediationEnforced;
  }
  if (input.fencingEpoch !== undefined) {
    inspectorState.fencingEpoch = input.fencingEpoch;
  }
  if (input.env !== undefined) {
    inspectorState.env = input.env;
  }
  if (input.platform !== undefined) {
    inspectorState.platform = input.platform;
  }
  if (!input.daemonRunning) {
    inspectorState.sessions.clear();
  }
  touchNow();
}

export function recordNativeEngineSessionSnapshot(input: {
  readonly sessionId: string;
  readonly title?: string | undefined;
  readonly status?: string | undefined;
  readonly tokensEstimate?: number | undefined;
  readonly effectiveBudget?: number | undefined;
  readonly utilizationPct?: number | undefined;
  readonly compactionCount?: number | undefined;
  readonly preservedAnchors?: number | undefined;
  readonly autonomy?: NativeEngineTodoSummary | undefined;
}): void {
  const existing = inspectorState.sessions.get(input.sessionId);
  const now = touchNow();
  const next: NativeEngineContextSession = {
    sessionId: input.sessionId,
    ...(input.title !== undefined
      ? { title: input.title }
      : existing?.title !== undefined
        ? { title: existing.title }
        : {}),
    status: input.status ?? existing?.status ?? "idle",
    tokensEstimate: input.tokensEstimate ?? existing?.tokensEstimate ?? 0,
    effectiveBudget: input.effectiveBudget ?? existing?.effectiveBudget ?? 128_000,
    utilizationPct: input.utilizationPct ?? existing?.utilizationPct ?? 0,
    compactionCount: input.compactionCount ?? existing?.compactionCount ?? 0,
    preservedAnchors: input.preservedAnchors ?? existing?.preservedAnchors ?? 0,
    updatedAtMs: now,
    ...(input.autonomy !== undefined
      ? { autonomy: input.autonomy }
      : existing?.autonomy !== undefined
        ? { autonomy: existing.autonomy }
        : {}),
  };
  inspectorState.sessions.set(input.sessionId, next);
  if (inspectorState.sessions.size > MAX_TRACKED_SESSIONS) {
    const oldestKey = inspectorState.sessions.keys().next().value;
    if (oldestKey !== undefined) {
      inspectorState.sessions.delete(oldestKey);
    }
  }
}

export function recordNativeEngineSwarmPlan(input: {
  readonly version: number;
  readonly nodes: ReadonlyArray<NativeEngineSwarmNode>;
}): void {
  const now = touchNow();
  inspectorState.swarmPlanVersion = input.version;
  inspectorState.swarmNodes = input.nodes.map((node) => ({
    ...node,
    blockedBy: [...node.blockedBy],
    fileScope: [...node.fileScope],
    updatedAtMs: node.updatedAtMs ?? now,
  }));
}

export function updateNativeEngineSwarmNode(input: {
  readonly taskId: string;
  readonly status: string;
  readonly assignedTo?: string | undefined;
}): void {
  const now = touchNow();
  let updated = false;
  inspectorState.swarmNodes = inspectorState.swarmNodes.map((node) => {
    if (node.id !== input.taskId) return node;
    updated = true;
    return {
      ...node,
      status: input.status,
      ...(input.assignedTo !== undefined ? { assignedTo: input.assignedTo } : {}),
      updatedAtMs: now,
    };
  });
  if (!updated) {
    inspectorState.swarmNodes.push({
      id: input.taskId,
      content: input.taskId,
      status: input.status,
      priority: "medium",
      ...(input.assignedTo !== undefined ? { assignedTo: input.assignedTo } : {}),
      blockedBy: [],
      fileScope: [],
      updatedAtMs: now,
    });
  }
}

function checkEngineBinaryAvailable(hostContext?: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): boolean {
  if (inspectorState.engineBinaryFound) {
    return true;
  }
  const probeEnv = inspectorState.env ?? hostContext?.env ?? null;
  const probePlatform = inspectorState.platform ?? hostContext?.platform ?? null;
  if (probeEnv === null || probePlatform === null) {
    return false;
  }
  try {
    resolveZainEnginePath({
      env: probeEnv,
      platform: probePlatform,
    });
    return true;
  } catch {
    return false;
  }
}

export function parseAutonomySummaryFromRuntimeData(
  data: Record<string, unknown>,
): NativeEngineTodoSummary {
  return {
    totalTodos: Number(data.total_todos ?? 0),
    incompleteTodos: Number(data.incomplete_todos ?? 0),
    completedTodos: Number(data.completed_todos ?? 0),
    blockedTodos: Number(data.blocked_todos ?? 0),
    iteration: Number(data.iteration ?? 0),
    maxIterations: Number(data.max_iterations ?? 10),
    pausedForApproval: Boolean(data.paused_for_approval ?? false),
    ...(typeof data.pending_approval_id === "string" && data.pending_approval_id.length > 0
      ? { pendingApprovalId: data.pending_approval_id }
      : {}),
    approvalGranted: Boolean(data.approval_granted ?? false),
    verificationPassed: Boolean(data.verification_passed ?? false),
    ...(typeof data.last_decision === "string" && data.last_decision.length > 0
      ? { lastDecision: data.last_decision }
      : {}),
  };
}

export function getNativeEngineStatusSnapshot(
  sessionId?: string,
  hostContext?: { readonly env: NodeJS.ProcessEnv; readonly platform: NodeJS.Platform },
): NativeEngineStatusSnapshot {
  const allSessions = [...inspectorState.sessions.values()].sort(
    (a, b) => b.updatedAtMs - a.updatedAtMs,
  );
  const filteredSessions =
    sessionId !== undefined && sessionId.trim().length > 0
      ? allSessions.filter((s) => s.sessionId === sessionId)
      : allSessions;

  return {
    engineBinaryFound: checkEngineBinaryAvailable(hostContext),
    daemonRunning: inspectorState.daemonRunning,
    coreMediationEnforced: inspectorState.coreMediationEnforced,
    fencingEpoch: inspectorState.fencingEpoch,
    activeSessionCount: inspectorState.sessions.size,
    sessions: filteredSessions,
    swarmPlanVersion: inspectorState.swarmPlanVersion,
    swarmNodes: inspectorState.swarmNodes,
    updatedAtMs: inspectorState.updatedAtMs || Date.now(),
  };
}
