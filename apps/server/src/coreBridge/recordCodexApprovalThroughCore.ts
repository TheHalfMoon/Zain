// @effect-diagnostics nodeBuiltinImport:off -- SHA-256 input digest for Core effect mediation.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { openCoreMediationClient, defaultReceiptsRoot } from "./coreMediationGate.ts";
import { mediateCodexExecApproval } from "./mediateEffect.ts";
import { CoreBridgeError, probeCoreHealth } from "./CoreBridge.ts";
import {
  CoreBridgeService,
  makeCoreSessionMediationBridge,
  toCoreBridgeError,
  type CoreEffectMediationBridge,
} from "./CoreBridgeService.ts";
import { CoreBridgeSession } from "./CoreBridgeSession.ts";
import { defaultCoreDataRoot } from "./openCoreRuntime.ts";

export type RecordCodexApprovalThroughCoreInput = {
  readonly logicalOperationId: string;
  readonly command: ReadonlyArray<string> | string;
  readonly approved: boolean;
  readonly principal?: string;
  readonly projectId?: string;
  /** Optional override; defaults to framed SQLite ledger unless spike receipts path is given. */
  readonly receiptsRoot?: string;
};

/**
 * S2 product hook: after a human approval decision, record it under Trusted Core
 * via framed SQLite ledger (`CoreBridgeService` / `CoreBridgeSession`) when available,
 * or fail-closed when `ZAIN_REQUIRE_CORE_MEDIATION=1`.
 */
export const recordCodexApprovalThroughCore = Effect.fn("recordCodexApprovalThroughCore")(
  function* (input: RecordCodexApprovalThroughCoreInput) {
    const env = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const home = yield* HostProcess.HomeDirectory;
    const requireMediation =
      env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || env.ZAIN_PACKAGED_RELEASE === "1";
    const dataRoot = env.ZAIN_CORE_DATA_ROOT?.trim() || defaultCoreDataRoot(home, env);
    const exactTarget = typeof input.command === "string" ? input.command : input.command.join(" ");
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
        catch: (cause) => toCoreBridgeError("Core mediation failed", cause),
      }).pipe(
        Effect.map((result) => ({
          mediated: true as const,
          grantId: result.grantId,
          decision: result.decision,
        })),
        Effect.ensuring(Effect.promise(() => client.close())),
      );
    }

    const inputDigest = NodeCrypto.createHash("sha256").update(exactTarget, "utf8").digest("hex");
    const projectId = input.projectId ?? "workspace-default";
    const principalId = input.principal ?? "codex-adapter";

    const mediateWithBridge = Effect.fn("recordCodexApprovalThroughCore.framed")(function* (
      bridge: CoreEffectMediationBridge,
    ) {
      const proposed = yield* bridge.proposeEffect({
        projectId,
        logicalOperationId: input.logicalOperationId,
        effectClass: "codex.approval.exec",
        exactTarget,
        inputDigest,
        principalId,
        explicitDecision: input.approved ? "ALLOW" : "DENY",
      });
      if (!input.approved || proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
        return {
          mediated: true as const,
          grantId: null,
          decision: input.approved ? proposed.decision : "DENY",
        };
      }
      const dispatched = yield* bridge.dispatchEffect({
        projectId,
        grantId: proposed.grantId,
        executionIdentity: `codex-exec-approval:${input.logicalOperationId}`,
      });
      yield* bridge.reportEffect({
        projectId,
        dispatchId: dispatched.dispatchId,
        outcome: "APPLIED",
        postconditionDigest: inputDigest,
      });
      return {
        mediated: true as const,
        grantId: proposed.grantId,
        decision: "ALLOW",
      };
    });

    if (Option.isSome(maybeBridge)) {
      const bridge = maybeBridge.value;
      const isAvailable = yield* bridge.isAvailable;
      if (!isAvailable) {
        if (requireMediation) {
          yield* bridge.health;
        }
        return {
          mediated: false as const,
          grantId: null,
          decision: input.approved ? "ALLOW" : "DENY",
        };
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
      return {
        mediated: false as const,
        grantId: null,
        decision: input.approved ? "ALLOW" : "DENY",
      };
    }

    return yield* mediateWithBridge(makeCoreSessionMediationBridge(session)).pipe(
      Effect.ensuring(Effect.promise(() => session.stop())),
    );
  },
);
