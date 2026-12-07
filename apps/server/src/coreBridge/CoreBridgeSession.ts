// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - process boundary uses node child_process until ProcessHost (C-25).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import {
  derivePlanCoverageForProvider,
  evaluatePlanWorkerEligibility,
} from "@thehalfmoon/contracts";
import type {
  ApprovalCredentialSummary,
  ApprovalDisplayLevel,
  ApprovalLevel,
  CoreApprovalChallengeBundle,
  CoreApprovalPrepareRequest,
  CoreApprovalStatus,
  CoreApprovalSubmitInput,
  CoreApprovalSubmitResult,
  CoreGrantListRequest,
  CoreGrantListResponse,
  CoreGrantRevokeRequest,
  CoreGrantRevokeResult,
  CoreGrantSummary,
  CoreInboxExpiredItem,
  CoreInboxOutcomeRecord,
  CoreInboxPendingApproval,
  CoreInboxSnapshot,
  CoreInboxSnapshotRequest,
  CoreInboxUnknownOutcome,
  CoreModeSetRequest,
  CoreModeStatus,
  CoreOperatingMode,
  CoreTrustIndicator,
  LedgerAnchorRequest,
  LedgerAnchorResult,
  LedgerAnchorStatus,
  LedgerVerifyReport,
  LedgerVerifyRequest,
  ModelRoleKind,
  PlanEnforcementCoverage,
  PlanSessionCloseRequest,
  PlanSessionInvalidateRequest,
  PlanSessionOpenRequest,
  PlanSessionResponse,
  PlanSessionSnapshot,
  PlanSessionState,
  RolePinListRequest,
  RolePinListResult,
  RolePinSetInput,
  RolePinSetResult,
  RolePinVerifyInput,
  RolePinVerifyResult,
  RoleRoutePin,
  WebAuthnAssertionInput,
} from "@thehalfmoon/contracts";

import {
  CoreBridgeError,
  mapProtocolErrorCodeToReason,
  type CoreBridgeFailureReason,
} from "./CoreBridge.ts";
import { encodeFrame, tryDecodeFrames, FrameCodecError } from "./frameCodec.ts";
import {
  resolveZainCorePath,
  ZainCorePathError,
  type ResolveZainCorePathInput,
} from "./resolveZainCorePath.ts";

const CHUNK_SOFT_LIMIT_BYTES = 60 * 1024;
const RAW_CHUNK_BYTES = 36 * 1024;
const MAX_CONCURRENT_CHUNK_STREAMS = 16;
const MAX_REASSEMBLED_CHUNK_BYTES = 4 * 1024 * 1024;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export type CoreBridgeSessionOptions = ResolveZainCorePathInput & {
  readonly dataRoot: string;
  readonly timeoutMs?: number;
  readonly spawn?: typeof NodeChildProcess.spawn;
  readonly childEnv?: NodeJS.ProcessEnv;
};

export type CoreBridgeSessionState = "stopped" | "starting" | "running" | "restarting";

export type CorePolicyRuleInput = {
  readonly id: string;
  readonly effect_class_prefix: string;
  readonly target_contains?: string;
  readonly scope?: string;
  readonly effect: "allow" | "ask" | "blocked";
};

export type CorePolicySetInput = {
  readonly projectId: string;
  readonly mode: "manual" | "auto" | "skip";
  readonly rules?: ReadonlyArray<CorePolicyRuleInput>;
  readonly extraCriticalScopes?: ReadonlyArray<string>;
};

export type CorePolicySetResult = {
  readonly projectId: string;
  readonly mode: string;
  readonly criticalScopes: ReadonlyArray<string>;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
};

export type CoreEffectProposeInput = {
  readonly projectId: string;
  readonly logicalOperationId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly principalId?: string;
  readonly missionId?: string;
  readonly clientOperationKey?: string;
  readonly attemptId?: string;
  readonly mediation?: "MEDIATED" | "UNMEDIATED";
  readonly permissionMode?: "manual" | "auto" | "skip";
  readonly scopes?: ReadonlyArray<string>;
  readonly secretHandles?: ReadonlyArray<string>;
  readonly explicitDecision?: "ALLOW" | "DENY";
  readonly authorizationGrantId?: string;
  readonly ttlMs?: number;
  readonly planSessionId?: string;
};

export type CorePlanSessionGetInput = {
  readonly projectId: string;
  readonly sessionId?: string | undefined;
  readonly threadId?: string | undefined;
};

export type CoreEffectProposeResult = {
  readonly decision: string;
  readonly grantId: string;
  readonly replayClass: string;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
  readonly logicalOperationId?: string;
  readonly policyReason?: string;
  readonly proposalId?: string;
  readonly coreMode?: string;
  readonly observedWouldDecide?: string;
};

export type CoreEffectDispatchInput = {
  readonly projectId: string;
  readonly grantId: string;
  readonly executionIdentity: string;
  readonly expectedLogicalOperationId?: string | undefined;
  readonly expectedEffectClass?: string | undefined;
  readonly expectedExactTarget?: string | undefined;
  readonly expectedInputDigest?: string | undefined;
};

export type CoreEffectDispatchResult = {
  readonly dispatchId: string;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
};

export type CoreMediatedTreeMutation = {
  readonly relativePath: string;
  readonly kind: "write" | "delete";
  readonly mode?: string | undefined;
  readonly contentSha256?: string | undefined;
};

export type CoreTreeEntry = {
  readonly relativePath: string;
  readonly mode: string;
  readonly contentSha256: string;
};

export type CoreExecutionContextCoverage = {
  readonly contextId: string;
  readonly missionId: string;
  readonly contextKind: string;
  readonly fs: "COVERED" | "CONTAINED" | "UNKNOWN";
  readonly net: "COVERED" | "CONTAINED" | "UNKNOWN";
  readonly proc: "COVERED" | "CONTAINED" | "UNKNOWN";
  readonly terminated: boolean;
};

export type CoreCoverageRecordContextInput = {
  readonly projectId: string;
  readonly missionId: string;
  readonly contextId: string;
  readonly contextKind: string;
  readonly declaresNoNetwork?: boolean | undefined;
  readonly event?: string | undefined;
};

export type CoreCoverageRecordContextResult = {
  readonly context: CoreExecutionContextCoverage;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
};

export type CoreCoverageEvaluateInput = {
  readonly projectId: string;
  readonly missionId: string;
  readonly declaredScopes?: ReadonlyArray<string> | undefined;
  readonly baseTree?: ReadonlyArray<CoreTreeEntry> | undefined;
  readonly candidateTree?: ReadonlyArray<CoreTreeEntry> | undefined;
  readonly evaluatorPassed: boolean;
};

export type CoreCoverageEvaluateResult = {
  readonly projectId: string;
  readonly missionId: string;
  readonly aceEquivalent: boolean;
  readonly divergentPaths: ReadonlyArray<string>;
  readonly causalProvenanceVerified: boolean;
  readonly effectiveCriticalScopes: ReadonlyArray<string>;
  readonly requiredDimensions: ReadonlyArray<string>;
  readonly unknownContexts: ReadonlyArray<string>;
  readonly contexts: ReadonlyArray<CoreExecutionContextCoverage>;
  readonly completionCeiling:
    | "COMPLETED_TRUSTED"
    | "COMPLETED_CONTENT_EQUIVALENT"
    | "COMPLETED_WITH_UNMEDIATED_LIMITATION"
    | "NOT_COMPLETE";
  readonly r1CompletionClaimActive: boolean;
};

export type CoreEffectReportInput = {
  readonly projectId: string;
  readonly dispatchId: string;
  readonly outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN";
  readonly postconditionDigest?: string;
  readonly contentObservation?: "CONTENT_EQUIVALENT" | "CONTENT_DIFFERENT" | "NOT_OBSERVED";
  readonly treeMutations?: ReadonlyArray<CoreMediatedTreeMutation> | undefined;
  readonly contextId?: string | undefined;
};

export type CoreEffectReportResult = {
  readonly outcome: string;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
  readonly contentObservation?: string;
};

export type CoreReconcileEvidenceInput = {
  readonly observed_after_dispatch?: boolean;
  readonly provider_fresh?: boolean;
  readonly recorded_staged_object_id?: string;
  readonly recorded_preimage_object_id?: string;
  readonly current_target_object_id?: string;
  readonly staged_object_present?: boolean;
  readonly executor_quiescent?: boolean;
  readonly staging_consumed_in_journal?: boolean;
  readonly expected_old_oid?: string;
  readonly expected_new_oid?: string;
  readonly current_ref_oid?: string;
  readonly reflog_has_op_marker?: boolean;
  readonly reflog_intact_since_dispatch?: boolean;
  readonly push_response_recorded?: boolean;
  readonly remote_ref_oid?: string;
  readonly pr_response_recorded?: boolean;
  readonly pr_found_with_op_marker?: boolean;
  readonly merge_response_recorded?: boolean;
  readonly terminal_failure_response?: boolean;
  readonly pinned_head_sha?: string;
  readonly current_pr_head_sha?: string;
  readonly pr_merged?: boolean;
  readonly merged_by_matches_credential?: boolean;
  readonly merge_event_after_dispatch?: boolean;
  readonly idempotency_key_result?: string;
  readonly response_recorded?: boolean;
  readonly quarantine_file_recorded?: boolean;
  readonly download_session_closed_without_file?: boolean;
  readonly continuation_receipt_present?: boolean;
  readonly server_confirmed_no_receipt_and_epoch_current?: boolean;
};

