import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";

import { recordCodexApprovalThroughCore } from "./recordCodexApprovalThroughCore.ts";
import { CoreBridgeError } from "./CoreBridge.ts";

/**
 * Shared post-decision hook for Codex approval surfaces (S2).
 * Soft-skips when Core is absent unless `ZAIN_REQUIRE_CORE_MEDIATION=1`.
 */
export const afterCodexApprovalDecision = Effect.fn("afterCodexApprovalDecision")(
  function* (input: {
    readonly logicalOperationId: string;
    readonly command: ReadonlyArray<string> | string;
    readonly approved: boolean;
  }) {
    yield* recordCodexApprovalThroughCore({
      logicalOperationId: input.logicalOperationId,
      command: input.command,
      approved: input.approved,
      principal: "codex-adapter-v2",
    }).pipe(
      Effect.catchAll((error) =>
        Effect.gen(function* () {
          const environment = yield* HostProcess.Environment;
          if (error instanceof CoreBridgeError && environment.ZAIN_REQUIRE_CORE_MEDIATION === "1") {
            return yield* Effect.die(error);
          }
          return;
        }),
      ),
    );
  },
);
