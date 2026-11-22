import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";

import { openCoreMediationClient, defaultReceiptsRoot } from "./coreMediationGate.ts";
import { mediateAcpFsWrite } from "./mediateEffect.ts";
import { CoreBridgeError, probeCoreHealth } from "./CoreBridge.ts";
import { defaultCoreDataRoot } from "./openCoreRuntime.ts";

export type RecordAcpFsWriteThroughCoreInput = {
  readonly logicalOperationId: string;
  readonly exactTarget: string;
  readonly contents: string;
  readonly principal?: string;
  readonly performWrite: () => Effect.Effect<void, unknown>;
  readonly receiptsRoot?: string;
};

/**
 * S3 product hook: propose→dispatch under Trusted Core, then perform the write, then report.
 * Soft-skips Core when unavailable unless `ZAIN_REQUIRE_CORE_MEDIATION=1`.
 */
export const recordAcpFsWriteThroughCore = Effect.fn("recordAcpFsWriteThroughCore")(function* (
  input: RecordAcpFsWriteThroughCoreInput,
) {
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const dataRoot = env.ZAIN_CORE_DATA_ROOT?.trim() || defaultCoreDataRoot(home);
  const receiptsRoot =
    input.receiptsRoot ?? env.ZAIN_CORE_EFFECT_ROOT?.trim() ?? defaultReceiptsRoot(dataRoot);

  // When mediation is mandatory, prove framed Core+data-root lock before spike JSONL.
  if (env.ZAIN_REQUIRE_CORE_MEDIATION === "1") {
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
    Effect.catchAll((error) => {
      if (error instanceof CoreBridgeError && env.ZAIN_REQUIRE_CORE_MEDIATION === "1") {
        return Effect.fail(error);
      }
      return Effect.succeed(null);
    }),
  );

  if (client === null) {
    yield* input.performWrite();
    return { mediated: false as const };
  }

  try {
    yield* Effect.tryPromise({
      try: () =>
        mediateAcpFsWrite({
          client,
          logicalOperationId: input.logicalOperationId,
          exactTarget: input.exactTarget,
          contents: input.contents,
          principal: input.principal ?? "acp-adapter",
          performWrite: () => Effect.runPromise(input.performWrite()),
        }),
      catch: (cause) =>
        cause instanceof CoreBridgeError
          ? cause
          : new CoreBridgeError("malformed_response", "ACP write Core mediation failed", cause),
    });
    return { mediated: true as const };
  } finally {
    client.close();
  }
});