export type CoreEffectReconcileInput = {
  readonly mode: "process_loss" | "observation";
  readonly projectId?: string;
  readonly dispatchId?: string;
  readonly hasOperationReceipt?: boolean;
  readonly executorQuiescent?: boolean;
  readonly stagedUnconsumedAndPreimageIntact?: boolean;
  readonly contentObservation?: "CONTENT_EQUIVALENT" | "CONTENT_DIFFERENT" | "NOT_OBSERVED";
  readonly postconditionDigest?: string;
  readonly evidence?: CoreReconcileEvidenceInput;
};

export type CoreReconciledDispatchOutcome = {
  readonly dispatchId: string;
  readonly logicalOperationId: string;
  readonly effectClass: string;
  readonly replayClass: string;
  readonly outcome: string;
  readonly contentObservation: string;
  readonly retrySafety: string;
  readonly ledgerSeq: number;
  readonly ledgerHash: string;
};

export type CoreOpenDispatchRecord = {
  readonly dispatchId: string;
  readonly grantId: string;
  readonly logicalOperationId: string;
  readonly projectId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly executionIdentity: string;
  readonly replayClass: string;
  readonly fencingEpoch: number;
};

export type CoreLedgerVerifyResult = LedgerVerifyReport;

export type CoreLedgerExportResult = {
  readonly jsonl: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly headHash: string;
};

type ChunkAssemblyState = {
  expectedSeq: number;
  readonly chunks: Buffer[];
  totalBytes: number;
};

type PendingRequest = {
  readonly launchId: number;
  readonly requestId: number;
  readonly operation: string;
  readonly resolve: (frame: Record<string, unknown>) => void;
  readonly reject: (error: CoreBridgeError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const readString = (obj: Record<string, unknown>, key: string, ctx: string): string => {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new CoreBridgeError("malformed_response", `${ctx} missing string \`${key}\``);
  }
  return val;
};

const readNumber = (obj: Record<string, unknown>, key: string, ctx: string): number => {
  const val = obj[key];
  if (typeof val !== "number") {
    throw new CoreBridgeError("malformed_response", `${ctx} missing number \`${key}\``);
  }
  return val;
};

const readStringArray = (
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
): ReadonlyArray<string> => {
  const val = obj[key];
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new CoreBridgeError("malformed_response", `${ctx} missing string[] \`${key}\``);
  }
  return val;
};

/**
 * C-02/C-06: long-lived Protocol V2 framed Core process with OS lock, fencing
 * epoch capture, chunked framing, strict monotonicity (`PROTO-01`), and typed
 * Policy / Effect / Ledger RPCs.
 */
export class CoreBridgeSession {
  #options: CoreBridgeSessionOptions;
  #state: CoreBridgeSessionState = "stopped";
  #child: NodeChildProcess.ChildProcess | null = null;
  #childExitPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #startPromise: Promise<void> | null = null;
  #stdout: Buffer = Buffer.alloc(0);
  #nextRequestId = 1;
  #launchId = 1;
  #spawnCount = 0;
  #fencingEpoch: number | null = null;
  #lastCoreReqId = 0;
  #nextStreamId = 1;
  #chunkStreams = new Map<number, ChunkAssemblyState>();
  #pending = new Map<number, PendingRequest>();
  #corePath: string | null = null;
  /** Bumped on each spawn so stale exit handlers cannot poison a restarted child. */
  #generation = 0;

  constructor(options: CoreBridgeSessionOptions) {
    this.#options = options;
  }

  get state(): CoreBridgeSessionState {
    return this.#state;
  }

  get corePath(): string | null {
    return this.#corePath;
  }

  get fencingEpoch(): number | null {
    return this.#fencingEpoch;
  }

