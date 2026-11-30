import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";

import { openCoreMediationClient, defaultReceiptsRoot } from "./coreMediationGate.ts";
import { mediateCodexExecApproval } from "./mediateEffect.ts";
import { CoreBridgeError, probeCoreHealth } from "./CoreBridge.ts";
import { defaultCoreDataRoot } from "./openCoreRuntime.ts";

export type RecordCodexApprovalThroughCoreInput = {
  readonly logicalOperationId: string;
  readonly command: ReadonlyArray<string> | string;
  readonly approved: boolean;
  readonly principal?: string;
  /** Optional override; defaults to `<ZAIN_HOME|.zain-ide>/core-data/zain-core-effect-spike`. */
  readonly receiptsRoot?: string;
};

/**
 * S2 product hook: after a human approval decision, record it under Trusted Core
 * when Core is available (or fail-closed when `ZAIN_REQUIRE_CORE_MEDIATION=1`).
 */
export const recordCodexApprovalThroughCore = Effect.fn("recordCodexApprovalThroughCore")(
  function* (input: RecordCodexApprovalThroughCoreInput) {
    const env = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const home = yield* HostProcess.HomeDirectory;
    const dataRoot = env.ZAIN_CORE_DATA_ROOT?.trim() || defaultCoreDataRoot(home, env);
    const receiptsRoot =
      input.receiptsRoot ?? env.ZAIN_CORE_EFFECT_ROOT?.trim() ?? defaultReceiptsRoot(dataRoot);
    const exactTarget = typeof input.command === "string" ? input.command : input.command.join(" ");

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
      Effect.catchIf(
        (error) => !(error instanceof CoreBridgeError && env.ZAIN_REQUIRE_CORE_MEDIATION === "1"),
        () => Effect.succeed(null),
      ),
    );

    if (client === null) {
      return {
        mediated: false as const,
        grantId: null,
        decision: input.approved ? "ALLOW" : "DENY",
      };
    }

    return yield* Effect.tryPromise({
      try: () =>
        mediateCodexExecApproval({
          client,
          logicalOperationId: input.logicalOperationId,
          exactTarget,
          principal: input.principal ?? "codex-adapter",
          approved: input.approved,
        }),
      catch: (cause) =>
        cause instanceof CoreBridgeError
          ? cause
          : new CoreBridgeError("malformed_response", "Core mediation failed", cause),
    }).pipe(
      Effect.map((result) => ({
        mediated: true as const,
        grantId: result.grantId,
        decision: result.decision,
      })),
      Effect.ensuring(Effect.promise(() => client.close())),
    );
  },
);
