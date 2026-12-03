// @effect-diagnostics nodeBuiltinImport:off anyUnknownInErrorContext:off -- caller-supplied performWrite effect error channel is generic.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { openCoreMediationClient, defaultReceiptsRoot } from "./coreMediationGate.ts";
import { mediateAcpFsWrite } from "./mediateEffect.ts";
import { CoreBridgeError, probeCoreHealth } from "./CoreBridge.ts";
import {
  CoreBridgeService,
  makeCoreSessionMediationBridge,
  toCoreBridgeError,
  type CoreEffectMediationBridge,
} from "./CoreBridgeService.ts";
import { CoreBridgeSession } from "./CoreBridgeSession.ts";
import { defaultCoreDataRoot } from "./openCoreRuntime.ts";

export type RecordAcpFsWriteThroughCoreInput<E = unknown> = {
  readonly logicalOperationId: string;
  readonly exactTarget: string;
  readonly contents: string;
  readonly principal?: string;
  readonly projectId?: string;
  readonly receiptsRoot?: string;
  readonly performWrite: () => Effect.Effect<void, E>;
};

/**
 * S3 product hook: gated off by default per ADR-Z01 (`ZAIN_CORE_MEDIATION_SPIKE=1` or
 * `ZAIN_REQUIRE_CORE_MEDIATION=1`). Defaults to framed `zain-core` SQLite ledger unless
 * explicit spike `receiptsRoot` / `ZAIN_CORE_EFFECT_ROOT` is supplied.
 */
export const recordAcpFsWriteThroughCore = Effect.fn("recordAcpFsWriteThroughCore")(function* <E>(
  input: RecordAcpFsWriteThroughCoreInput<E>,
) {
  const env = yield* HostProcess.Environment;
  if (
    env.ZAIN_CORE_MEDIATION_SPIKE !== "1" &&
    env.ZAIN_REQUIRE_CORE_MEDIATION !== "1" &&
    env.ZAIN_PACKAGED_RELEASE !== "1"
  ) {
    yield* input.performWrite();
    return { mediated: false as const };
  }
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const requireMediation =
    env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || env.ZAIN_PACKAGED_RELEASE === "1";
  const dataRoot = env.ZAIN_CORE_DATA_ROOT?.trim() || defaultCoreDataRoot(home, env);
  const maybeBridge = yield* Effect.serviceOption(CoreBridgeService);
  const hasExplicitSpikeReceipts =
    input.receiptsRoot !== undefined || Boolean(env.ZAIN_CORE_EFFECT_ROOT?.trim());

  if (hasExplicitSpikeReceipts) {
    const receiptsRoot =
      input.receiptsRoot ?? env.ZAIN_CORE_EFFECT_ROOT?.trim() ?? defaultReceiptsRoot(dataRoot);
    if (requireMediation) {
      if (Option.isSome(maybeBridge)) {
        yield* maybeBridge.value.health;
      } else {
        yield* Effect.tryPromise({
          try: () =>
            probeCoreHealth({
              env,
              platform,
              dataRoot,
              timeoutMs: 8_000,
            }),
          catch: (cause) =>
            cause instanceof CoreBridgeError
              ? cause
              : new CoreBridgeError("spawn_failed", "framed Core health probe failed", cause),
        });
      }
    }

    const client = yield* Effect.tryPromise({
      try: () =>
        openCoreMediationClient({
          env,
          platform,
          receiptsRoot,
        }),
      catch: (cause) =>
        cause instanceof CoreBridgeError
          ? cause
          : new CoreBridgeError("spawn_failed", "failed to open Core mediation client", cause),
    }).pipe(
      Effect.catchIf(
        (error) => !(error instanceof CoreBridgeError && requireMediation),
        () => Effect.succeed(null),
      ),
    );

    if (client === null) {
      yield* input.performWrite();
      return { mediated: false as const };
    }

    const services = yield* Effect.context<never>();
    const runChild = Effect.runPromiseWith(services);

    return yield* Effect.tryPromise({
      try: () =>
        mediateAcpFsWrite({
          client,
          logicalOperationId: input.logicalOperationId,
          exactTarget: input.exactTarget,
          contents: input.contents,
          principal: input.principal ?? "acp-adapter",
          performWrite: () => runChild(input.performWrite()),
        }),
      catch: (cause) => toCoreBridgeError("ACP write Core mediation failed", cause),
    }).pipe(
      Effect.as({ mediated: true as const }),
      Effect.ensuring(Effect.promise(() => client.close())),
    );
  }

  const inputDigest = NodeCrypto.createHash("sha256")
    .update(Buffer.from(input.contents, "utf8"))
    .digest("hex");
  const projectId = input.projectId ?? "workspace-default";
  const principalId = input.principal ?? "acp-adapter";

  const mediateWithBridge = Effect.fn("recordAcpFsWriteThroughCore.framed")(function* (
    bridge: CoreEffectMediationBridge,
  ) {
    const proposed = yield* bridge.proposeEffect({
      projectId,
      logicalOperationId: input.logicalOperationId,
      effectClass: "acp.fs.write",
      exactTarget: input.exactTarget,
      inputDigest,
      principalId,
      permissionMode: "auto",
    });
    if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
      return yield* Effect.fail(
        new CoreBridgeError("policy_denied", `Core denied ACP fs/write for ${input.exactTarget}`),
      );
    }
    const dispatched = yield* bridge.dispatchEffect({
      projectId,
      grantId: proposed.grantId,
      executionIdentity: `acp-fs-write:${input.logicalOperationId}`,
    });
    const writeExit = yield* Effect.result(input.performWrite());
    if (writeExit._tag === "Failure") {
      yield* bridge
        .reportEffect({
          projectId,
          dispatchId: dispatched.dispatchId,
          outcome: "UNKNOWN",
        })
        .pipe(Effect.ignore);
      return yield* Effect.fail(writeExit.failure);
    }
    yield* bridge.reportEffect({
      projectId,
      dispatchId: dispatched.dispatchId,
      outcome: "APPLIED",
      postconditionDigest: inputDigest,
    });
    return { mediated: true as const };
  });

  if (Option.isSome(maybeBridge)) {
    const bridge = maybeBridge.value;
    const isAvailable = yield* bridge.isAvailable;
    if (!isAvailable) {
      if (requireMediation) {
        yield* bridge.health;
      }
      yield* input.performWrite();
      return { mediated: false as const };
    }
    return yield* mediateWithBridge(bridge);
  }

  const session = new CoreBridgeSession({
    env,
    platform,
    dataRoot,
    timeoutMs: 8_000,
  });
  const started = yield* Effect.result(
    Effect.tryPromise({
      try: () => session.start(),
      catch: (cause) =>
        cause instanceof CoreBridgeError
          ? cause
          : new CoreBridgeError("spawn_failed", "failed to start framed Core session", cause),
    }),
  );
  if (started._tag === "Failure") {
    yield* Effect.promise(() => session.stop());
    if (requireMediation) {
      return yield* Effect.fail(started.failure);
    }
    yield* input.performWrite();
    return { mediated: false as const };
  }

  return yield* mediateWithBridge(makeCoreSessionMediationBridge(session)).pipe(
    Effect.ensuring(Effect.promise(() => session.stop())),
  );
});
