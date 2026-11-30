import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "@effect/vitest";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import { CoreBridgeError } from "./CoreBridge.ts";
import { CoreBridgeService } from "./CoreBridgeService.ts";

const debugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";
const hostPlatform = HostProcess.Platform.defaultValue();

const provideHost = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  env: Record<string, string | undefined>,
  homeDir: string,
) =>
  effect.pipe(
    Effect.provideService(HostProcess.Environment, env),
    Effect.provideService(HostProcess.Platform, hostPlatform),
    Effect.provideService(HostProcess.HomeDirectory, homeDir),
  );

describe("coreBridge/CoreBridgeService", () => {
  it.live("boots gracefully unavailable when binary is missing and mediation is optional", () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-svc-opt-"));
      try {
        const result = yield* provideHost(
          Effect.gen(function* () {
            const bridge = yield* CoreBridgeService;
            const available = yield* bridge.isAvailable;
            const ready = yield* bridge.ensureStartupReady;
            const proposeExit = yield* Effect.exit(
              bridge.proposeEffect({
                projectId: "proj-opt",
                logicalOperationId: "op-opt-1",
                effectClass: "fs.read",
                exactTarget: "README.md",
                inputDigest: "a".repeat(64),
              }),
            );
            return { available, ready, proposeExit };
          }).pipe(Effect.provide(CoreBridgeService.layer)),
          {
            ZAIN_CORE_PATH: NodePath.join(tmpRoot, "missing-zain-core.exe"),
            ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "data-root"),
          },
          tmpRoot,
        );
        expect(result.available).toBe(false);
        expect(result.ready).toEqual({
          available: false,
          fencingEpoch: null,
          reconciledCount: 0,
        });
        expect(Exit.isFailure(result.proposeExit)).toBe(true);
        if (Exit.isFailure(result.proposeExit)) {
          expect(Cause.squash(result.proposeExit.cause)).toBeInstanceOf(CoreBridgeError);
        }
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
  );

  it.live("fails closed on startup when ZAIN_REQUIRE_CORE_MEDIATION=1 and binary is missing", () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-svc-req-"));
      try {
        const exit = yield* provideHost(
          Effect.exit(
            Effect.gen(function* () {
              yield* CoreBridgeService;
            }).pipe(Effect.provide(CoreBridgeService.layer)),
          ),
          {
            ZAIN_CORE_PATH: NodePath.join(tmpRoot, "missing-zain-core.exe"),
            ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "data-root"),
            ZAIN_REQUIRE_CORE_MEDIATION: "1",
          },
          tmpRoot,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const err = Cause.squash(exit.cause);
          expect(err).toBeInstanceOf(CoreBridgeError);
          if (err instanceof CoreBridgeError) {
            expect(err.reason).toBe("core_missing");
          }
        }
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "W1: crash mid-dispatch fails closed while dead, restarts with higher epoch, reconciles open dispatch to UNKNOWN, and resumes",
    () =>
      Effect.gen(function* () {
        if (!NodeFS.existsSync(debugCorePath)) {
          return;
        }
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-core-svc-w1-"));
        const dataRoot = NodePath.join(tmpRoot, "data-root");
        try {
          const outcome = yield* provideHost(
            Effect.gen(function* () {
              const bridge = yield* CoreBridgeService;
              const epochBefore = yield* bridge.fencingEpoch;
              const ready = yield* bridge.ensureStartupReady;

              yield* bridge.setProjectPolicy({
                projectId: "proj-w1",
                mode: "auto",
              });
              const proposed = yield* bridge.proposeEffect({
                projectId: "proj-w1",
                logicalOperationId: "op-w1-crash",
                effectClass: "acp.fs.write",
                exactTarget: "src/w1.ts",
                inputDigest: "1".repeat(64),
              });
              expect(proposed.decision).toBe("ALLOW");

              const dispatched = yield* bridge.dispatchEffect({
                projectId: "proj-w1",
                grantId: proposed.grantId,
                executionIdentity: "exec-w1-crash",
              });

              // Abruptly terminate live zain-core child process mid-dispatch.
              yield* bridge.killChildForTesting;

              // Gated effect call must fail closed while Core is dead (wait briefly until process exit closes pipe).
              const deadExit = yield* Effect.exit(
                bridge.proposeEffect({
                  projectId: "proj-w1",
                  logicalOperationId: "op-while-dead",
                  effectClass: "fs.read",
                  exactTarget: "README.md",
                  inputDigest: "2".repeat(64),
                }),
              );
              expect(Exit.isFailure(deadExit)).toBe(true);

              // Restart Core + reconcile in-flight dispatch to UNKNOWN + verify ledger hash chain.
              const recovered = yield* bridge.restartAndReconcile;
              const verifyAfterRecovery = yield* bridge.verifyLedger;
              const exported = yield* bridge.exportLedgerJsonl("proj-w1");

              // Resume fresh operations after recovery.
              const nextPropose = yield* bridge.proposeEffect({
                projectId: "proj-w1",
                logicalOperationId: "op-after-w1",
                effectClass: "acp.fs.write",
                exactTarget: "src/resumed.ts",
                inputDigest: "3".repeat(64),
              });
              const nextDispatch = yield* bridge.dispatchEffect({
                projectId: "proj-w1",
                grantId: nextPropose.grantId,
                executionIdentity: "exec-w1-resumed",
              });
              const nextReport = yield* bridge.reportEffect({
                projectId: "proj-w1",
                dispatchId: nextDispatch.dispatchId,
                outcome: "APPLIED",
                postconditionDigest: "3".repeat(64),
              });

              return {
                epochBefore,
                ready,
                dispatched,
                recovered,
                verifyAfterRecovery,
                exported,
                nextReport,
              };
            }).pipe(Effect.provide(CoreBridgeService.layer)),
            {
              ZAIN_CORE_PATH: debugCorePath,
              ZAIN_CORE_DATA_ROOT: dataRoot,
              ZAIN_REQUIRE_CORE_MEDIATION: "1",
            },
            tmpRoot,
          );

          expect(outcome.ready.available).toBe(true);
          expect(outcome.epochBefore).toBeGreaterThanOrEqual(1);
          expect(outcome.recovered.fencingEpoch).toBeGreaterThan(outcome.epochBefore ?? 0);
          expect(outcome.recovered.reconciledCount).toBe(1);
          expect(outcome.verifyAfterRecovery.valid).toBe(true);
          expect(outcome.exported.jsonl).toContain("op-w1-crash");
          expect(outcome.exported.jsonl).toContain('"outcome":"UNKNOWN"');
          expect(outcome.nextReport.outcome).toBe("APPLIED");
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
