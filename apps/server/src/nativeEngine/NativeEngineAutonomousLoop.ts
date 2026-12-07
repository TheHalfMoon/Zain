// @effect-diagnostics nodeBuiltinImport:off - Worktree path validation uses pure NodePath lexical normalization without fs/child_process.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import {
  computePlanEnforcementDisplay,
  evaluatePlanWorkerEligibility,
} from "@thehalfmoon/contracts";
import type { DeskGateCaller, DeskGateEffectAuth, DeskGateReceipt } from "@thehalfmoon/deskgate";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import {
  parseAutonomySummaryFromRuntimeData,
  recordNativeEngineSessionSnapshot,
} from "./NativeEngineInspector.ts";
import { NativeEngineError, NativeEngineService } from "./NativeEngineService.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const HARD_MAX_ITERATIONS = 50;

export interface AutonomousTodoInput {
  readonly id: string;
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed" | "cancelled";
  readonly priority?: "high" | "medium" | "low" | undefined;
  readonly group?: string | undefined;
  readonly stage?: number | undefined;
  readonly lane_after?: ReadonlyArray<string> | undefined;
}

export interface RunCoreGatedAutonomousLoopInput {
  readonly caller: DeskGateCaller;
  readonly threadId: string;
  readonly planPath: string;
  readonly baseCommit: string;
  readonly worktreePath: string;
  readonly allowedWorktreeRoot?: string | undefined;
  readonly providerKind: string;
  readonly executionTransport?: "sdk" | "app-server" | "acp" | "pty-cli" | undefined;
  readonly todos: ReadonlyArray<AutonomousTodoInput>;
  readonly initialPrompt: string;
  readonly verificationCommand: string;
  readonly promoteTarget: string;
  readonly promoteContent: string;
  readonly maxIterations?: number | undefined;
  readonly auth?: DeskGateEffectAuth | undefined;
  readonly timeoutMs?: number | undefined;
  readonly onAfterTurn?: (ctx: {
    readonly iteration: number;
    readonly text: string;
  }) => Effect.Effect<ReadonlyArray<AutonomousTodoInput> | undefined, NativeEngineError>;
  readonly approveGate?: (ctx: {
    readonly approvalId: string;
    readonly planSessionId: string;
    readonly verificationPassed: boolean;
  }) => Effect.Effect<{ readonly approved: boolean; readonly reason?: string }, NativeEngineError>;
}

export interface CoreGatedAutonomousLoopResult {
  readonly planSessionId: string;
  readonly engineSessionId: string;
  readonly iterationsUsed: number;
  readonly verificationPassed: boolean;
  readonly approvalGranted: boolean;
  readonly verificationReceipt: DeskGateReceipt;
  readonly finalReceipt: DeskGateReceipt;
}

function validateConfinedWorktreePath(
  worktreePath: string,
  allowedRoots: ReadonlyArray<string>,
): boolean {
  const trimmed = worktreePath.trim();
  if (trimmed.length === 0 || !NodePath.isAbsolute(trimmed)) {
    return false;
  }
  const normalizedSegments = trimmed.split(/[\\/]+/u);
  if (normalizedSegments.includes("..")) {
    return false;
  }
  const resolvedWorktree = NodePath.resolve(trimmed);
  for (const root of allowedRoots) {
    const resolvedRoot = NodePath.resolve(root);
    const rel = NodePath.relative(resolvedRoot, resolvedWorktree);
    const matches = rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
    if (matches) {
      return true;
    }
  }
  return false;
}

function mapCoreErr(prefix: string, err: unknown): NativeEngineError {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes("DENY") || message.includes("denied") || message.includes("INVALIDATED")) {
    return new NativeEngineError("core_denied", `${prefix}: ${message}`, err);
  }
  return new NativeEngineError("core_unavailable", `${prefix}: ${message}`, err);
}

/**
 * Core-gated Wave J-5 autonomous loop:
 * L-03/N10 eligibility -> Core openPlanSession -> confined worktree -> bounded zain-engine
 * auto-poke loop (checking Core fencing_epoch + getPlanSession) -> ProcessHost/DeskGate
 * verification -> Core approval barrier -> mediated final promote write -> closePlanSession.
 */
