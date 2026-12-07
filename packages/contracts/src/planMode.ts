import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const PlanSessionStateSchema = Schema.Literals(["ACTIVE", "INVALIDATED", "CLOSED"]);
export type PlanSessionState = typeof PlanSessionStateSchema.Type;

export const PlanEnforcementCoverageSchema = Schema.Literals(["MEDIATED_ONLY", "UNKNOWN"]);
export type PlanEnforcementCoverage = typeof PlanEnforcementCoverageSchema.Type;

export const PlanSessionSnapshotSchema = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  projectId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  planPath: TrimmedNonEmptyString,
  baseCommit: TrimmedNonEmptyString,
  state: PlanSessionStateSchema,
  coverageStatus: PlanEnforcementCoverageSchema,
  fencingEpoch: Schema.Number,
  violationReason: Schema.optionalKey(Schema.String),
  violatedPaths: Schema.Array(Schema.String),
  ledgerSeq: Schema.Number,
  ledgerHash: Schema.String,
});
export type PlanSessionSnapshot = typeof PlanSessionSnapshotSchema.Type;

export const PlanSessionOpenRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  planPath: TrimmedNonEmptyString,
  baseCommit: TrimmedNonEmptyString,
  coverageStatus: Schema.optionalKey(PlanEnforcementCoverageSchema),
  providerKind: Schema.optionalKey(TrimmedNonEmptyString),
  executionTransport: Schema.optionalKey(Schema.Literals(["sdk", "app-server", "acp", "pty-cli"])),
  workspaceFilesBeforeTurn: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type PlanSessionOpenRequest = typeof PlanSessionOpenRequestSchema.Type;

export const PlanSessionInvalidateRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
  violatedPaths: Schema.Array(Schema.String),
});
export type PlanSessionInvalidateRequest = typeof PlanSessionInvalidateRequestSchema.Type;

export const PlanSessionCloseRequestSchema = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  sessionId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type PlanSessionCloseRequest = typeof PlanSessionCloseRequestSchema.Type;

export const PlanEnforcementDisplaySchema = Schema.Struct({
  modeLabel: Schema.String,
  badgeLabel: Schema.String,
  enforced: Schema.Boolean,
  canApprove: Schema.Boolean,
  invalidated: Schema.Boolean,
  coverageStatus: PlanEnforcementCoverageSchema,
  violationReason: Schema.optionalKey(Schema.String),
  violatedPaths: Schema.Array(Schema.String),
});
export type PlanEnforcementDisplay = typeof PlanEnforcementDisplaySchema.Type;

export const PlanSessionResponseSchema = Schema.Struct({
  session: Schema.optionalKey(PlanSessionSnapshotSchema),
  enforcementDisplay: Schema.optionalKey(PlanEnforcementDisplaySchema),
  ledgerSeq: Schema.optionalKey(Schema.Number),
  ledgerHash: Schema.optionalKey(Schema.String),
});
export type PlanSessionResponse = typeof PlanSessionResponseSchema.Type;

export const PlanWorkerEligibilityResultSchema = Schema.Struct({
  eligible: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  providerKind: Schema.String,
});
export type PlanWorkerEligibilityResult = typeof PlanWorkerEligibilityResultSchema.Type;

const UNMEDIATED_PLAN_WORKER_KINDS = new Set([
  "cli",
  "terminal",
  "terminal-cli",
  "pty",
  "pty-cli",
  "cli_agent",
  "opencode",
  "pi",
]);

const UNMEDIATED_PLAN_WORKER_PREFIXES = [
  "pty:",
  "cli:",
  "opencode:",
  "pi:",
  "terminal:",
  "cli_agent:",
] as const;

/**
 * Computes fail-closed Plan Mode disclosure labels (`L-01` / `L-02` / `L-03` / `COV-07`).
 * `UNKNOWN` coverage never claims enforcement; `INVALIDATED` disables plan approval.
 */