  /** Test-only helper for W1 crash-recovery fault injection without private field casts. */
  killChildForTesting(): void {
    const child = this.#child;
    if (child !== null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore if already dead
      }
    }
  }

  async start(): Promise<void> {
    while (this.#stopPromise !== null) {
      await this.#stopPromise;
    }
    if (this.#state === "running") {
      return;
    }
    if (this.#startPromise !== null) {
      return this.#startPromise;
    }
    let settledSynchronously = false;
    const promise: Promise<void> = (async () => {
      this.#state = "starting";
      try {
        await this.#spawnChild();
        await this.health();
        const ver = await this.version();
        this.#fencingEpoch = ver.fencingEpoch ?? null;
        this.#state = "running";
      } catch (error) {
        await this.stop();
        throw error;
      } finally {
        this.#startPromise = null;
        settledSynchronously = true;
      }
    })();
    if (!settledSynchronously) {
      this.#startPromise = promise;
    }
    return promise;
  }

  stop(): Promise<void> {
    if (this.#stopPromise !== null) {
      return this.#stopPromise;
    }
    let settledSynchronously = false;
    const promise: Promise<void> = (async () => {
      try {
        this.#rejectAllPending("ipc_disconnected", "CoreBridgeSession stopped");
        const child = this.#child;
        const exitPromise = this.#childExitPromise;
        if (child !== null) {
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
          if (exitPromise !== null) {
            const alreadyExited = child.exitCode !== null || child.signalCode !== null;
            if (alreadyExited) {
              await this.#awaitChildExit(exitPromise, 1_000);
            } else {
              const exitedGracefully = await this.#awaitChildExit(exitPromise, 3_000);
              if (!exitedGracefully) {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // ignore
                }
                await this.#awaitChildExit(exitPromise, 1_000);
              }
            }
          }
        }
      } finally {
        this.#child = null;
        this.#childExitPromise = null;
        this.#stdout = Buffer.alloc(0);
        this.#chunkStreams.clear();
        this.#fencingEpoch = null;
        this.#state = "stopped";
        this.#stopPromise = null;
        settledSynchronously = true;
      }
    })();
    if (!settledSynchronously) {
      this.#stopPromise = promise;
    }
    return promise;
  }

  async #awaitChildExit(exitPromise: Promise<void>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async restart(): Promise<void> {
    this.#state = "restarting";
    await this.stop();
    await this.start();
  }

  async health(): Promise<{ status: "healthy" | "degraded" }> {
    const frame = await this.#request("health", {});
    const status =
      isRecord(frame.payload) && frame.payload.status === "degraded"
        ? "degraded"
        : isRecord(frame.payload) && frame.payload.status === "healthy"
          ? "healthy"
          : null;
    if (status === null) {
      throw new CoreBridgeError("malformed_response", "Health response missing status");
    }
    return { status };
  }

  async version(): Promise<{
    coreVersion: string;
    buildId: string;
    fencingEpoch?: number;
  }> {
    const frame = await this.#request("version", {});
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "Version response missing payload");
    }
    const coreVersion =
      typeof frame.payload.core_version === "string" ? frame.payload.core_version : null;
    const buildId = typeof frame.payload.build_id === "string" ? frame.payload.build_id : null;
    if (coreVersion === null || buildId === null) {
      throw new CoreBridgeError("malformed_response", "Version response missing identity fields");
    }
    return {
      coreVersion,
      buildId,
      ...(typeof frame.payload.fencing_epoch === "number"
        ? { fencingEpoch: frame.payload.fencing_epoch }
        : {}),
    };
  }

  async capabilities(): Promise<ReadonlyArray<string>> {
    const frame = await this.#request("capabilities", {});
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "Capabilities response missing payload");
    }
    return readStringArray(frame.payload, "capabilities", "Capabilities response");
  }

  async setProjectPolicy(input: CorePolicySetInput): Promise<CorePolicySetResult> {
    const frame = await this.#request("policy.set", {
      project_id: input.projectId,
      mode: input.mode,
      rules: input.rules ?? [],
      extra_critical_scopes: input.extraCriticalScopes ?? [],
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "policy.set response missing payload");
    }
    const p = frame.payload;
    return {
      projectId: readString(p, "project_id", "policy.set"),
      mode: readString(p, "mode", "policy.set"),
      criticalScopes: readStringArray(p, "critical_scopes", "policy.set"),
      ledgerSeq: readNumber(p, "ledger_seq", "policy.set"),
      ledgerHash: readString(p, "ledger_hash", "policy.set"),
    };
  }

  async proposeEffect(input: CoreEffectProposeInput): Promise<CoreEffectProposeResult> {
    const frame = await this.#request("effect.propose", {
      project_id: input.projectId,
      logical_operation_id: input.logicalOperationId,
      effect_class: input.effectClass,
      exact_target: input.exactTarget,
      input_digest: input.inputDigest,
      ...(input.principalId !== undefined ? { principal_id: input.principalId } : {}),
      ...(input.missionId !== undefined ? { mission_id: input.missionId } : {}),
      ...(input.clientOperationKey !== undefined
        ? { client_operation_key: input.clientOperationKey }
        : {}),
      ...(input.attemptId !== undefined ? { attempt_id: input.attemptId } : {}),
      ...(input.mediation !== undefined ? { mediation: input.mediation } : {}),
      ...(input.permissionMode !== undefined ? { permission_mode: input.permissionMode } : {}),
      ...(input.scopes !== undefined ? { scopes: input.scopes } : {}),
      ...(input.secretHandles !== undefined ? { secret_handles: input.secretHandles } : {}),
      ...(input.explicitDecision !== undefined
        ? { explicit_decision: input.explicitDecision }
        : {}),
      ...(input.authorizationGrantId !== undefined
        ? { authorization_grant_id: input.authorizationGrantId }
        : {}),
      ...(input.ttlMs !== undefined ? { ttl_ms: input.ttlMs } : {}),
      ...(input.planSessionId !== undefined ? { plan_session_id: input.planSessionId } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "effect.propose response missing payload");
    }
    const p = frame.payload;
    return {
      decision: readString(p, "decision", "effect.propose"),
      grantId: readString(p, "grant_id", "effect.propose"),
      replayClass: readString(p, "replay_class", "effect.propose"),
      ledgerSeq: readNumber(p, "ledger_seq", "effect.propose"),
      ledgerHash: readString(p, "ledger_hash", "effect.propose"),
      ...(typeof p.logical_operation_id === "string"
        ? { logicalOperationId: p.logical_operation_id }
        : {}),
      ...(typeof p.policy_reason === "string" ? { policyReason: p.policy_reason } : {}),
      ...(typeof p.proposal_id === "string" ? { proposalId: p.proposal_id } : {}),
      ...(typeof p.core_mode === "string" ? { coreMode: p.core_mode } : {}),
      ...(typeof p.observed_would_decide === "string"
        ? { observedWouldDecide: p.observed_would_decide }
        : {}),
    };
  }

  async dispatchEffect(input: CoreEffectDispatchInput): Promise<CoreEffectDispatchResult> {
    const frame = await this.#request("effect.dispatch", {
      project_id: input.projectId,
      grant_id: input.grantId,
      execution_identity: input.executionIdentity,
      ...(input.expectedLogicalOperationId !== undefined
        ? { expected_logical_operation_id: input.expectedLogicalOperationId }
        : {}),
      ...(input.expectedEffectClass !== undefined
        ? { expected_effect_class: input.expectedEffectClass }
        : {}),
      ...(input.expectedExactTarget !== undefined
        ? { expected_exact_target: input.expectedExactTarget }
        : {}),
      ...(input.expectedInputDigest !== undefined
        ? { expected_input_digest: input.expectedInputDigest }
        : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "effect.dispatch response missing payload");
    }
    const p = frame.payload;
    return {
      dispatchId: readString(p, "dispatch_id", "effect.dispatch"),
      ledgerSeq: readNumber(p, "ledger_seq", "effect.dispatch"),
      ledgerHash: readString(p, "ledger_hash", "effect.dispatch"),
    };
  }

  async reportEffect(input: CoreEffectReportInput): Promise<CoreEffectReportResult> {
    const frame = await this.#request("effect.report", {
      project_id: input.projectId,
      dispatch_id: input.dispatchId,
      outcome: input.outcome,
      ...(input.postconditionDigest !== undefined
        ? { postcondition_digest: input.postconditionDigest }
        : {}),
      ...(input.contentObservation !== undefined
        ? { content_observation: input.contentObservation }
        : {}),
      ...(input.contextId !== undefined ? { context_id: input.contextId } : {}),
      ...(input.treeMutations !== undefined && input.treeMutations.length > 0
        ? {
            tree_mutations: input.treeMutations.map((mutation) => ({
              relative_path: mutation.relativePath,
              kind: mutation.kind,
              ...(mutation.mode === undefined ? {} : { mode: mutation.mode }),
              ...(mutation.contentSha256 === undefined
                ? {}
                : { content_sha256: mutation.contentSha256 }),
            })),
          }
        : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "effect.report response missing payload");
    }
    const p = frame.payload;
    return {
      outcome: readString(p, "outcome", "effect.report"),
      ledgerSeq: readNumber(p, "ledger_seq", "effect.report"),
      ledgerHash: readString(p, "ledger_hash", "effect.report"),
      ...(typeof p.content_observation === "string"
        ? { contentObservation: p.content_observation }
        : {}),
    };
  }

  async reconcileEffects(
    input: CoreEffectReconcileInput,
  ): Promise<ReadonlyArray<CoreReconciledDispatchOutcome>> {
    const frame = await this.#request("effect.reconcile", {
      mode: input.mode,
      ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input.dispatchId !== undefined ? { dispatch_id: input.dispatchId } : {}),
      ...(input.hasOperationReceipt !== undefined
        ? { has_operation_receipt: input.hasOperationReceipt }
        : {}),
      ...(input.executorQuiescent !== undefined
        ? { executor_quiescent: input.executorQuiescent }
        : {}),
      ...(input.stagedUnconsumedAndPreimageIntact !== undefined
        ? { staged_unconsumed_and_preimage_intact: input.stagedUnconsumedAndPreimageIntact }
        : {}),
      ...(input.contentObservation !== undefined
        ? { content_observation: input.contentObservation }
        : {}),
      ...(input.postconditionDigest !== undefined
        ? { postcondition_digest: input.postconditionDigest }
        : {}),
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
    });
    if (!isRecord(frame.payload) || !Array.isArray(frame.payload.reconciled)) {
      throw new CoreBridgeError(
        "malformed_response",
        "effect.reconcile response missing reconciled array",
      );
    }
    return frame.payload.reconciled.map((raw) => {
      if (!isRecord(raw)) {
        throw new CoreBridgeError("malformed_response", "reconciled item is not an object");
      }
      return {
        dispatchId: readString(raw, "dispatch_id", "effect.reconcile"),
        logicalOperationId: readString(raw, "logical_operation_id", "effect.reconcile"),
        effectClass: readString(raw, "effect_class", "effect.reconcile"),
        replayClass: readString(raw, "replay_class", "effect.reconcile"),
        outcome: readString(raw, "outcome", "effect.reconcile"),
        contentObservation: readString(raw, "content_observation", "effect.reconcile"),
        retrySafety: readString(raw, "retry_safety", "effect.reconcile"),
        ledgerSeq: readNumber(raw, "ledger_seq", "effect.reconcile"),
        ledgerHash: readString(raw, "ledger_hash", "effect.reconcile"),
      };
    });
  }

  async openDispatches(projectId?: string): Promise<ReadonlyArray<CoreOpenDispatchRecord>> {
    const frame = await this.#request(
      "core.open_dispatches",
      projectId !== undefined ? { project_id: projectId } : {},
    );
    if (!isRecord(frame.payload) || !Array.isArray(frame.payload.dispatches)) {
      throw new CoreBridgeError(
        "malformed_response",
        "core.open_dispatches response missing dispatches array",
      );
    }
    return frame.payload.dispatches.map((raw) => {
      if (!isRecord(raw)) {
        throw new CoreBridgeError("malformed_response", "open dispatch item is not an object");
      }
      return {
        dispatchId: readString(raw, "dispatch_id", "core.open_dispatches"),
        grantId: readString(raw, "grant_id", "core.open_dispatches"),
        logicalOperationId: readString(raw, "logical_operation_id", "core.open_dispatches"),
        projectId: readString(raw, "project_id", "core.open_dispatches"),
        effectClass: readString(raw, "effect_class", "core.open_dispatches"),
        exactTarget: readString(raw, "exact_target", "core.open_dispatches"),
        inputDigest: readString(raw, "input_digest", "core.open_dispatches"),
        executionIdentity: readString(raw, "execution_identity", "core.open_dispatches"),
        replayClass: readString(raw, "replay_class", "core.open_dispatches"),
        fencingEpoch: readNumber(raw, "fencing_epoch", "core.open_dispatches"),
      };
    });
  }

  async verifyLedger(input?: LedgerVerifyRequest): Promise<CoreLedgerVerifyResult> {
    const frame = await this.#request("ledger.verify", {
      ...(input?.repoPath !== undefined ? { repo_path: input.repoPath } : {}),
      ...(input?.allowedSignersPath !== undefined
        ? { allowed_signers_path: input.allowedSignersPath }
        : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "ledger.verify response missing payload");
    }
    return decodeLedgerVerifyReport(frame.payload, "ledger.verify");
  }

  async anchorLedger(input: LedgerAnchorRequest): Promise<LedgerAnchorResult> {
    const frame = await this.#request("ledger.anchor", {
      repo_path: input.repoPath,
      signing_key_path: input.signingKeyPath,
      signer_identity: input.signerIdentity,
      ...(input.allowedSignersPath !== undefined
        ? { allowed_signers_path: input.allowedSignersPath }
        : {}),
      ...(input.attachGitNote !== undefined ? { attach_git_note: input.attachGitNote } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "ledger.anchor response missing payload");
    }
    const p = frame.payload;
    return {
      tagName: readString(p, "tag_name", "ledger.anchor"),
      ...(typeof p.note_ref === "string" ? { noteRef: p.note_ref } : {}),
      headSeq: readNumber(p, "head_seq", "ledger.anchor"),
      headHash: readString(p, "head_hash", "ledger.anchor"),
      anchoredAtMs: readNumber(p, "anchored_at_ms", "ledger.anchor"),
      signerIdentity: readString(p, "signer_identity", "ledger.anchor"),
    };
  }

  async inboxSnapshot(input?: CoreInboxSnapshotRequest): Promise<CoreInboxSnapshot> {
    const frame = await this.#request("core.inbox_snapshot", {
      ...(input?.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input?.repoPath !== undefined ? { repo_path: input.repoPath } : {}),
      ...(input?.allowedSignersPath !== undefined
        ? { allowed_signers_path: input.allowedSignersPath }
        : {}),
      ...(input?.limit !== undefined ? { limit: input.limit } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError(
        "malformed_response",
        "core.inbox_snapshot response missing payload",
      );
    }
    return decodeCoreInboxSnapshot(frame.payload);
  }

  async exportLedgerJsonl(projectId?: string): Promise<CoreLedgerExportResult> {
    const frame = await this.#request(
      "ledger.export",
      projectId !== undefined ? { project_id: projectId } : {},
    );
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "ledger.export response missing payload");
    }
    const p = frame.payload;
    return {
      jsonl: readString(p, "jsonl", "ledger.export"),
      firstSeq: readNumber(p, "first_seq", "ledger.export"),
      lastSeq: readNumber(p, "last_seq", "ledger.export"),
      headHash: readString(p, "head_hash", "ledger.export"),
    };
  }

  async recordExecutionContext(
    input: CoreCoverageRecordContextInput,
  ): Promise<CoreCoverageRecordContextResult> {
    const frame = await this.#request("coverage.record_context", {
      project_id: input.projectId,
      mission_id: input.missionId,
      context_id: input.contextId,
      context_kind: input.contextKind,
      declares_no_network: input.declaresNoNetwork === true,
      ...(input.event !== undefined ? { event: input.event } : {}),
    });
    if (!isRecord(frame.payload) || !isRecord(frame.payload.context)) {
      throw new CoreBridgeError(
        "malformed_response",
        "coverage.record_context response missing context payload",
      );
    }
    const c = frame.payload.context;
    return {
      context: {
        contextId: readString(c, "context_id", "coverage.record_context"),
        missionId: readString(c, "mission_id", "coverage.record_context"),
        contextKind: readString(c, "context_kind", "coverage.record_context"),
        fs: readString(c, "fs", "coverage.record_context") as CoreExecutionContextCoverage["fs"],
        net: readString(c, "net", "coverage.record_context") as CoreExecutionContextCoverage["net"],
        proc: readString(
          c,
          "proc",
          "coverage.record_context",
        ) as CoreExecutionContextCoverage["proc"],
        terminated: Boolean(c.terminated),
      },
      ledgerSeq: readNumber(frame.payload, "ledger_seq", "coverage.record_context"),
      ledgerHash: readString(frame.payload, "ledger_hash", "coverage.record_context"),
    };
  }

  async evaluateExecutionCoverage(
    input: CoreCoverageEvaluateInput,
  ): Promise<CoreCoverageEvaluateResult> {
    const frame = await this.#request("coverage.evaluate", {
      project_id: input.projectId,
      mission_id: input.missionId,
      declared_scopes: input.declaredScopes ?? [],
      base_tree: (input.baseTree ?? []).map((entry) => ({
        relative_path: entry.relativePath,
        mode: entry.mode,
        content_sha256: entry.contentSha256,
      })),
      candidate_tree: (input.candidateTree ?? []).map((entry) => ({
        relative_path: entry.relativePath,
        mode: entry.mode,
        content_sha256: entry.contentSha256,
      })),
      evaluator_passed: input.evaluatorPassed,
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "coverage.evaluate response missing payload");
    }
    const p = frame.payload;
    if (!Array.isArray(p.contexts)) {
      throw new CoreBridgeError("malformed_response", "coverage.evaluate missing contexts array");
    }
    return {
      projectId: readString(p, "project_id", "coverage.evaluate"),
      missionId: readString(p, "mission_id", "coverage.evaluate"),
      aceEquivalent: Boolean(p.ace_equivalent),
      divergentPaths: readStringArray(p, "divergent_paths", "coverage.evaluate"),
      causalProvenanceVerified: Boolean(p.causal_provenance_verified),
      effectiveCriticalScopes: readStringArray(p, "effective_critical_scopes", "coverage.evaluate"),
      requiredDimensions: readStringArray(p, "required_dimensions", "coverage.evaluate"),
      unknownContexts: readStringArray(p, "unknown_contexts", "coverage.evaluate"),
      contexts: p.contexts.map((raw) => {
        if (!isRecord(raw)) {
          throw new CoreBridgeError("malformed_response", "coverage context is not an object");
        }
        return {
          contextId: readString(raw, "context_id", "coverage.evaluate"),
          missionId: readString(raw, "mission_id", "coverage.evaluate"),
          contextKind: readString(raw, "context_kind", "coverage.evaluate"),
          fs: readString(raw, "fs", "coverage.evaluate") as CoreExecutionContextCoverage["fs"],
          net: readString(raw, "net", "coverage.evaluate") as CoreExecutionContextCoverage["net"],
          proc: readString(
            raw,
            "proc",
            "coverage.evaluate",
          ) as CoreExecutionContextCoverage["proc"],
          terminated: Boolean(raw.terminated),
        };
      }),
      completionCeiling: readString(
        p,
        "completion_ceiling",
        "coverage.evaluate",
      ) as CoreCoverageEvaluateResult["completionCeiling"],
      r1CompletionClaimActive: Boolean(p.r1_completion_claim_active),
    };
  }

  async approvalStatus(): Promise<CoreApprovalStatus> {
    const frame = await this.#request("approval.op", { op: "status" });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError(
        "malformed_response",
        "approval.op status response missing payload",
      );
    }
    const base = decodeApprovalCommon(frame.payload, "approval.op");
    return {
      op: base.op,
      enrolled: base.enrolled,
      activeLevel: base.activeLevel,
      claimTemplate: base.claimTemplate,
      credentials: base.credentials,
      ...(base.downgradedFrom !== undefined ? { downgradedFrom: base.downgradedFrom } : {}),
      ...(base.recoveryBannerUntilMs !== undefined
        ? { recoveryBannerUntilMs: base.recoveryBannerUntilMs }
        : {}),
      ...(typeof frame.payload.fencing_epoch === "number"
        ? { fencingEpoch: frame.payload.fencing_epoch }
        : {}),
      ...(typeof frame.payload.ledger_seq === "number"
        ? { ledgerSeq: frame.payload.ledger_seq }
        : {}),
      ...(typeof frame.payload.ledger_hash === "string"
        ? { ledgerHash: frame.payload.ledger_hash }
        : {}),
    };
  }

  async prepareApproval(input: CoreApprovalPrepareRequest): Promise<CoreApprovalChallengeBundle> {
    const decision =
      input.opKind === "core_mode_set"
        ? (input.mode ?? input.decision ?? "OBSERVE")
        : input.decision;
    const frame = await this.#request("approval.op", {
      op: "prepare",
      op_kind: input.opKind,
      ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input.proposalId !== undefined ? { proposal_id: input.proposalId } : {}),
      ...(input.logicalOperationId !== undefined
        ? { logical_operation_id: input.logicalOperationId }
        : {}),
      ...(decision !== undefined ? { decision } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.ttlMs !== undefined ? { ttl_ms: input.ttlMs } : {}),
      ...(input.grantTtlMs !== undefined ? { grant_ttl_ms: input.grantTtlMs } : {}),
      ...(input.targetLevel !== undefined ? { target_level: input.targetLevel } : {}),
      ...(input.credentialKind !== undefined ? { credential_kind: input.credentialKind } : {}),
      ...(input.credentialId !== undefined ? { credential_id: input.credentialId } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.expectedRpId !== undefined ? { expected_rp_id: input.expectedRpId } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError(
        "malformed_response",
        "approval.op prepare response missing payload",
      );
    }
    const p = frame.payload;
    const base = decodeApprovalCommon(p, "approval.op");
    return {
      op: base.op,
      enrolled: base.enrolled,
      activeLevel: base.activeLevel,
      claimTemplate: base.claimTemplate,
      challengeId: readString(p, "challenge_id", "approval.op"),
      challengeBase64url: readString(p, "challenge_base64url", "approval.op"),
      rpId: readString(p, "rp_id", "approval.op"),
      displayText: readString(p, "display_text", "approval.op"),
      displayTextDigest: readString(p, "display_text_digest", "approval.op"),
      expiresAtMs: readNumber(p, "expires_at_ms", "approval.op"),
      fencingEpoch: readNumber(p, "fencing_epoch", "approval.op"),
      ...(typeof p.approval_level === "string"
        ? { approvalLevel: p.approval_level as ApprovalLevel }
        : {}),
      ...(base.downgradedFrom !== undefined ? { downgradedFrom: base.downgradedFrom } : {}),
      ...(base.recoveryBannerUntilMs !== undefined
        ? { recoveryBannerUntilMs: base.recoveryBannerUntilMs }
        : {}),
    };
  }

  async submitApproval(input: CoreApprovalSubmitInput): Promise<CoreApprovalSubmitResult> {
    const frame = await this.#request("approval.op", {
      op: input.op,
      ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input.proposalId !== undefined ? { proposal_id: input.proposalId } : {}),
      ...(input.logicalOperationId !== undefined
        ? { logical_operation_id: input.logicalOperationId }
        : {}),
      ...(input.decision !== undefined ? { decision: input.decision } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.ttlMs !== undefined ? { ttl_ms: input.ttlMs } : {}),
      ...(input.grantTtlMs !== undefined ? { grant_ttl_ms: input.grantTtlMs } : {}),
      ...(input.targetLevel !== undefined ? { target_level: input.targetLevel } : {}),
      ...(input.credentialKind !== undefined ? { credential_kind: input.credentialKind } : {}),
      ...(input.credentialId !== undefined ? { credential_id: input.credentialId } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.challengeId !== undefined ? { challenge_id: input.challengeId } : {}),
      ...(input.assertion !== undefined
        ? { assertion: encodeWebAuthnAssertionWire(input.assertion) }
        : {}),
      ...(input.newCredential !== undefined
        ? { new_credential: encodeWebAuthnAssertionWire(input.newCredential) }
        : {}),
      ...(input.totpCode !== undefined ? { totp_code: input.totpCode } : {}),
      ...(input.recoveryCode !== undefined ? { recovery_code: input.recoveryCode } : {}),
      ...(input.expectedRpId !== undefined ? { expected_rp_id: input.expectedRpId } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError(
        "malformed_response",
        "approval.op submit response missing payload",
      );
    }
    const p = frame.payload;
    if (typeof p.new_fencing_epoch === "number" && Number.isFinite(p.new_fencing_epoch)) {
      this.#fencingEpoch = Math.max(this.#fencingEpoch ?? 0, p.new_fencing_epoch);
      this.#lastCoreReqId = 0;
    }
    const base = decodeApprovalCommon(p, "approval.op");
    return {
      op: base.op,
      enrolled: base.enrolled,
      activeLevel: base.activeLevel,
      claimTemplate: base.claimTemplate,
      credentials: base.credentials,
      ...(base.downgradedFrom !== undefined ? { downgradedFrom: base.downgradedFrom } : {}),
      ...(base.recoveryBannerUntilMs !== undefined
        ? { recoveryBannerUntilMs: base.recoveryBannerUntilMs }
        : {}),
      ...(typeof p.approval_level === "string"
        ? { approvalLevel: p.approval_level as ApprovalDisplayLevel }
        : {}),
      ...(typeof p.verified_level === "string"
        ? { verifiedLevel: p.verified_level as ApprovalDisplayLevel }
        : {}),
      ...(typeof p.decision === "string" ? { decision: p.decision } : {}),
      ...(typeof p.grant_id === "string" ? { grantId: p.grant_id } : {}),
      ...(typeof p.scoped_grant_id === "string" ? { scopedGrantId: p.scoped_grant_id } : {}),
      ...(typeof p.scope === "string" ? { scope: p.scope } : {}),
      ...(typeof p.credential_id === "string" ? { credentialId: p.credential_id } : {}),
      ...(typeof p.recovery_code === "string" ? { recoveryCode: p.recovery_code } : {}),
      ...(typeof p.totp_secret_base32 === "string"
        ? { totpSecretBase32: p.totp_secret_base32 }
        : {}),
      ...(typeof p.otpauth_uri === "string" ? { otpauthUri: p.otpauth_uri } : {}),
      ...(typeof p.new_fencing_epoch === "number" ? { newFencingEpoch: p.new_fencing_epoch } : {}),
      ...(typeof p.ledger_seq === "number" ? { ledgerSeq: p.ledger_seq } : {}),
      ...(typeof p.ledger_hash === "string" ? { ledgerHash: p.ledger_hash } : {}),
    };
  }

  async listGrants(input: CoreGrantListRequest = {}): Promise<CoreGrantListResponse> {
    const frame = await this.#request("grant.list", {
      ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.includeRevoked !== undefined ? { include_revoked: input.includeRevoked } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "grant.list response missing payload");
    }
    const p = frame.payload;
    const rawGrants = Array.isArray(p.grants) ? p.grants : [];
    return {
      grants: rawGrants.map((entry) => decodeGrantSummary(entry, "grant.list")),
      fencingEpoch: readNumber(p, "fencing_epoch", "grant.list"),
    };
  }

  async revokeGrant(
    input: CoreGrantRevokeRequest,
  ): Promise<Omit<CoreGrantRevokeResult, "restartedSessionIds">> {
    const frame = await this.#request("grant.revoke", {
      ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input.grantId !== undefined ? { grant_id: input.grantId } : {}),
      ...(input.principalId !== undefined ? { principal_id: input.principalId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "grant.revoke response missing payload");
    }
    const p = frame.payload;
    const rawRevoked = Array.isArray(p.revoked_grants) ? p.revoked_grants : [];
    return {
      revokedGrants: rawRevoked.map((entry) => decodeGrantSummary(entry, "grant.revoke")),
      fencingEpoch: readNumber(p, "fencing_epoch", "grant.revoke"),
      ...(typeof p.ledger_seq === "number" ? { ledgerSeq: p.ledger_seq } : {}),
      ...(typeof p.ledger_hash === "string" ? { ledgerHash: p.ledger_hash } : {}),
    };
  }

  async setRolePin(input: RolePinSetInput): Promise<RolePinSetResult> {
    const frame = await this.#request("role.pin.set", {
      project_id: input.projectId,
      role: input.role,
      route_id: input.routeId,
      provider_family: input.providerFamily,
      model_id: input.modelId,
      ...(input.endpointUrl !== undefined ? { endpoint_url: input.endpointUrl } : {}),
      ...(input.accountRef !== undefined ? { account_ref: input.accountRef } : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "role.pin.set response missing payload");
    }
    const p = frame.payload;
    return {
      pin: decodeRoleRoutePin(p.pin, "role.pin.set"),
      ledgerSeq: readNumber(p, "ledger_seq", "role.pin.set"),
      ledgerHash: readString(p, "ledger_hash", "role.pin.set"),
      fencingEpoch: readNumber(p, "fencing_epoch", "role.pin.set"),
    };
  }

  async listRolePins(input: RolePinListRequest): Promise<RolePinListResult> {
    const frame = await this.#request("role.pin.list", {
      project_id: input.projectId,
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "role.pin.list response missing payload");
    }
    const p = frame.payload;
    const rawPins = Array.isArray(p.pins) ? p.pins : [];
    return {
      projectId: readString(p, "project_id", "role.pin.list"),
      pins: rawPins.map((entry) => decodeRoleRoutePin(entry, "role.pin.list")),
      fencingEpoch: readNumber(p, "fencing_epoch", "role.pin.list"),
    };
  }

  async verifyRoleIndependence(input: RolePinVerifyInput): Promise<RolePinVerifyResult> {
    const frame = await this.#request("role.pin.verify_independence", {
      project_id: input.projectId,
      ...(input.builderRouteId !== undefined ? { builder_route_id: input.builderRouteId } : {}),
      ...(input.builderProviderFamily !== undefined
        ? { builder_provider_family: input.builderProviderFamily }
        : {}),
      ...(input.builderModelId !== undefined ? { builder_model_id: input.builderModelId } : {}),
      ...(input.builderEndpointUrl !== undefined
        ? { builder_endpoint_url: input.builderEndpointUrl }
        : {}),
      ...(input.builderAccountRef !== undefined
        ? { builder_account_ref: input.builderAccountRef }
        : {}),
      ...(input.reviewerRouteId !== undefined ? { reviewer_route_id: input.reviewerRouteId } : {}),
      ...(input.reviewerProviderFamily !== undefined
        ? { reviewer_provider_family: input.reviewerProviderFamily }
        : {}),
      ...(input.reviewerModelId !== undefined ? { reviewer_model_id: input.reviewerModelId } : {}),
      ...(input.reviewerEndpointUrl !== undefined
        ? { reviewer_endpoint_url: input.reviewerEndpointUrl }
        : {}),
      ...(input.reviewerAccountRef !== undefined
        ? { reviewer_account_ref: input.reviewerAccountRef }
        : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError(
        "malformed_response",
        "role.pin.verify_independence response missing payload",
      );
    }
    const p = frame.payload;
    return {
      projectId: readString(p, "project_id", "role.pin.verify_independence"),
      independent: Boolean(p.independent),
      reasonCode: readString(p, "reason_code", "role.pin.verify_independence"),
      detail: readString(p, "detail", "role.pin.verify_independence"),
      ...(p.builder_pin !== undefined && p.builder_pin !== null
        ? {
            builderPin: decodeRoleRoutePin(
              p.builder_pin,
              "role.pin.verify_independence.builder_pin",
            ),
          }
        : {}),
      ...(p.reviewer_pin !== undefined && p.reviewer_pin !== null
        ? {
            reviewerPin: decodeRoleRoutePin(
              p.reviewer_pin,
              "role.pin.verify_independence.reviewer_pin",
            ),
          }
        : {}),
      fencingEpoch: readNumber(p, "fencing_epoch", "role.pin.verify_independence"),
    };
  }

  async openPlanSession(input: PlanSessionOpenRequest): Promise<PlanSessionResponse> {
    if (input.providerKind !== undefined || input.executionTransport !== undefined) {
      const eligibility = evaluatePlanWorkerEligibility({
        providerKind: input.providerKind ?? "unknown",
        executionTransport: input.executionTransport,
      });
      if (!eligibility.eligible) {
        throw new CoreBridgeError(
          "policy_denied",
          eligibility.reason ?? "PTY CLI and unmediated workers are refused in Plan Mode (N10).",
        );
      }
    }
    const derivedCoverage: PlanEnforcementCoverage =
      input.providerKind !== undefined
        ? derivePlanCoverageForProvider(input.providerKind, input.executionTransport)
        : "UNKNOWN";
    const coverageStatus: PlanEnforcementCoverage =
      input.coverageStatus === "UNKNOWN" ? "UNKNOWN" : derivedCoverage;
    const frame = await this.#request("plan.session.open", {
      project_id: input.projectId,
      thread_id: input.threadId,
      workspace_root: input.workspaceRoot,
      plan_path: input.planPath,
      base_commit: input.baseCommit,
      coverage_status: coverageStatus,
    });
    return decodePlanSessionResponse(frame.payload, "plan.session.open");
  }

  async getPlanSession(input: CorePlanSessionGetInput): Promise<PlanSessionResponse> {
    const frame = await this.#request("plan.session.get", {
      project_id: input.projectId,
      ...(input.sessionId !== undefined ? { session_id: input.sessionId } : {}),
      ...(input.threadId !== undefined ? { thread_id: input.threadId } : {}),
    });
    return decodePlanSessionResponse(frame.payload, "plan.session.get");
  }

  async invalidatePlanSession(input: PlanSessionInvalidateRequest): Promise<PlanSessionResponse> {
    const frame = await this.#request("plan.session.invalidate", {
      project_id: input.projectId,
      session_id: input.sessionId,
      reason: input.reason,
      violated_paths: [...input.violatedPaths],
    });
    return decodePlanSessionResponse(frame.payload, "plan.session.invalidate");
  }

  async closePlanSession(input: PlanSessionCloseRequest): Promise<PlanSessionResponse> {
    const frame = await this.#request("plan.session.close", {
      project_id: input.projectId,
      session_id: input.sessionId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    return decodePlanSessionResponse(frame.payload, "plan.session.close");
  }

  async getCoreMode(): Promise<CoreModeStatus> {
    const frame = await this.#request("core.mode", { op: "get" });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "core.mode get response missing payload");
    }
    return decodeCoreModeStatus(frame.payload);
  }

  async setCoreMode(input: CoreModeSetRequest): Promise<CoreModeStatus> {
    const frame = await this.#request("core.mode", {
      op: "set",
      mode: input.mode,
      ...(input.challengeId !== undefined ? { challenge_id: input.challengeId } : {}),
      ...(input.assertion !== undefined
        ? { assertion: encodeWebAuthnAssertionWire(input.assertion) }
        : {}),
    });
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "core.mode set response missing payload");
    }
    return decodeCoreModeStatus(frame.payload);
  }

  async #spawnChild(): Promise<void> {
    let corePath: string;
    try {
      corePath = resolveZainCorePath(this.#options);
    } catch (error) {
      if (error instanceof ZainCorePathError) {
        throw new CoreBridgeError(
          error.reason === "not_file" ? "core_not_file" : "core_missing",
          error.message,
          error,
        );
      }
      throw new CoreBridgeError("core_missing", "failed to resolve zain-core path", error);
    }

    try {
      if (!NodeFS.statSync(corePath).isFile()) {
        throw new CoreBridgeError("core_not_file", `zain-core is not a file: ${corePath}`);
      }
    } catch (error) {
      if (error instanceof CoreBridgeError) {
        throw error;
      }
      throw new CoreBridgeError(
        "core_missing",
        `zain-core disappeared before spawn: ${corePath}`,
        error,
      );
    }

    this.#corePath = corePath;
    const spawn = this.#options.spawn ?? NodeChildProcess.spawn;
    const childEnv = this.#options.childEnv ?? this.#options.env;
    let child: NodeChildProcess.ChildProcess;
    try {
      child = spawn(corePath, ["--data-root", this.#options.dataRoot], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv,
      });
    } catch (error) {
      throw new CoreBridgeError("spawn_failed", `failed to spawn zain-core at ${corePath}`, error);
    }

    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits while stdin write/end is in flight; child exit/error handlers report failure.
    });

    this.#spawnCount += 1;
    if (this.#spawnCount > 1) {
      this.#launchId += 1;
    }
    this.#nextRequestId = 1;
    this.#fencingEpoch = null;
    this.#lastCoreReqId = 0;
    this.#chunkStreams.clear();
    this.#generation += 1;
    const generation = this.#generation;
    this.#child = child;
    this.#stdout = Buffer.alloc(0);

    let settledExit = false;
    let exitFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = () => {
        if (!settledExit) {
          settledExit = true;
          if (exitFallbackTimer !== undefined) {
            clearTimeout(exitFallbackTimer);
            exitFallbackTimer = undefined;
          }
          resolve();
        }
      };
    });
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit();
    } else {
      child.once("close", resolveExit);
      child.once("exit", () => {
        exitFallbackTimer = setTimeout(resolveExit, 20);
        exitFallbackTimer.unref();
      });
      child.once("error", resolveExit);
    }
    this.#childExitPromise = exitPromise;

    child.on("error", (error) => {
      if (generation !== this.#generation || this.#child !== child) {
        return;
      }
      this.#rejectAllPending("spawn_failed", `zain-core process error: ${error.message}`, error);
      this.#child = null;
      if (this.#stopPromise === null) {
        this.#state = "stopped";
      }
    });
    child.on("exit", (code, signal) => {
      if (generation !== this.#generation || this.#child !== child) {
        return;
      }
      this.#rejectAllPending(
        "ipc_disconnected",
        `zain-core exited (code=${code}, signal=${signal})`,
      );
      this.#child = null;
      if (this.#stopPromise === null && (this.#state === "running" || this.#state === "starting")) {
        this.#state = "stopped";
      }
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (generation !== this.#generation || this.#child !== child) {
        return;
      }
      this.#onStdout(chunk);
    });
  }

  #onStdout(chunk: Buffer): void {
    this.#stdout = Buffer.concat([this.#stdout, chunk]);
    try {
      const { frames, rest } = tryDecodeFrames(this.#stdout);
      this.#stdout = rest;
      for (const frame of frames) {
        this.#handleDecodedFrame(frame, 0);
      }
    } catch (error) {
      this.#stdout = Buffer.alloc(0);
      if (error instanceof FrameCodecError) {
        this.#rejectAllPending("malformed_response", error.message, error);
        return;
      }
      this.#rejectAllPending("malformed_response", "failed to decode Core frame", error);
    }
  }

  #handleDecodedFrame(frame: unknown, depth: number): void {
    if (!isRecord(frame)) {
      this.#rejectAllPending("malformed_response", "Core frame is not an object");
      return;
    }
    if (frame.kind === "chunk") {
      if (depth > 0) {
        this.#rejectAllPending("chunk_error", "nested chunk frame rejected");
        return;
      }
      if (
        typeof frame.fencing_epoch === "number" &&
        this.#fencingEpoch !== null &&
        frame.fencing_epoch < this.#fencingEpoch
      ) {
        this.#rejectAllPending("stale_epoch", "stale fencing_epoch on inbound chunk frame");
        return;
      }
      const streamId = frame.stream_id;
      const seq = frame.seq;
      const last = frame.last;
      const bytesStr = frame.bytes;
      if (
        typeof streamId !== "number" ||
        !Number.isInteger(streamId) ||
        typeof seq !== "number" ||
        !Number.isInteger(seq) ||
        seq < 0 ||
        typeof last !== "boolean" ||
        typeof bytesStr !== "string" ||
        !BASE64_PATTERN.test(bytesStr)
      ) {
        this.#rejectAllPending("chunk_error", "malformed chunk frame fields");
        return;
      }
      const chunkBytes = Buffer.from(bytesStr, "base64");
      let stream = this.#chunkStreams.get(streamId);
      if (!stream) {
        if (this.#chunkStreams.size >= MAX_CONCURRENT_CHUNK_STREAMS) {
          this.#rejectAllPending("chunk_error", "too many concurrent chunk streams");
          return;
        }
        stream = { expectedSeq: 0, chunks: [], totalBytes: 0 };
        this.#chunkStreams.set(streamId, stream);
      }
      if (seq !== stream.expectedSeq) {
        this.#chunkStreams.delete(streamId);
        this.#rejectAllPending(
          "chunk_error",
          `unexpected chunk seq ${seq} (expected ${stream.expectedSeq})`,
        );
        return;
      }
      stream.expectedSeq += 1;
      stream.totalBytes += chunkBytes.length;
      if (stream.totalBytes > MAX_REASSEMBLED_CHUNK_BYTES) {
        this.#chunkStreams.delete(streamId);
        this.#rejectAllPending("chunk_error", "chunk stream exceeded 4 MiB reassembly limit");
        return;
      }
      stream.chunks.push(chunkBytes);
      if (last) {
        this.#chunkStreams.delete(streamId);
        if (stream.totalBytes === 0) {
          this.#rejectAllPending("chunk_error", "empty final chunk payload");
          return;
        }
        const raw = Buffer.concat(stream.chunks).toString("utf8");
        try {
          const inner: unknown = JSON.parse(raw);
          this.#handleDecodedFrame(inner, depth + 1);
        } catch (error) {
          this.#rejectAllPending("malformed_response", "invalid JSON inside chunk stream", error);
        }
      }
      return;
    }

    if (frame.kind === "event") {
      const coreReqId =
        typeof frame.core_req_id === "number"
          ? frame.core_req_id
          : typeof frame.request_id === "number"
            ? frame.request_id
            : null;
      if (coreReqId === null || coreReqId <= this.#lastCoreReqId) {
        this.#rejectAllPending(
          "malformed_response",
          `non-monotonic event core_req_id=${String(coreReqId)} (last=${this.#lastCoreReqId})`,
        );
        return;
      }
      this.#lastCoreReqId = coreReqId;
      return;
    }

    if (frame.kind === "protocol_error") {
      const code =
        isRecord(frame.payload) && typeof frame.payload.code === "string"
          ? frame.payload.code
          : "unknown";
      const message =
        isRecord(frame.payload) && typeof frame.payload.message === "string"
          ? frame.payload.message
          : code;
      const cmdId =
        typeof frame.cmd_id === "number"
          ? frame.cmd_id
          : typeof frame.request_id === "number"
            ? frame.request_id
            : undefined;
      const reason = mapProtocolErrorCodeToReason(code);
      if (cmdId !== undefined && this.#pending.has(cmdId)) {
        const pending = this.#pending.get(cmdId)!;
        clearTimeout(pending.timer);
        this.#pending.delete(cmdId);
        pending.reject(
          new CoreBridgeError(reason, `zain-core protocol_error (${code}): ${message}`),
        );
      } else {
        this.#rejectAllPending(reason, `zain-core protocol_error (${code}): ${message}`);
      }
      return;
    }

    const cmdId =
      typeof frame.cmd_id === "number"
        ? frame.cmd_id
        : typeof frame.request_id === "number"
          ? frame.request_id
          : undefined;
    if (frame.kind !== "response" || cmdId === undefined) {
      return;
    }
    const pending = this.#pending.get(cmdId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.#pending.delete(cmdId);
    if (frame.launch_id !== pending.launchId) {
      pending.reject(
        new CoreBridgeError(
          "malformed_response",
          `launch_id mismatch (expected ${pending.launchId}, got ${String(frame.launch_id)})`,
        ),
      );
      return;
    }
    if (frame.operation !== pending.operation) {
      pending.reject(
        new CoreBridgeError(
          "unexpected_response",
          `expected ${pending.operation}, got ${String(frame.operation)}`,
        ),
      );
      return;
    }
    pending.resolve(frame);
  }

  #request(operation: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.#child;
    if (!child?.stdin || child.killed || child.exitCode !== null || child.signalCode !== null) {
      return Promise.reject(
        new CoreBridgeError("ipc_disconnected", "CoreBridgeSession has no live Core process"),
      );
    }
    const requestId = this.#nextRequestId;
    this.#nextRequestId += 1;
    const launchId = this.#launchId;
    const timeoutMs = this.#options.timeoutMs ?? 5_000;
    const request: Record<string, unknown> = {
      protocol_version: 2,
      kind: "request",
      principal: "desktop_host",
      launch_id: launchId,
      ...(this.#fencingEpoch !== null ? { fencing_epoch: this.#fencingEpoch } : {}),
      cmd_id: requestId,
      operation,
      payload,
    };

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(
          new CoreBridgeError(
            "timeout",
            `CoreBridgeSession ${operation} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.#pending.set(requestId, {
        launchId,
        requestId,
        operation,
        resolve,
        reject,
        timer,
      });
      try {
        const rawJson = Buffer.from(JSON.stringify(request), "utf8");
        if (rawJson.length <= CHUNK_SOFT_LIMIT_BYTES) {
          child.stdin!.write(encodeFrame(request));
        } else {
          const streamId = this.#nextStreamId;
          this.#nextStreamId += 1;
          const totalSlices = Math.ceil(rawJson.length / RAW_CHUNK_BYTES);
          for (let seq = 0; seq < totalSlices; seq += 1) {
            const slice = rawJson.subarray(seq * RAW_CHUNK_BYTES, (seq + 1) * RAW_CHUNK_BYTES);
            child.stdin!.write(
              encodeFrame({
                protocol_version: 2,
                kind: "chunk",
                principal: "desktop_host",
                launch_id: launchId,
                ...(this.#fencingEpoch !== null ? { fencing_epoch: this.#fencingEpoch } : {}),
                stream_id: streamId,
                seq,
                last: seq + 1 === totalSlices,
                bytes: slice.toString("base64"),
              }),
            );
          }
        }
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(requestId);
        reject(
          new CoreBridgeError("ipc_disconnected", "failed to write request to zain-core", error),
        );
      }
    });
  }

  #rejectAllPending(reason: CoreBridgeFailureReason, message: string, cause?: unknown): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new CoreBridgeError(reason, message, cause));
      this.#pending.delete(id);
    }
  }
}

const encodeWebAuthnAssertionWire = (input: WebAuthnAssertionInput): Record<string, unknown> => ({
  credential_id: input.credentialId,
  client_data_json_b64: input.clientDataJsonB64,
  authenticator_data_b64: input.authenticatorDataB64,
  signature_b64: input.signatureB64,
  ...(input.attestationObjectB64 !== undefined
    ? { attestation_object_b64: input.attestationObjectB64 }
    : {}),
  ...(input.publicKeyCoseB64 !== undefined ? { public_key_cose_b64: input.publicKeyCoseB64 } : {}),
});

const decodeApprovalCommon = (p: Record<string, unknown>, ctx: string) => {
  const rawCredentials = Array.isArray(p.credentials) ? p.credentials : [];
  const credentials: Array<ApprovalCredentialSummary> = rawCredentials.map((item) => {
    if (!isRecord(item)) {
      throw new CoreBridgeError("malformed_response", `${ctx} credential entry is not an object`);
    }
    return {
      credentialId: readString(item, "credential_id", ctx),
      kind: readString(item, "kind", ctx) as ApprovalCredentialSummary["kind"],
      level: readString(item, "level", ctx) as ApprovalLevel,
      rpId: readString(item, "rp_id", ctx),
      label: readString(item, "label", ctx),
      signCount: readNumber(item, "sign_count", ctx),
      createdSeq: readNumber(item, "created_seq", ctx),
    };
  });
  return {
    op: readString(p, "op", ctx),
    enrolled: Boolean(p.enrolled),
    activeLevel: readString(p, "active_level", ctx) as ApprovalDisplayLevel,
    claimTemplate: readString(p, "claim_template", ctx),
    credentials,
    ...(typeof p.downgraded_from === "string"
      ? { downgradedFrom: p.downgraded_from as ApprovalLevel }
      : {}),
    ...(typeof p.recovery_banner_until_ms === "number"
      ? { recoveryBannerUntilMs: p.recovery_banner_until_ms }
      : {}),
  };
};

const decodeCoreModeStatus = (p: Record<string, unknown>): CoreModeStatus => ({
  mode: readString(p, "mode", "core.mode") as CoreOperatingMode,
  observeCompiledIn: Boolean(p.observe_compiled_in),
  bannerRequired: Boolean(p.banner_required),
  ...(typeof p.ledger_seq === "number" ? { ledgerSeq: p.ledger_seq } : {}),
  ...(typeof p.ledger_hash === "string" ? { ledgerHash: p.ledger_hash } : {}),
});

const decodeLedgerVerifyReport = (p: Record<string, unknown>, ctx: string): LedgerVerifyReport => {
  if (typeof p.valid !== "boolean") {
    throw new CoreBridgeError("malformed_response", `${ctx} missing boolean \`valid\``);
  }
  const rawInvalid = Array.isArray(p.invalid_anchor_tags) ? p.invalid_anchor_tags : [];
  if (!rawInvalid.every((item) => typeof item === "string")) {
    throw new CoreBridgeError("malformed_response", `${ctx} invalid \`invalid_anchor_tags\``);
  }
  return {
    valid: p.valid,
    eventCount: readNumber(p, "event_count", ctx),
    headSeq: readNumber(p, "head_seq", ctx),
    headHash: readString(p, "head_hash", ctx),
    anchorStatus: readString(p, "anchor_status", ctx) as LedgerAnchorStatus,
    anchoredThroughSeq: readNumber(p, "anchored_through_seq", ctx),
    ...(typeof p.anchored_head_hash === "string" ? { anchoredHeadHash: p.anchored_head_hash } : {}),
    ...(typeof p.anchored_at_ms === "number" ? { anchoredAtMs: p.anchored_at_ms } : {}),
    ...(typeof p.anchored_tag === "string" ? { anchoredTag: p.anchored_tag } : {}),
    ...(typeof p.unanchored_start_seq === "number"
      ? { unanchoredStartSeq: p.unanchored_start_seq }
      : {}),
    ...(typeof p.unanchored_end_seq === "number" ? { unanchoredEndSeq: p.unanchored_end_seq } : {}),
    unanchoredEventCount: readNumber(p, "unanchored_event_count", ctx),
    unanchoredChainTamperDetectable: Boolean(p.unanchored_chain_tamper_detectable),
    integrityNotice: readString(p, "integrity_notice", ctx),
    invalidAnchorTags: rawInvalid,
  };
};

