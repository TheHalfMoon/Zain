import * as Schema from "effect/Schema";

export const NativeEngineSwarmNodeSchema = Schema.Struct({
  id: Schema.String,
  content: Schema.String,
  status: Schema.String,
  priority: Schema.String,
  assignedTo: Schema.optionalKey(Schema.String),
  blockedBy: Schema.Array(Schema.String),
  fileScope: Schema.Array(Schema.String),
  subsystem: Schema.optionalKey(Schema.String),
  updatedAtMs: Schema.optionalKey(Schema.Number),
});
export type NativeEngineSwarmNode = typeof NativeEngineSwarmNodeSchema.Type;

export const NativeEngineTodoSummarySchema = Schema.Struct({
  totalTodos: Schema.Number,
  incompleteTodos: Schema.Number,
  completedTodos: Schema.Number,
  blockedTodos: Schema.Number,
  iteration: Schema.Number,
  maxIterations: Schema.Number,
  pausedForApproval: Schema.Boolean,
  pendingApprovalId: Schema.optionalKey(Schema.String),
  approvalGranted: Schema.Boolean,
  verificationPassed: Schema.Boolean,
  lastDecision: Schema.optionalKey(Schema.String),
});
export type NativeEngineTodoSummary = typeof NativeEngineTodoSummarySchema.Type;

export const NativeEngineContextSessionSchema = Schema.Struct({
  sessionId: Schema.String,
  title: Schema.optionalKey(Schema.String),
  status: Schema.String,
  tokensEstimate: Schema.Number,
  effectiveBudget: Schema.Number,
  utilizationPct: Schema.Number,
  compactionCount: Schema.Number,
  preservedAnchors: Schema.Number,
  updatedAtMs: Schema.Number,
  autonomy: Schema.optionalKey(NativeEngineTodoSummarySchema),
});
export type NativeEngineContextSession = typeof NativeEngineContextSessionSchema.Type;

export const NativeEngineStatusSnapshotSchema = Schema.Struct({
  engineBinaryFound: Schema.Boolean,
  daemonRunning: Schema.Boolean,
  coreMediationEnforced: Schema.Boolean,
  fencingEpoch: Schema.NullOr(Schema.Number),
  activeSessionCount: Schema.Number,
  sessions: Schema.Array(NativeEngineContextSessionSchema),
  swarmPlanVersion: Schema.Number,
  swarmNodes: Schema.Array(NativeEngineSwarmNodeSchema),
  updatedAtMs: Schema.Number,
});
export type NativeEngineStatusSnapshot = typeof NativeEngineStatusSnapshotSchema.Type;

export const NativeEngineInspectInput = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
});
export type NativeEngineInspectInput = typeof NativeEngineInspectInput.Type;

export const NativeEngineInspectResult = NativeEngineStatusSnapshotSchema;
export type NativeEngineInspectResult = NativeEngineStatusSnapshot;
