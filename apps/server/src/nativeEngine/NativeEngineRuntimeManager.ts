/**
 * Manages the optional live Native Engine daemon lifecycle (`zain-engine`) inside `apps/server`
 * according to `settings.nativeEngineEnabled`. Default is opt-in (disabled = zero child spawns).
 */
import { DeskGateHost } from "@thehalfmoon/deskgate";
import type { SessionInfo } from "@thehalfmoon/native-engine-client";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { ProcessHost } from "../process/ProcessHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import { recordNativeEngineDaemonState } from "./NativeEngineInspector.ts";
import {
  NativeEngineError,
  NativeEngineService,
  type NativeEngineServiceShape,
} from "./NativeEngineService.ts";

export interface NativeEngineSyncResult {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly error?: string | undefined;
}

export interface NativeEngineRuntimeManagerShape {
  readonly syncEnabled: (enabled: boolean) => Effect.Effect<NativeEngineSyncResult>;
  readonly getActiveService: Effect.Effect<Option.Option<NativeEngineServiceShape>>;
  readonly isEnabled: Effect.Effect<boolean>;
  readonly recoverAndHydrateSession: (input: {
    readonly snapshot: Record<string, unknown>;
    readonly targetSessionId?: string;
  }) => Effect.Effect<
    { readonly session: SessionInfo; readonly restoredMessages: number },
    NativeEngineError
  >;
}

interface ActiveEngineInstance {
  readonly scope: Scope.Closeable;
  readonly service: NativeEngineServiceShape;
}

export class NativeEngineRuntimeManager extends Context.Service<
  NativeEngineRuntimeManager,
  NativeEngineRuntimeManagerShape
>()("zain/nativeEngine/NativeEngineRuntimeManager") {
  static readonly layer = Layer.effect(
    NativeEngineRuntimeManager,
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const processHost = yield* ProcessHost;
      const coreBridge = yield* CoreBridgeService;
      const deskGate = yield* DeskGateHost;
      const hostEnv = yield* HostProcess.Environment;
      const hostPlatform = yield* HostProcess.Platform;
      const gate = yield* Semaphore.make(1);

      let desiredEnabled = false;
      let active: ActiveEngineInstance | null = null;

      const closeActive = Effect.fn("NativeEngineRuntimeManager.closeActive")(function* () {
        const current = active;
        active = null;
        if (current !== null) {
          yield* Effect.uninterruptible(Scope.close(current.scope, Exit.void).pipe(Effect.ignore));
        }
        recordNativeEngineDaemonState({
          daemonRunning: false,
          fencingEpoch: null,
        });
      });

      const syncEnabled = Effect.fn("NativeEngineRuntimeManager.syncEnabled")(function* (
        enabled: boolean,
      ) {
        return yield* gate.withPermits(1)(
          Effect.gen(function* () {
            desiredEnabled = enabled;
            if (!enabled) {
              yield* closeActive();
              return { enabled: false, running: false } satisfies NativeEngineSyncResult;
            }

            if (active !== null) {
              const ready = yield* active.service.isReady;
              if (ready) {
                return { enabled: true, running: true } satisfies NativeEngineSyncResult;
              }
              yield* closeActive();
            }

            return yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                const childScope = yield* Scope.make();
                const builtExit = yield* Effect.exit(
                  restore(
                    Layer.buildWithScope(NativeEngineService.layer, childScope).pipe(
                      Effect.provideService(ProcessHost, processHost),
                      Effect.provideService(CoreBridgeService, coreBridge),
                      Effect.provideService(DeskGateHost, deskGate),
                      Effect.provideService(HostProcess.Environment, hostEnv),
                      Effect.provideService(HostProcess.Platform, hostPlatform),
                    ),
                  ),
                );
                if (builtExit._tag === "Failure") {
                  desiredEnabled = false;
                  yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
                  recordNativeEngineDaemonState({
                    daemonRunning: false,
                    fencingEpoch: null,
                  });
                  const message = `Native Engine failed to start: ${Cause.pretty(builtExit.cause)}`;
                  yield* Effect.logWarning(message);
                  return {
                    enabled: true,
                    running: false,
                    error: message,
                  } satisfies NativeEngineSyncResult;
                }

                const service = Context.get(builtExit.value, NativeEngineService);
                active = { scope: childScope, service };
                return { enabled: true, running: true } satisfies NativeEngineSyncResult;
              }),
            );
          }),
        );
      });

      const getActiveService: Effect.Effect<Option.Option<NativeEngineServiceShape>> =
        gate.withPermits(1)(
          Effect.gen(function* () {
            if (active === null) {
              return Option.none();
            }
            const ready = yield* active.service.isReady;
            if (!ready) {
              yield* closeActive();
              return Option.none();
            }
            return Option.some(active.service);
          }),
        );

      yield* Effect.addFinalizer(() => gate.withPermits(1)(closeActive()).pipe(Effect.ignore));

      const initialSettings = yield* serverSettings.getSettings.pipe(Effect.option);
      if (Option.isSome(initialSettings) && initialSettings.value.nativeEngineEnabled) {
        yield* syncEnabled(true).pipe(Effect.forkScoped({ startImmediately: true }));
      }

      yield* Stream.runForEach(serverSettings.streamChanges, (updatedSettings) =>
        Effect.gen(function* () {
          if (updatedSettings.nativeEngineEnabled !== desiredEnabled) {
            yield* syncEnabled(updatedSettings.nativeEngineEnabled);
          }
        }),
      ).pipe(Effect.ignore, Effect.forkScoped);

      const recoverAndHydrateSession = Effect.fn(
        "NativeEngineRuntimeManager.recoverAndHydrateSession",
      )(function* (input: {
        readonly snapshot: Record<string, unknown>;
        readonly targetSessionId?: string;
      }) {
        const maybeService = yield* getActiveService;
        if (Option.isNone(maybeService)) {
          return yield* Effect.fail(
            new NativeEngineError("protocol_error", "native engine is disabled or unavailable"),
          );
        }
        if (input.snapshot.version !== 1 || !Array.isArray(input.snapshot.history)) {
          return yield* Effect.fail(
            new NativeEngineError(
              "protocol_error",
              "invalid session snapshot: expected version=1 and history array",
            ),
          );
        }
        const service = maybeService.value;
        const workingDir =
          typeof input.snapshot.working_dir === "string" ? input.snapshot.working_dir : undefined;
        const systemPrompt =
          typeof input.snapshot.system_prompt === "string"
            ? input.snapshot.system_prompt
            : undefined;
        const sessionId =
          typeof input.targetSessionId === "string" && input.targetSessionId.length > 0
            ? input.targetSessionId
            : (yield* service.createSession({
                ...(workingDir !== undefined ? { workingDir } : {}),
                ...(systemPrompt !== undefined ? { systemPrompt } : {}),
              })).session_id;
        return yield* service.hydrateSessionSnapshot(sessionId, input.snapshot);
      });

      return {
        syncEnabled,
        getActiveService,
        isEnabled: Effect.sync(() => desiredEnabled),
        recoverAndHydrateSession,
      } satisfies NativeEngineRuntimeManagerShape;
    }),
  );
}