const decodeCoreInboxSnapshot = (p: Record<string, unknown>): CoreInboxSnapshot => {
  const ctx = "core.inbox_snapshot";
  if (!isRecord(p.trust_indicator)) {
    throw new CoreBridgeError("malformed_response", `${ctx} missing \`trust_indicator\``);
  }
  const ti = p.trust_indicator;
  if (!isRecord(ti.ledger_integrity)) {
    throw new CoreBridgeError("malformed_response", `${ctx} missing \`ledger_integrity\``);
  }
  const trustIndicator: CoreTrustIndicator = {
    coreMode: readString(ti, "core_mode", ctx) as CoreOperatingMode,
    observeCompiledIn: Boolean(ti.observe_compiled_in),
    bannerRequired: Boolean(ti.banner_required),
    enrolled: Boolean(ti.enrolled),
    activeLevel: readString(ti, "active_level", ctx) as ApprovalDisplayLevel,
    claimTemplate: readString(ti, "claim_template", ctx),
    mediationSummary: readString(ti, "mediation_summary", ctx),
    ...(typeof ti.downgraded_from === "string"
      ? { downgradedFrom: ti.downgraded_from as ApprovalLevel }
      : {}),
    ...(typeof ti.recovery_banner_until_ms === "number"
      ? { recoveryBannerUntilMs: ti.recovery_banner_until_ms }
      : {}),
    ledgerIntegrity: decodeLedgerVerifyReport(ti.ledger_integrity, `${ctx}.ledger_integrity`),
  };
  const rawPending = Array.isArray(p.pending_approvals) ? p.pending_approvals : [];
  const pendingApprovals: Array<CoreInboxPendingApproval> = rawPending.map((item) => {
    if (!isRecord(item)) {
      throw new CoreBridgeError("malformed_response", `${ctx} pending_approvals entry invalid`);
    }
    return {
      proposalId: readString(item, "proposal_id", ctx),
      logicalOperationId: readString(item, "logical_operation_id", ctx),
      projectId: readString(item, "project_id", ctx),
      missionId: readString(item, "mission_id", ctx),
      effectClass: readString(item, "effect_class", ctx),
      exactTarget: readString(item, "exact_target", ctx),
      principalId: readString(item, "principal_id", ctx),
      replayClass: readString(item, "replay_class", ctx),
      fencingEpoch: readNumber(item, "fencing_epoch", ctx),
      ...(typeof item.expires_at_ms === "number" ? { expiresAtMs: item.expires_at_ms } : {}),
      ledgerSeq: readNumber(item, "ledger_seq", ctx),
      ledgerHash: readString(item, "ledger_hash", ctx),
    };
  });
  const rawUnknown = Array.isArray(p.unknown_outcomes) ? p.unknown_outcomes : [];
  const unknownOutcomes: Array<CoreInboxUnknownOutcome> = rawUnknown.map((item) => {
    if (!isRecord(item)) {
      throw new CoreBridgeError("malformed_response", `${ctx} unknown_outcomes entry invalid`);
    }
    return {
      dispatchId: readString(item, "dispatch_id", ctx),
      grantId: readString(item, "grant_id", ctx),
      logicalOperationId: readString(item, "logical_operation_id", ctx),
      projectId: readString(item, "project_id", ctx),
      missionId: readString(item, "mission_id", ctx),
      effectClass: readString(item, "effect_class", ctx),
      exactTarget: readString(item, "exact_target", ctx),
      executionIdentity: readString(item, "execution_identity", ctx),
      replayClass: readString(item, "replay_class", ctx),
      fencingEpoch: readNumber(item, "fencing_epoch", ctx),
      outcomeState: readString(item, "outcome_state", ctx) as "OPEN_DISPATCH" | "UNKNOWN",
      ...(typeof item.content_observation === "string"
        ? { contentObservation: item.content_observation }
        : {}),
      ...(typeof item.retry_safety === "string" ? { retrySafety: item.retry_safety } : {}),
      ledgerSeq: readNumber(item, "ledger_seq", ctx),
      ledgerHash: readString(item, "ledger_hash", ctx),
    };
  });
  const rawExpired = Array.isArray(p.expired_items) ? p.expired_items : [];
  const expiredItems: Array<CoreInboxExpiredItem> = rawExpired.map((item) => {
    if (!isRecord(item)) {
      throw new CoreBridgeError("malformed_response", `${ctx} expired_items entry invalid`);
    }
    return {
      itemId: readString(item, "item_id", ctx),
      itemKind: readString(item, "item_kind", ctx) as "proposal" | "challenge",
      projectId: readString(item, "project_id", ctx),
      effectClass: readString(item, "effect_class", ctx),
      exactTarget: readString(item, "exact_target", ctx),
      expiredAtMs: readNumber(item, "expired_at_ms", ctx),
      ledgerSeq: readNumber(item, "ledger_seq", ctx),
      ledgerHash: readString(item, "ledger_hash", ctx),
    };
  });
  const rawRecent = Array.isArray(p.recent_outcomes) ? p.recent_outcomes : [];
  const recentOutcomes: Array<CoreInboxOutcomeRecord> = rawRecent.map((item) => {
    if (!isRecord(item)) {
      throw new CoreBridgeError("malformed_response", `${ctx} recent_outcomes entry invalid`);
    }
    return {
      recordId: readString(item, "record_id", ctx),
      recordKind: readString(item, "record_kind", ctx) as "dispatch" | "grant",
      projectId: readString(item, "project_id", ctx),
      missionId: readString(item, "mission_id", ctx),
      effectClass: readString(item, "effect_class", ctx),
      exactTarget: readString(item, "exact_target", ctx),
      status: readString(item, "status", ctx),
      replayClass: readString(item, "replay_class", ctx),
      ledgerSeq: readNumber(item, "ledger_seq", ctx),
      ledgerHash: readString(item, "ledger_hash", ctx),
    };
  });
  return {
    generatedAtMs: readNumber(p, "generated_at_ms", ctx),
    trustIndicator,
    pendingApprovals,
    unknownOutcomes,
    expiredItems,
    recentOutcomes,
  };
};