export const runCoreGatedAutonomousLoop = Effect.fn(
  "NativeEngineAutonomousLoop.runCoreGatedAutonomousLoop",
)(function* (input: RunCoreGatedAutonomousLoopInput) {
  const coreBridge = yield* CoreBridgeService;
  const engine = yield* NativeEngineService;

  const eligibility = evaluatePlanWorkerEligibility({
    providerKind: input.providerKind,
    ...(input.executionTransport !== undefined
      ? { executionTransport: input.executionTransport }
      : {}),
  });
  if (!eligibility.eligible) {
    return yield* Effect.fail(
      new NativeEngineError(
        "core_denied",
        eligibility.reason ?? `Worker provider refused in Plan Mode: ${input.providerKind}`,
      ),
    );
  }

  const allowedRoots = [
    input.caller.workspaceRoot,
    ...(input.allowedWorktreeRoot !== undefined ? [input.allowedWorktreeRoot] : []),
  ];
  if (!validateConfinedWorktreePath(input.worktreePath, allowedRoots)) {
    return yield* Effect.fail(
      new NativeEngineError(
        "core_denied",
        `Worktree path '${input.worktreePath}' escapes confined workspace roots`,
      ),
    );
  }

  const maxIterations = input.maxIterations ?? 5;
  if (
    !Number.isInteger(maxIterations) ||
    maxIterations < 1 ||
    maxIterations > HARD_MAX_ITERATIONS
  ) {
    return yield* Effect.fail(
      new NativeEngineError(
        "core_denied",
        `maxIterations must be an integer between 1 and ${HARD_MAX_ITERATIONS}`,
      ),
    );
  }

  const mediationEnforced = yield* coreBridge.isMediationEnforced;
  const startEpoch = yield* coreBridge.fencingEpoch;
  if (mediationEnforced && startEpoch === null) {
    return yield* Effect.fail(
      new NativeEngineError(
        "core_unavailable",
        "Trusted Core fencing_epoch is required before autonomous loop",
      ),
    );
  }

  const openRes = yield* coreBridge
    .openPlanSession({
      projectId: input.caller.projectId,
      threadId: input.threadId,
      workspaceRoot: input.caller.workspaceRoot,
      planPath: input.planPath,
      baseCommit: input.baseCommit,
      coverageStatus: "MEDIATED_ONLY",
      providerKind: input.providerKind,
      ...(input.executionTransport !== undefined
        ? { executionTransport: input.executionTransport }
        : {}),
    })
    .pipe(Effect.mapError((err) => mapCoreErr("openPlanSession failed", err)));

  const planSession = openRes.session;
  const planSessionId = planSession?.sessionId ?? "missing-plan-session";
  let planSessionClosed = planSession === undefined;

  const assertEpochAndPlanState = Effect.fn("NativeEngineAutonomousLoop.assertEpochAndPlanState")(
    function* (requireActivePlan: boolean) {
      const currentEpoch = yield* coreBridge.fencingEpoch;
      if (mediationEnforced && (currentEpoch === null || currentEpoch !== startEpoch)) {
        return yield* Effect.fail(
          new NativeEngineError(
            "stale_epoch",
            `Core fencing_epoch drifted during autonomous loop (${startEpoch} -> ${currentEpoch})`,
          ),
        );
      }
      const currentPlan = yield* coreBridge
        .getPlanSession({
          projectId: input.caller.projectId,
          sessionId: planSessionId,
        })
        .pipe(Effect.mapError((err) => mapCoreErr("getPlanSession failed", err)));
      const currentPlanSession = currentPlan.session;
      const state = currentPlanSession?.state;
      const currentDisplay =
        currentPlanSession === undefined
          ? undefined
          : computePlanEnforcementDisplay({
              state: currentPlanSession.state,
              coreMediated: true,
              coverageStatus: currentPlanSession.coverageStatus,
              ...(currentPlanSession.violationReason !== undefined
                ? { violationReason: currentPlanSession.violationReason }
                : {}),
              violatedPaths: currentPlanSession.violatedPaths,
            });
      if (state === "INVALIDATED") {
        return yield* Effect.fail(
          new NativeEngineError(
            "core_denied",
            `Core PlanSession '${planSessionId}' is INVALIDATED; aborting autonomous execution`,
          ),
        );
      }
      if (requireActivePlan && (state !== "ACTIVE" || currentDisplay?.canApprove !== true)) {
        return yield* Effect.fail(
          new NativeEngineError(
            "core_denied",
            `Core PlanSession '${planSessionId}' is ${state ?? "unavailable"}; aborting planning phase`,
          ),
        );
      }
    },
  );

  const body: Effect.Effect<CoreGatedAutonomousLoopResult, NativeEngineError> = Effect.gen(
    function* () {
      const openDisplay =
        planSession === undefined
          ? undefined
          : computePlanEnforcementDisplay({
              state: planSession.state,
              coreMediated: true,
              coverageStatus: planSession.coverageStatus,
              ...(planSession.violationReason !== undefined
                ? { violationReason: planSession.violationReason }
                : {}),
              violatedPaths: planSession.violatedPaths,
            });
      if (
        planSession === undefined ||
        planSession.state !== "ACTIVE" ||
        openDisplay?.canApprove !== true
      ) {
        return yield* Effect.fail(
          new NativeEngineError(
            "core_denied",
            `Core PlanSession not active/approvable (state=${planSession?.state ?? "missing"})`,
          ),
        );
      }

      const resolvedWorktree = NodePath.resolve(input.worktreePath);
      const created = yield* engine.createSession({ workingDir: resolvedWorktree });
      const engineSessionId = created.session_id;

      // Phase A: Core PLAN_READONLY verification + close before mutating execution/process verification.
      yield* assertEpochAndPlanState(true);
      yield* coreBridge
        .closePlanSession({
          projectId: input.caller.projectId,
          sessionId: planSessionId,
          reason: "planning validated; entering Core-mediated execution phase",
        })
        .pipe(Effect.mapError((err) => mapCoreErr("closePlanSession failed", err)));
      planSessionClosed = true;

      // Phase B: Confined worktree execution loop governed by zain-todo-policy.
      yield* engine.runtimeCommand({
        sessionId: engineSessionId,
        command: "autonomy",
        args: [
          "set_plan",
          encodeUnknownJson({
            todos: input.todos,
            max_iterations: maxIterations,
            reset_cycle: true,
          }),
        ],
      });

      let currentPrompt = input.initialPrompt;
      let iterationsUsed = 0;
      let lastAction = "stop";
      let lastIncompleteTodos = input.todos.filter(
        (t) => t.status !== "completed" && t.status !== "cancelled",
      ).length;

      for (let step = 0; step < maxIterations; step++) {
        yield* assertEpochAndPlanState(false);

        const turn = yield* engine.sendTurn({
          caller: input.caller,
          sessionId: engineSessionId,
          content: currentPrompt,
          ...(input.auth !== undefined ? { auth: input.auth } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        });
        iterationsUsed = step + 1;

        if (input.onAfterTurn !== undefined) {
          const updatedTodos = yield* input.onAfterTurn({
            iteration: iterationsUsed,
            text: turn.text,
          });
          if (updatedTodos !== undefined && updatedTodos.length > 0) {
            yield* engine.runtimeCommand({
              sessionId: engineSessionId,
              command: "autonomy",
              args: [
                "set_plan",
                encodeUnknownJson({
                  todos: updatedTodos,
                  max_iterations: maxIterations,
                  reset_cycle: false,
                }),
              ],
            });
          }
        }

        const evalRes = yield* engine.runtimeCommand({
          sessionId: engineSessionId,
          command: "autonomy",
          args: [
            "evaluate",
            encodeUnknownJson({
              assistant_text: turn.text,
              final_response_delivered: true,
            }),
          ],
        });

        lastAction = typeof evalRes.data.action === "string" ? evalRes.data.action : "stop";
        lastIncompleteTodos = Number(evalRes.data.incomplete_todos ?? 0);
        if (lastAction !== "continue") {
          break;
        }
        const nextFollowUp =
          typeof evalRes.data.follow_up_message === "string" &&
          evalRes.data.follow_up_message.trim().length > 0
            ? evalRes.data.follow_up_message
            : "Continue completing the remaining todo items.";
        currentPrompt = nextFollowUp;
      }

      if (lastAction !== "stop" || lastIncompleteTodos > 0) {
        return yield* Effect.fail(
          new NativeEngineError(
            "core_denied",
            `Autonomous loop did not reach clean completion before verification (action=${lastAction}, incompleteTodos=${lastIncompleteTodos}, iterations=${iterationsUsed}/${maxIterations})`,
          ),
        );
      }

      yield* assertEpochAndPlanState(false);

      // Host-mediated verification (ProcessHost + DeskGate + Core mediation) INSIDE resolvedWorktree BEFORE approval barrier.
      const verifyRes = yield* engine
        .dispatchDirectEngineEffect({
          caller: input.caller,
          effectClass: "process.spawn",
          target: input.verificationCommand,
          command: input.verificationCommand,
          cwd: resolvedWorktree,
          timeoutMs: 15_000,
          waitForExit: true,
          ...(input.auth !== undefined ? { auth: input.auth } : {}),
        })
        .pipe(
          Effect.tapError((err) =>
            engine
              .runtimeCommand({
                sessionId: engineSessionId,
                command: "autonomy",
                args: [
                  "record_verification",
                  encodeUnknownJson({ passed: false, summary: err.message }),
                ],
              })
              .pipe(Effect.ignore),
          ),
        );

      yield* engine.runtimeCommand({
        sessionId: engineSessionId,
        command: "autonomy",
        args: [
          "record_verification",
          encodeUnknownJson({
            passed: true,
            summary: `DeskGate verified (decision=${verifyRes.receipt.decision}, dispatch=${verifyRes.receipt.dispatchId ?? "none"})`,
          }),
        ],
      });

      // Phase C: Core approval barrier -> pause engine session -> authorize -> resolve -> promote.
      const approvalId = `j5-approve-${NodeCrypto.randomBytes(6).toString("hex")}`;
      yield* engine.runtimeCommand({
        sessionId: engineSessionId,
        command: "autonomy",
        args: ["gate_approval", encodeUnknownJson({ action: "pause", approval_id: approvalId })],
      });

      yield* assertEpochAndPlanState(false);

      let approved = false;
      let denialReason = "Core approval denied";
      if (input.approveGate !== undefined) {
        const gateOutcome = yield* input
          .approveGate({
            approvalId,
            planSessionId,
            verificationPassed: true,
          })
          .pipe(
            Effect.catch((err) =>
              Effect.succeed({ approved: false, reason: err.message } as const),
            ),
          );
        approved = gateOutcome.approved;
        if (gateOutcome.reason !== undefined) {
          denialReason = gateOutcome.reason;
        }
      } else {
        const proposeRes = yield* coreBridge
          .proposeEffect({
            projectId: input.caller.projectId,
            logicalOperationId: approvalId,
            effectClass: "fs.write",
            exactTarget: input.promoteTarget,
            inputDigest: NodeCrypto.createHash("sha256").update(input.promoteContent).digest("hex"),
            principalId: input.caller.principalId,
            mediation: "MEDIATED",
            ...(input.auth?.approvalGrantId !== undefined
              ? { authorizationGrantId: input.auth.approvalGrantId }
              : {}),
          })
          .pipe(Effect.mapError((err) => mapCoreErr("proposeEffect approval check failed", err)));
        approved = proposeRes.decision === "ALLOW";
        if (!approved) {
          denialReason = proposeRes.policyReason ?? `Core decision=${proposeRes.decision}`;
        }
      }

      yield* engine.runtimeCommand({
        sessionId: engineSessionId,
        command: "autonomy",
        args: [
          "gate_approval",
          encodeUnknownJson({ action: "resolve", approval_id: approvalId, approved }),
        ],
      });

      if (!approved) {
        return yield* Effect.fail(new NativeEngineError("core_denied", denialReason));
      }

      yield* assertEpochAndPlanState(false);

      // Mediated final apply write through DeskGate -> CoreBridge -> FsGate.
      const promoteRes = yield* engine.dispatchDirectEngineEffect({
        caller: input.caller,
        effectClass: "fs.write",
        target: input.promoteTarget,
        content: input.promoteContent,
        ...(input.auth !== undefined ? { auth: input.auth } : {}),
      });

      const finalStatus = yield* engine.runtimeCommand({
        sessionId: engineSessionId,
        command: "autonomy",
        args: ["status"],
      });
      recordNativeEngineSessionSnapshot({
        sessionId: engineSessionId,
        autonomy: parseAutonomySummaryFromRuntimeData(finalStatus.data),
      });

      return {
        planSessionId,
        engineSessionId,
        iterationsUsed,
        verificationPassed: true,
        approvalGranted: true,
        verificationReceipt: verifyRes.receipt,
        finalReceipt: promoteRes.receipt,
      } satisfies CoreGatedAutonomousLoopResult;
    },
  );

  return yield* body.pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        planSessionClosed
          ? Effect.void
          : coreBridge
              .closePlanSession({
                projectId: input.caller.projectId,
                sessionId: planSessionId,
                reason: "autonomous loop finished",
              })
              .pipe(Effect.ignore),
      ),
    ),
  );
});
