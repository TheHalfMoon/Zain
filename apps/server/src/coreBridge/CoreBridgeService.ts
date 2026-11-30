import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { CoreBridgeError } from "./CoreBridge.ts";
import {
  CoreBridgeSession,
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
  type CorePolicySetInput,
  type CorePolicySetResult,
  type CoreReconciledDispatchOutcome,
} from "./CoreBridgeSession.ts";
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
  readonly exportLedgerJsonl: (
    projectId?: string,
  ) => Effect.Effect<CoreLedgerExportResult, CoreBridgeError>;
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
      const requireMediation = env.ZAIN_REQUIRE_CORE_MEDIATION === "1";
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
      let startupFailure: CoreBridgeError | null = null;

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
        startupFailure = failure;
      }

      const toCoreError = (label: string, cause: unknown): CoreBridgeError =>
        cause instanceof CoreBridgeError
          ? cause
          : new CoreBridgeError("ipc_disconnected", `${label}: ${String(cause)}`, cause);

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
        restartAndReconcile: semaphore.withPermits(1)(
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
        ),
        health: runWithSession("health", (live) => live.health()),
        version: runWithSession("version", (live) => live.version()),
        setProjectPolicy: (input) =>
          runWithSession("setProjectPolicy", (live) => live.setProjectPolicy(input)),
        proposeEffect: (input) =>
          runWithSession("proposeEffect", (live) => live.proposeEffect(input)),
        dispatchEffect: (input) =>
          runWithSession("dispatchEffect", (live) => live.dispatchEffect(input)),
        reportEffect: (input) => runWithSession("reportEffect", (live) => live.reportEffect(input)),
        reconcileEffects: (input) =>
          runWithSession("reconcileEffects", (live) => live.reconcileEffects(input)),
        openDispatches: (projectId) =>
          runWithSession("openDispatches", (live) => live.openDispatches(projectId)),
        verifyLedger: runWithSession("verifyLedger", (live) => live.verifyLedger()),
        exportLedgerJsonl: (projectId) =>
          runWithSession("exportLedgerJsonl", (live) => live.exportLedgerJsonl(projectId)),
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
      exportLedgerJsonl: unavailableCall,
      killChildForTesting: Effect.void,
    });
  };
}