const decodeRoleRoutePin = (value: unknown, ctx: string): RoleRoutePin => {
  if (!isRecord(value)) {
    throw new CoreBridgeError("malformed_response", `${ctx} role pin entry invalid`);
  }
  const role = readString(value, "role", ctx);
  if (role !== "builder" && role !== "reviewer" && role !== "planner" && role !== "synthesizer") {
    throw new CoreBridgeError("malformed_response", `${ctx} unexpected role \`${role}\``);
  }
  return {
    projectId: readString(value, "project_id", ctx),
    role: role as ModelRoleKind,
    routeId: readString(value, "route_id", ctx),
    providerFamily: readString(value, "provider_family", ctx),
    modelId: readString(value, "model_id", ctx),
    canonicalModel: readString(value, "canonical_model", ctx),
    ...(typeof value.endpoint_url === "string" ? { endpointUrl: value.endpoint_url } : {}),
    ...(typeof value.account_ref === "string" ? { accountRef: value.account_ref } : {}),
    updatedSeq: readNumber(value, "updated_seq", ctx),
  };
};

const decodeGrantSummary = (value: unknown, ctx: string): CoreGrantSummary => {
  if (!isRecord(value)) {
    throw new CoreBridgeError("malformed_response", `${ctx} grant summary entry invalid`);
  }
  return {
    grantId: readString(value, "grant_id", ctx),
    logicalOperationId: readString(value, "logical_operation_id", ctx),
    projectId: readString(value, "project_id", ctx),
    effectClass: readString(value, "effect_class", ctx),
    exactTarget: readString(value, "exact_target", ctx),
    principalId: readString(value, "principal_id", ctx),
    missionId: readString(value, "mission_id", ctx),
    scope: readString(value, "scope", ctx),
    ...(typeof value.approval_level === "string"
      ? { approvalLevel: value.approval_level as ApprovalLevel }
      : {}),
    fencingEpoch: readNumber(value, "fencing_epoch", ctx),
    ...(typeof value.expires_at_ms === "number" ? { expiresAtMs: value.expires_at_ms } : {}),
    dispatchedCount: readNumber(value, "dispatched_count", ctx),
    consumedChildCount: readNumber(value, "consumed_child_count", ctx),
    revoked: Boolean(value.revoked),
    createdSeq: readNumber(value, "created_seq", ctx),
  };
};

