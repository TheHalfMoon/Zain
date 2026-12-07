import type {
  CoreApprovalChallengeBundle,
  CoreApprovalPrepareRequest,
  CoreApprovalStatus,
  CoreApprovalSubmitInput,
  CoreApprovalSubmitResult,
  CoreGrantListRequest,
  CoreGrantListResponse,
  CoreGrantRevokeRequest,
  CoreGrantRevokeResult,
  CoreInboxSnapshot,
  CoreInboxSnapshotRequest,
  CoreModeSetRequest,
  CoreModeStatus,
  LedgerAnchorRequest,
  LedgerAnchorResult,
  LedgerVerifyRequest,
  PlanSessionCloseRequest,
  PlanSessionInvalidateRequest,
  PlanSessionOpenRequest,
  PlanSessionResponse,
  RolePinListRequest,
  RolePinListResult,
  RolePinSetInput,
  RolePinSetResult,
  RolePinVerifyInput,
  RolePinVerifyResult,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { CoreBridgeError } from "./CoreBridge.ts";
import {
  CoreBridgeSession,
  type CoreCoverageEvaluateInput,
  type CoreCoverageEvaluateResult,
  type CoreCoverageRecordContextInput,
  type CoreCoverageRecordContextResult,
  type CoreEffectDispatchInput,
  type CoreEffectDispatchResult,
  type CoreEffectProposeInput,
  type CoreEffectProposeResult,
  type CoreEffectReconcileInput,
  type CoreEffectReportInput,
  type CoreEffectReportResult,
  type CoreLedgerExportResult,
  type CoreLedgerVerifyResult,
  type CoreOpenDispatchRecord,
  type CorePlanSessionGetInput,
  type CorePolicySetInput,
  type CorePolicySetResult,
  type CoreReconciledDispatchOutcome,
} from "./CoreBridgeSession.ts";
import { propagateFencingEpochBump } from "../security/GrantLifecycle.ts";
import { defaultCoreDataRoot } from "./openCoreRuntime.ts";

export type CoreBridgeStartupStatus = {
  readonly available: boolean;
  readonly fencingEpoch: number | null;
  readonly reconciledCount: number;
};

export type CoreBridgeRecoveryStatus = {
  readonly fencingEpoch: number | null;
  readonly reconciledCount: number;
};

export interface CoreBridgeServiceShape {
  readonly dataRoot: string;
  readonly isAvailable: Effect.Effect<boolean>;
  /** True when Core started (even if crashed later) or ZAIN_REQUIRE_CORE_MEDIATION=1; false only when optional binary was absent at startup. */
  readonly isMediationEnforced: Effect.Effect<boolean>;
  readonly fencingEpoch: Effect.Effect<number | null>;
  readonly ensureStartupReady: Effect.Effect<CoreBridgeStartupStatus, CoreBridgeError>;
  readonly restartAndReconcile: Effect.Effect<CoreBridgeRecoveryStatus, CoreBridgeError>;
  readonly health: Effect.Effect<{ readonly status: "healthy" | "degraded" }, CoreBridgeError>;
  readonly version: Effect.Effect<
    {
      readonly coreVersion: string;
      readonly buildId: string;
      readonly fencingEpoch?: number;
    },
    CoreBridgeError
  >;
  readonly setProjectPolicy: (
    input: CorePolicySetInput,
  ) => Effect.Effect<CorePolicySetResult, CoreBridgeError>;
  readonly proposeEffect: (
    input: CoreEffectProposeInput,
  ) => Effect.Effect<CoreEffectProposeResult, CoreBridgeError>;
  readonly dispatchEffect: (
    input: CoreEffectDispatchInput,
  ) => Effect.Effect<CoreEffectDispatchResult, CoreBridgeError>;
  readonly reportEffect: (
    input: CoreEffectReportInput,
  ) => Effect.Effect<CoreEffectReportResult, CoreBridgeError>;
  readonly reconcileEffects: (
    input: CoreEffectReconcileInput,
  ) => Effect.Effect<ReadonlyArray<CoreReconciledDispatchOutcome>, CoreBridgeError>;
  readonly openDispatches: (
    projectId?: string,
  ) => Effect.Effect<ReadonlyArray<CoreOpenDispatchRecord>, CoreBridgeError>;
  readonly verifyLedger: Effect.Effect<CoreLedgerVerifyResult, CoreBridgeError>;
  readonly verifyLedgerWithAnchors: (
    input?: LedgerVerifyRequest,
  ) => Effect.Effect<CoreLedgerVerifyResult, CoreBridgeError>;
  readonly anchorLedger: (
    input: LedgerAnchorRequest,
  ) => Effect.Effect<LedgerAnchorResult, CoreBridgeError>;
  readonly inboxSnapshot: (
    input?: CoreInboxSnapshotRequest,
  ) => Effect.Effect<CoreInboxSnapshot, CoreBridgeError>;
  readonly exportLedgerJsonl: (
    projectId?: string,
  ) => Effect.Effect<CoreLedgerExportResult, CoreBridgeError>;
  readonly recordExecutionContext: (
    input: CoreCoverageRecordContextInput,
  ) => Effect.Effect<CoreCoverageRecordContextResult, CoreBridgeError>;
  readonly evaluateExecutionCoverage: (
    input: CoreCoverageEvaluateInput,
  ) => Effect.Effect<CoreCoverageEvaluateResult, CoreBridgeError>;
  readonly approvalStatus: Effect.Effect<CoreApprovalStatus, CoreBridgeError>;
  readonly prepareApproval: (
    input: CoreApprovalPrepareRequest,
  ) => Effect.Effect<CoreApprovalChallengeBundle, CoreBridgeError>;
  readonly submitApproval: (
    input: CoreApprovalSubmitInput,
  ) => Effect.Effect<CoreApprovalSubmitResult, CoreBridgeError>;
  readonly listGrants: (
    input?: CoreGrantListRequest,
  ) => Effect.Effect<CoreGrantListResponse, CoreBridgeError>;
  readonly revokeGrant: (
    input: CoreGrantRevokeRequest,
  ) => Effect.Effect<Omit<CoreGrantRevokeResult, "restartedSessionIds">, CoreBridgeError>;
  readonly setRolePin: (input: RolePinSetInput) => Effect.Effect<RolePinSetResult, CoreBridgeError>;
  readonly listRolePins: (
    input: RolePinListRequest,
  ) => Effect.Effect<RolePinListResult, CoreBridgeError>;
  readonly verifyRoleIndependence: (
    input: RolePinVerifyInput,
  ) => Effect.Effect<RolePinVerifyResult, CoreBridgeError>;
  readonly getCoreMode: Effect.Effect<CoreModeStatus, CoreBridgeError>;
  readonly setCoreMode: (
    input: CoreModeSetRequest,
  ) => Effect.Effect<CoreModeStatus, CoreBridgeError>;
  readonly openPlanSession: (
    input: PlanSessionOpenRequest,
  ) => Effect.Effect<PlanSessionResponse, CoreBridgeError>;
  readonly getPlanSession: (
    input: CorePlanSessionGetInput,
  ) => Effect.Effect<PlanSessionResponse, CoreBridgeError>;
  readonly invalidatePlanSession: (
    input: PlanSessionInvalidateRequest,
  ) => Effect.Effect<PlanSessionResponse, CoreBridgeError>;
  readonly closePlanSession: (
    input: PlanSessionCloseRequest,
  ) => Effect.Effect<PlanSessionResponse, CoreBridgeError>;
  /** C-10 / W9 barrier: ensures Core `process_loss` reconciliation ran and returns unsettled open dispatches from crash recovery. */
  readonly reconcileProcessLossBarrier: Effect.Effect<
    ReadonlyArray<CoreOpenDispatchRecord>,
    CoreBridgeError
  >;
  readonly killChildForTesting: Effect.Effect<void>;
}

export type CoreEffectMediationBridge = Pick<
  CoreBridgeServiceShape,
  "proposeEffect" | "dispatchEffect" | "reportEffect"
>;

export const toCoreBridgeError = (fallbackMessage: string, cause: unknown): CoreBridgeError =>
  cause instanceof CoreBridgeError
    ? cause
    : new CoreBridgeError("malformed_response", fallbackMessage, cause);

export const makeCoreSessionMediationBridge = (
  session: CoreBridgeSession,
): CoreEffectMediationBridge => ({
  proposeEffect: (args) =>
    Effect.tryPromise({
      try: () => session.proposeEffect(args),
      catch: (cause) => toCoreBridgeError("framed proposeEffect failed", cause),
    }),
  dispatchEffect: (args) =>
    Effect.tryPromise({
      try: () => session.dispatchEffect(args),
      catch: (cause) => toCoreBridgeError("framed dispatchEffect failed", cause),
    }),
  reportEffect: (args) =>
    Effect.tryPromise({
      try: () => session.reportEffect(args),
      catch: (cause) => toCoreBridgeError("framed reportEffect failed", cause),
    }),
});

export class CoreBridgeService extends Context.Service<CoreBridgeService, CoreBridgeServiceShape>()(
  "zain/coreBridge/CoreBridgeService",
) {
  static readonly layer = Layer.effect(
    CoreBridgeService,
    Effect.gen(function* () {
      const env = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const home = yield* HostProcess.HomeDirectory;
      const requireMediation =
        env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || env.ZAIN_PACKAGED_RELEASE === "1";
      const dataRoot = env.ZAIN_CORE_DATA_ROOT?.trim() || defaultCoreDataRoot(home, env);
      const semaphore = Semaphore.makeUnsafe(1);

      const session = new CoreBridgeSession({
        env,
        platform,
        dataRoot,
        timeoutMs: 8_000,
      });

      yield* Effect.addFinalizer(() => Effect.promise(() => session.stop()));

      let available = false;
      let enforceMediation = true;
      let startupFailure: CoreBridgeError | null = null;
      let bootOpenDispatchesSnapshot: ReadonlyArray<CoreOpenDispatchRecord> | null = null;

      const startResult = yield* Effect.result(
        Effect.tryPromise({
          try: () => session.start(),
          catch: (cause) =>
            cause instanceof CoreBridgeError
              ? cause
              : new CoreBridgeError("spawn_failed", "failed to start CoreBridgeSession", cause),
        }),
      );

      if (startResult._tag === "Success") {
        available = true;
      } else {
        const failure = startResult.failure;
        const isMissingBinary =
          failure.reason === "core_missing" || failure.reason === "core_not_file";
        if (requireMediation || !isMissingBinary) {
          return yield* Effect.fail(failure);
        }
        enforceMediation = false;
        startupFailure = failure;
      }

      const toCoreError = (label: string, cause: unknown): CoreBridgeError => {
        const err =
          cause instanceof CoreBridgeError
            ? cause
            : new CoreBridgeError("ipc_disconnected", `${label}: ${String(cause)}`, cause);
        if (err.reason === "ipc_disconnected" || err.reason === "spawn_failed") {
          available = false;
        }
        return err;
      };

      const runWithSession = <A>(
        label: string,
        op: (live: CoreBridgeSession) => Promise<A>,
      ): Effect.Effect<A, CoreBridgeError> =>
        semaphore.withPermits(1)(
          Effect.gen(function* () {
            if (!available || session.state !== "running") {
              return yield* Effect.fail(
                startupFailure ??
                  new CoreBridgeError(
                    "ipc_disconnected",
                    `${label}: Trusted Core session is unavailable`,
                  ),
              );
            }
            return yield* Effect.tryPromise({
              try: () => op(session),
              catch: (cause) => toCoreError(label, cause),
            });
          }),
        );

      return {
        dataRoot,
        isAvailable: Effect.sync(() => available && session.state === "running"),
        isMediationEnforced: Effect.sync(() => enforceMediation),
        fencingEpoch: Effect.sync(() =>
          session.state === "running" ? session.fencingEpoch : null,
        ),
        ensureStartupReady: semaphore.withPermits(1)(
          Effect.gen(function* () {
            if (!available || session.state !== "running") {
              if (requireMediation) {
                return yield* Effect.fail(
                  startupFailure ??
                    new CoreBridgeError(
                      "core_missing",
                      "Trusted Core is required for startup but unavailable",
                    ),
                );
              }
              return {
                available: false,
                fencingEpoch: null,
                reconciledCount: 0,
              } satisfies CoreBridgeStartupStatus;
            }
            return yield* Effect.tryPromise({
              try: async () => {
                const open = await session.openDispatches(undefined);
                if (open.length > 0) {
                  await session.reconcileEffects({ mode: "process_loss" });
                }
                bootOpenDispatchesSnapshot = open;
                return {
                  available: true,
                  fencingEpoch: session.fencingEpoch,
                  reconciledCount: open.length,
                } satisfies CoreBridgeStartupStatus;
              },
              catch: (cause) => toCoreError("ensureStartupReady", cause),
            });
          }),
        ),
        restartAndReconcile: Effect.gen(function* () {
          const status = yield* semaphore.withPermits(1)(
            Effect.tryPromise({
              try: async () => {
                available = false;
                startupFailure = null;
                await session.restart();
                available = true;
                const open = await session.openDispatches(undefined);
                if (open.length > 0) {
                  await session.reconcileEffects({ mode: "process_loss" });
                }
                bootOpenDispatchesSnapshot = open;
                await session.verifyLedger();
                return {
                  fencingEpoch: session.fencingEpoch,
                  reconciledCount: open.length,
                } satisfies CoreBridgeRecoveryStatus;
              },
              catch: (cause) => {
                available = false;
                const err = toCoreError("restartAndReconcile", cause);
                startupFailure = err;
                return err;
              },
            }),
          );
          // Propagate cache eviction & session restarts outside the bridge semaphore to avoid reentry deadlocks during finalizers.
          yield* propagateFencingEpochBump({
            newFencingEpoch: status.fencingEpoch ?? 0,
            reason: "Trusted Core restarted with bumped fencing_epoch",
          });
          return status;
        }),
        health: runWithSession("health", (live) => live.health()),
        version: runWithSession("version", (live) => live.version()),
        setProjectPolicy: (input) =>
          runWithSession("setProjectPolicy", (live) => live.setProjectPolicy(input)),
        proposeEffect: (input) =>
          runWithSession("proposeEffect", (live) => live.proposeEffect(input)),
        dispatchEffect: (input) =>
          runWithSession("dispatchEffect", async (live) => {
            bootOpenDispatchesSnapshot = null;
            return await live.dispatchEffect(input);
          }),
        reportEffect: (input) => runWithSession("reportEffect", (live) => live.reportEffect(input)),
        reconcileEffects: (input) =>
          runWithSession("reconcileEffects", (live) => live.reconcileEffects(input)),
        openDispatches: (projectId) =>
          runWithSession("openDispatches", (live) => live.openDispatches(projectId)),
        verifyLedger: runWithSession("verifyLedger", (live) => live.verifyLedger()),
        verifyLedgerWithAnchors: (input) =>
          runWithSession("verifyLedgerWithAnchors", (live) => live.verifyLedger(input)),
        anchorLedger: (input) => runWithSession("anchorLedger", (live) => live.anchorLedger(input)),
        inboxSnapshot: (input) =>
          runWithSession("inboxSnapshot", (live) => live.inboxSnapshot(input)),
        exportLedgerJsonl: (projectId) =>
          runWithSession("exportLedgerJsonl", (live) => live.exportLedgerJsonl(projectId)),
        recordExecutionContext: (input) =>
          runWithSession("recordExecutionContext", (live) => live.recordExecutionContext(input)),
        evaluateExecutionCoverage: (input) =>
          runWithSession("evaluateExecutionCoverage", (live) =>
            live.evaluateExecutionCoverage(input),
          ),
        approvalStatus: runWithSession("approvalStatus", (live) => live.approvalStatus()),
        prepareApproval: (input) =>
          runWithSession("prepareApproval", (live) => live.prepareApproval(input)),
        submitApproval: (input) =>
          runWithSession("submitApproval", (live) => live.submitApproval(input)),
        listGrants: (input) => runWithSession("listGrants", (live) => live.listGrants(input)),
        revokeGrant: (input) => runWithSession("revokeGrant", (live) => live.revokeGrant(input)),
        setRolePin: (input) => runWithSession("setRolePin", (live) => live.setRolePin(input)),
        listRolePins: (input) => runWithSession("listRolePins", (live) => live.listRolePins(input)),
        verifyRoleIndependence: (input) =>
          runWithSession("verifyRoleIndependence", (live) => live.verifyRoleIndependence(input)),
        getCoreMode: runWithSession("getCoreMode", (live) => live.getCoreMode()),
        setCoreMode: (input) => runWithSession("setCoreMode", (live) => live.setCoreMode(input)),
        openPlanSession: (input) =>
          runWithSession("openPlanSession", (live) => live.openPlanSession(input)),
        getPlanSession: (input) =>
          runWithSession("getPlanSession", (live) => live.getPlanSession(input)),
        invalidatePlanSession: (input) =>
          runWithSession("invalidatePlanSession", (live) => live.invalidatePlanSession(input)),
        closePlanSession: (input) =>
          runWithSession("closePlanSession", (live) => live.closePlanSession(input)),
        reconcileProcessLossBarrier: semaphore.withPermits(1)(
          Effect.gen(function* () {
            if (!available || session.state !== "running") {
              return yield* Effect.fail(
                startupFailure ??
                  new CoreBridgeError(
                    "core_missing",
                    "reconcileProcessLossBarrier: Trusted Core session is unavailable",
                  ),
              );
            }
            return yield* Effect.tryPromise({
              try: async () => {
                const liveOpen = await session.openDispatches(undefined);
                if (liveOpen.length > 0) {
                  await session.reconcileEffects({ mode: "process_loss" });
                  bootOpenDispatchesSnapshot = liveOpen;
                  return liveOpen;
                }
                return bootOpenDispatchesSnapshot ?? [];
              },
              catch: (cause) => toCoreError("reconcileProcessLossBarrier", cause),
            });
          }),
        ),
        killChildForTesting: Effect.sync(() => {
          session.killChildForTesting();
        }),
      } satisfies CoreBridgeServiceShape;
    }),
  );

  static readonly layerNoop = (dataRoot = "noop-core-data"): Layer.Layer<CoreBridgeService> => {
    const unavailable = Effect.fail(
      new CoreBridgeError("core_missing", "CoreBridgeService.layerNoop has no Core process"),
    );
    const unavailableCall = () => unavailable;
    return Layer.succeed(CoreBridgeService, {
      dataRoot,
      isAvailable: Effect.succeed(false),
      isMediationEnforced: Effect.succeed(false),
      fencingEpoch: Effect.succeed(null),
      ensureStartupReady: Effect.succeed({
        available: false,
        fencingEpoch: null,
        reconciledCount: 0,
      }),
      restartAndReconcile: unavailable,
      health: unavailable,
      version: unavailable,
      setProjectPolicy: unavailableCall,
      proposeEffect: unavailableCall,
      dispatchEffect: unavailableCall,
      reportEffect: unavailableCall,
      reconcileEffects: unavailableCall,
      openDispatches: unavailableCall,
      verifyLedger: unavailable,
      verifyLedgerWithAnchors: unavailableCall,
      anchorLedger: unavailableCall,
      inboxSnapshot: unavailableCall,
      exportLedgerJsonl: unavailableCall,
      recordExecutionContext: unavailableCall,
      evaluateExecutionCoverage: unavailableCall,
      approvalStatus: unavailable,
      prepareApproval: unavailableCall,
      submitApproval: unavailableCall,
      listGrants: unavailableCall,
      revokeGrant: unavailableCall,
      setRolePin: unavailableCall,
      listRolePins: unavailableCall,
      verifyRoleIndependence: unavailableCall,
      getCoreMode: unavailable,
      setCoreMode: unavailableCall,
      openPlanSession: unavailableCall,
      getPlanSession: unavailableCall,
      invalidatePlanSession: unavailableCall,
      closePlanSession: unavailableCall,
      reconcileProcessLossBarrier: unavailable,
      killChildForTesting: Effect.void,
    });
  };
}

export const isCoreBridgeMediationEnforced = Effect.fn(
  "CoreBridgeService.isCoreBridgeMediationEnforced",
)(function* (bridge: CoreBridgeServiceShape): Effect.fn.Return<boolean> {
  const maybeEnv = yield* Effect.serviceOption(HostProcess.Environment);
  if (
    Option.isSome(maybeEnv) &&
    (maybeEnv.value.ZAIN_REQUIRE_CORE_MEDIATION === "1" ||
      maybeEnv.value.ZAIN_PACKAGED_RELEASE === "1")
  ) {
    return true;
  }
  return yield* bridge.isMediationEnforced;
});
