import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";

import { recordCodexApprovalThroughCore } from "./recordCodexApprovalThroughCore.ts";
import { CoreBridgeError } from "./CoreBridge.ts";

/**
 * C-01 spike hook; off by default per ADR-Z01; opt in with `ZAIN_CORE_MEDIATION_SPIKE=1`
 * (or `ZAIN_REQUIRE_CORE_MEDIATION=1`). Known defects (post-decision timing, allowance
 * bypass, ALLOW-on-deny) are tracked for C-09; see
 * `docs/zain-master-plan/work/EGM_IMPLEMENTATION_REVIEW_2026-11-27.md`.
 */
export const afterCodexApprovalDecision = Effect.fn("afterCodexApprovalDecision")(
  function* (input: {
    readonly logicalOperationId: string;
    readonly command: ReadonlyArray<string> | string;
    readonly approved: boolean;
  }) {
    const env = yield* HostProcess.Environment;
    if (
      env.ZAIN_CORE_MEDIATION_SPIKE !== "1" &&
      env.ZAIN_REQUIRE_CORE_MEDIATION !== "1" &&
      env.ZAIN_PACKAGED_RELEASE !== "1"
    ) {
      return;
    }
    yield* recordCodexApprovalThroughCore({
      logicalOperationId: input.logicalOperationId,
      command: input.command,
      approved: input.approved,
      principal: "codex-adapter-v2",
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const environment = yield* HostProcess.Environment;
          if (
            error instanceof CoreBridgeError &&
            (environment.ZAIN_REQUIRE_CORE_MEDIATION === "1" ||
              environment.ZAIN_PACKAGED_RELEASE === "1")
          ) {
            return yield* Effect.die(error);
          }
          return;
        }),
      ),
    );
  },
);
