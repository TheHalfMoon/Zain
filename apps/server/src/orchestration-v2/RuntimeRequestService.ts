import {
  type CoreApprovalSubmission,
  ProviderApprovalDecision,
  ProviderSessionId,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";

import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../coreBridge/CoreBridgeService.ts";
import { sha256HexSync } from "../security/EffectMediationTagging.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

export class RuntimeRequestResponseExecutionError extends Schema.TaggedError<RuntimeRequestResponseExecutionError>()(
  "RuntimeRequestResponseExecutionError",
  {
    reason: Schema.Literals([
      "request-missing",
      "request-not-ready",
      "request-not-resumable",
      "provider-session-not-active",
      "unexpected-failure",
    ]),
    threadId: ThreadId,
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "request-missing":
        return `Runtime request ${this.requestId} no longer exists on thread ${this.threadId}.`;
      case "request-not-ready":
        return `Runtime request ${this.requestId} on thread ${this.threadId} is not ready for response execution.`;
      case "request-not-resumable":
        return `Runtime request ${this.requestId} on thread ${this.threadId} is not resumable on provider session ${this.providerSessionId}.`;
      case "provider-session-not-active":
        return `Provider session ${this.providerSessionId} is not active for runtime request ${this.requestId} on thread ${this.threadId}.`;
      case "unexpected-failure":
        return `Failed to respond to runtime request ${this.requestId} on thread ${this.threadId} via provider session ${this.providerSessionId}.`;
    }
  }
}

const isRuntimeRequestResponseExecutionError = Schema.is(RuntimeRequestResponseExecutionError);

export interface RuntimeRequestServiceV2Shape {
  readonly respond: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly requestId: RuntimeRequestId;
    readonly decision?: ProviderApprovalDecision;
    readonly feedback?: string;
    readonly answers?: ProviderUserInputAnswers;
    readonly approvedGrantId?: string;
    readonly approvedScopedGrantId?: string;
    readonly approvalSubmission?: CoreApprovalSubmission;
  }) => Effect.Effect<void, RuntimeRequestResponseExecutionError>;
}

export class RuntimeRequestServiceV2 extends Context.Service<
  RuntimeRequestServiceV2,
  RuntimeRequestServiceV2Shape
>()("zain/orchestration-v2/RuntimeRequestService/RuntimeRequestServiceV2") {}

export const layer: Layer.Layer<
  RuntimeRequestServiceV2,
  never,
  ProjectionStore.ProjectionStoreV2 | ProviderSessionManager.ProviderSessionManagerV2
> = Layer.effect(
  RuntimeRequestServiceV2,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const capturedCoreBridge = yield* Effect.serviceOption(CoreBridgeService);

    return RuntimeRequestServiceV2.of({
      respond: Effect.fn("RuntimeRequestService.respond")(
        function* (input) {
          const request = yield* projections.getRuntimeRequest(input.threadId, input.requestId);
          if (request === undefined) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-missing",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          // Dispatch persists resolution before this effect runs; pending requests are not executable.
          if (request.status !== "resolved") {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-ready",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          if (
            request.responseCapability.type !== "live" ||
            request.responseCapability.providerSessionId !== input.providerSessionId
          ) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "request-not-resumable",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            return yield* new RuntimeRequestResponseExecutionError({
              reason: "provider-session-not-active",
              threadId: input.threadId,
              providerSessionId: input.providerSessionId,
              requestId: input.requestId,
            });
          }

          const callCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
          const activeCoreBridge = Option.isSome(callCoreBridge)
            ? callCoreBridge
            : capturedCoreBridge;
          let coreReceipt:
            | {
                readonly projectId: string;
                readonly dispatchId: string;
                readonly inputDigest: string;
              }
            | undefined;
          if (
            Option.isSome(activeCoreBridge) &&
            (yield* isCoreBridgeMediationEnforced(activeCoreBridge.value))
          ) {
            const bridge = activeCoreBridge.value;
            const nonce = yield* randomUuidV4;
            const threadRecord = yield* projections
              .getThread(input.threadId)
              .pipe(Effect.orElseSucceed(() => undefined));
            const projectId = String(threadRecord?.projectId ?? input.threadId);
            const inputDigest = sha256HexSync(
              `${input.requestId}|${input.decision ?? ""}|${input.answers !== undefined ? "1" : "0"}`,
            );
            const proposed = yield* bridge.proposeEffect({
              projectId,
              logicalOperationId: `runtime-request:${input.threadId}:${input.requestId}:${nonce}`,
              effectClass: "runtime.request.respond",
              exactTarget: `request:${input.requestId}`,
              inputDigest,
              principalId: "workbench-user",
              missionId: String(input.threadId),
              mediation: "MEDIATED",
              explicitDecision: "ALLOW",
            });
            if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
              return yield* new RuntimeRequestResponseExecutionError({
                reason: "unexpected-failure",
                threadId: input.threadId,
                providerSessionId: input.providerSessionId,
                requestId: input.requestId,
                cause: new Error(
                  `Trusted Core refused runtime.request.respond (${proposed.decision})`,
                ),
              });
            }
            const dispatched = yield* bridge.dispatchEffect({
              projectId,
              grantId: proposed.grantId,
              executionIdentity: `runtime-request:${input.requestId}:${nonce}`,
            });
            coreReceipt = { projectId, dispatchId: dispatched.dispatchId, inputDigest };
          }

          const respondExit = yield* Effect.result(
            session.value.respondToRuntimeRequest({
              requestId: input.requestId,
              ...(input.decision === undefined ? {} : { decision: input.decision }),
              ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
              ...(input.answers === undefined ? {} : { answers: input.answers }),
              ...(input.approvedGrantId === undefined
                ? {}
                : { approvedGrantId: input.approvedGrantId }),
              ...(input.approvedScopedGrantId === undefined
                ? {}
                : { approvedScopedGrantId: input.approvedScopedGrantId }),
              ...(input.approvalSubmission === undefined
                ? {}
                : { approvalSubmission: input.approvalSubmission }),
            }),
          );
          if (respondExit._tag === "Failure") {
            if (coreReceipt !== undefined && Option.isSome(activeCoreBridge)) {
              yield* activeCoreBridge.value
                .reportEffect({
                  projectId: coreReceipt.projectId,
                  dispatchId: coreReceipt.dispatchId,
                  outcome: "NOT_APPLIED",
                })
                .pipe(Effect.ignore);
            }
            return yield* respondExit.failure;
          }
          if (coreReceipt !== undefined && Option.isSome(activeCoreBridge)) {
            yield* activeCoreBridge.value
              .reportEffect({
                projectId: coreReceipt.projectId,
                dispatchId: coreReceipt.dispatchId,
                outcome: "APPLIED",
                postconditionDigest: coreReceipt.inputDigest,
              })
              .pipe(Effect.ignore);
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isRuntimeRequestResponseExecutionError(cause)
                ? cause
                : new RuntimeRequestResponseExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerSessionId: input.providerSessionId,
                    requestId: input.requestId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
