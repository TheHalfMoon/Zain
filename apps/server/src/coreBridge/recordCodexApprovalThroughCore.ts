import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { openCoreMediationClient, defaultReceiptsRoot } from "./coreMediationGate.ts";
import { mediateCodexExecApproval } from "./mediateEffect.ts";
import { CoreBridgeError } from "./CoreBridge.ts";

export type RecordCodexApprovalThroughCoreInput = {
  readonly logicalOperationId: string;
  readonly command: ReadonlyArray<string> | string;
  readonly approved: boolean;
  readonly principal?: string;
  /** Optional override; defaults to `<home>/.zain/core-effect-spike`. */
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
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const receiptsRoot =
      input.receiptsRoot ??
      env.ZAIN_CORE_EFFECT_ROOT?.trim() ??
      defaultReceiptsRoot(path.join(home, ".zain"));
    const exactTarget = Array.isArray(input.command) ? input.command.join(" ") : input.command;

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
    });

    if (client === null) {
      return {
        mediated: false as const,
        grantId: null,
        decision: input.approved ? "ALLOW" : "DENY",
      };
    }

    try {
      const result = yield* Effect.tryPromise({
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
      });
      return { mediated: true as const, grantId: result.grantId, decision: result.decision };
    } finally {
      client.close();
    }
  },
);