const decodePlanSessionSnapshot = (value: unknown, ctx: string): PlanSessionSnapshot => {
  if (!isRecord(value)) {
    throw new CoreBridgeError("malformed_response", `${ctx} plan session entry invalid`);
  }
  const state = readString(value, "state", ctx);
  if (state !== "ACTIVE" && state !== "INVALIDATED" && state !== "CLOSED") {
    throw new CoreBridgeError("malformed_response", `${ctx} unexpected plan state \`${state}\``);
  }
  const coverageStatus = readString(value, "coverage_status", ctx);
  if (coverageStatus !== "MEDIATED_ONLY" && coverageStatus !== "UNKNOWN") {
    throw new CoreBridgeError(
      "malformed_response",
      `${ctx} unexpected plan coverage \`${coverageStatus}\``,
    );
  }
  return {
    sessionId: readString(value, "session_id", ctx),
    projectId: readString(value, "project_id", ctx),
    threadId: readString(value, "thread_id", ctx),
    workspaceRoot: readString(value, "workspace_root", ctx),
    planPath: readString(value, "plan_path", ctx),
    baseCommit: readString(value, "base_commit", ctx),
    state: state as PlanSessionState,
    coverageStatus: coverageStatus as PlanEnforcementCoverage,
    fencingEpoch: readNumber(value, "fencing_epoch", ctx),
    ...(typeof value.violation_reason === "string"
      ? { violationReason: value.violation_reason }
      : {}),
    violatedPaths: Array.isArray(value.violated_paths)
      ? readStringArray(value, "violated_paths", ctx)
      : [],
    ledgerSeq: readNumber(value, "ledger_seq", ctx),
    ledgerHash: readString(value, "ledger_hash", ctx),
  };
};

const decodePlanSessionResponse = (value: unknown, ctx: string): PlanSessionResponse => {
  if (!isRecord(value)) {
    throw new CoreBridgeError("malformed_response", `${ctx} response missing payload`);
  }
  return {
    ...(value.session !== undefined && value.session !== null
      ? { session: decodePlanSessionSnapshot(value.session, `${ctx}.session`) }
      : {}),
    ...(typeof value.ledger_seq === "number" ? { ledgerSeq: value.ledger_seq } : {}),
    ...(typeof value.ledger_hash === "string" ? { ledgerHash: value.ledger_hash } : {}),
  };
};