export function computePlanEnforcementDisplay(
  input: {
    readonly state: PlanSessionState | "UNENFORCED";
    readonly coreMediated: boolean;
    readonly coverageStatus: PlanEnforcementCoverage;
    readonly violationReason?: string | undefined;
    readonly violatedPaths?: ReadonlyArray<string> | undefined;
  },
  options?: {
    /** Test-only `COV-07` mutation control: ignores UNKNOWN coverage disclosure when true. */
    readonly mutationIgnoreUnknownCoverageLabel?: boolean | undefined;
  },
): PlanEnforcementDisplay {
  const violatedPaths = input.violatedPaths ? [...input.violatedPaths] : [];
  if (input.state === "INVALIDATED") {
    return {
      modeLabel: "Plan mode invalidated: out-of-path violation detected",
      badgeLabel: "Invalidated (violation)",
      enforced: false,
      canApprove: false,
      invalidated: true,
      coverageStatus: input.coverageStatus,
      ...(input.violationReason !== undefined ? { violationReason: input.violationReason } : {}),
      violatedPaths,
    };
  }

  if (!input.coreMediated || input.state === "UNENFORCED" || input.state === "CLOSED") {
    return {
      modeLabel: "Not yet enforced · Instruction-only",
      badgeLabel: "Unenforced",
      enforced: false,
      canApprove: false,
      invalidated: false,
      coverageStatus: input.coverageStatus,
      violatedPaths: [],
    };
  }

  if (input.coverageStatus === "UNKNOWN" && options?.mutationIgnoreUnknownCoverageLabel !== true) {
    return {
      modeLabel: "Plan mode: not enforced (UNKNOWN coverage)",
      badgeLabel: "Not enforced (UNKNOWN coverage)",
      enforced: false,
      canApprove: true,
      invalidated: false,
      coverageStatus: "UNKNOWN",
      violatedPaths: [],
    };
  }

  return {
    modeLabel: "Core PLAN_READONLY (mediated writes confined to plan path)",
    badgeLabel: "Core PLAN_READONLY",
    enforced: true,
    canApprove: true,
    invalidated: false,
    coverageStatus: input.coverageStatus,
    violatedPaths: [],
  };
}

/**
 * Enforces `L-03` / `N10`: PTY CLI and unmediated providers are refused as Plan Mode workers
 * until OS containment lands (`P8`).
 */
export function evaluatePlanWorkerEligibility(
  input: {
    readonly providerKind: string;
    readonly executionTransport?: "sdk" | "app-server" | "acp" | "pty-cli" | undefined;
  },
  options?: {
    /** Test-only `N10` mutation control: permits PTY CLI workers in Plan Mode when true. */
    readonly mutationAllowCliWorkerInPlanMode?: boolean | undefined;
  },
): PlanWorkerEligibilityResult {
  const normalizedKind = input.providerKind.trim().toLowerCase();
  if (options?.mutationAllowCliWorkerInPlanMode === true) {
    return {
      eligible: true,
      providerKind: input.providerKind,
    };
  }

  if (
    input.executionTransport === "pty-cli" ||
    UNMEDIATED_PLAN_WORKER_KINDS.has(normalizedKind) ||
    UNMEDIATED_PLAN_WORKER_PREFIXES.some((prefix) => normalizedKind.startsWith(prefix))
  ) {
    return {
      eligible: false,
      reason:
        "PTY CLI and unmediated workers are refused in Plan Mode (N10). Select a Core-mediated provider (Claude, Codex, or qualified ACP).",
      providerKind: input.providerKind,
    };
  }

  return {
    eligible: true,
    providerKind: input.providerKind,
  };
}

/**
 * Maps provider enforcement telemetry (`18 §1` & `17 §2.4`) to Plan Mode coverage posture.
 */
export function derivePlanCoverageForProvider(
  providerKind: string,
  executionTransport?: "sdk" | "app-server" | "acp" | "pty-cli" | undefined,
): PlanEnforcementCoverage {
  return providerKind.trim().toLowerCase() === "claude" && executionTransport !== "pty-cli"
    ? "MEDIATED_ONLY"
    : "UNKNOWN";
}
