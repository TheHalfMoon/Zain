import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "@effect/vitest";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import { CoreBridgeError } from "./CoreBridge.ts";
import { afterCodexApprovalDecision } from "./codexCoreMediation.ts";
import { recordAcpFsWriteThroughCore } from "./recordAcpFsWriteThroughCore.ts";

const debugCorePath = "D:\\zain-build\\cargo-target\\debug\\zain-core.exe";
const hostPlatform = HostProcess.Platform.defaultValue();

const withHostProcess = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    HostProcess.Environment | HostProcess.Platform | HostProcess.HomeDirectory
  >,
  env: Record<string, string | undefined>,
  homeDir: string,
): Effect.Effect<A, E> =>
  effect.pipe(
    Effect.provideService(HostProcess.Environment, env),
    Effect.provideService(HostProcess.Platform, hostPlatform),
    Effect.provideService(HostProcess.HomeDirectory, homeDir),
  );

describe("coreBridge/coreMediationHooks", () => {
  it.live(
    "afterCodexApprovalDecision soft-skips when Core is missing and ZAIN_REQUIRE_CORE_MEDIATION is unset",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-codex-soft-"));
        try {
          const missingCore = NodePath.join(tmpRoot, "missing-zain-core.exe");
          const exit = yield* Effect.exit(
            withHostProcess(
              afterCodexApprovalDecision({
                logicalOperationId: "codex-approval-soft-skip",
                command: ["echo", "ok"],
                approved: true,
              }),
              {
                ZAIN_CORE_PATH: missingCore,
                ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "data-root"),
                ZAIN_CORE_MEDIATION_SPIKE: "1",
              },
              tmpRoot,
            ),
          );
          expect(Exit.isSuccess(exit)).toBe(true);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "afterCodexApprovalDecision dies with CoreBridgeError when Core is missing and ZAIN_REQUIRE_CORE_MEDIATION=1",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-codex-fail-"));
        try {
          const missingCore = NodePath.join(tmpRoot, "missing-zain-core.exe");
          const exit = yield* Effect.exit(
            withHostProcess(
              afterCodexApprovalDecision({
                logicalOperationId: "codex-approval-fail-closed",
                command: ["rm", "-rf", "/tmp/example"],
                approved: false,
              }),
              {
                ZAIN_CORE_PATH: missingCore,
                ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "data-root"),
                ZAIN_REQUIRE_CORE_MEDIATION: "1",
              },
              tmpRoot,
            ),
          );
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(true);
            const defect = Cause.squash(exit.cause);
            expect(defect).toBeInstanceOf(CoreBridgeError);
          }
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live("afterCodexApprovalDecision records an approval receipt when Core is present", () =>
    Effect.gen(function* () {
      if (!NodeFS.existsSync(debugCorePath)) {
        return;
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-codex-live-"));
      try {
        const dataRoot = NodePath.join(tmpRoot, "data-root");
        const receiptsRoot = NodePath.join(tmpRoot, "receipts");
        const exit = yield* Effect.exit(
          withHostProcess(
            afterCodexApprovalDecision({
              logicalOperationId: "codex-approval-live-receipt",
              command: ["git", "status"],
              approved: true,
            }),
            {
              ZAIN_CORE_PATH: debugCorePath,
              ZAIN_CORE_DATA_ROOT: dataRoot,
              ZAIN_CORE_EFFECT_ROOT: receiptsRoot,
              ZAIN_REQUIRE_CORE_MEDIATION: "1",
            },
            tmpRoot,
          ),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        const receiptsFile = NodePath.join(receiptsRoot, "effect_receipts.jsonl");
        expect(NodeFS.existsSync(receiptsFile)).toBe(true);
        const contents = NodeFS.readFileSync(receiptsFile, "utf8");
        expect(contents).toContain("codex-approval-live-receipt");
        expect(contents).toContain('"decision":"ALLOW"');
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
  );

  it.live("afterCodexApprovalDecision records a genuine DENY receipt when approved is false", () =>
    Effect.gen(function* () {
      if (!NodeFS.existsSync(debugCorePath)) {
        return;
      }
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-codex-deny-live-"));
      try {
        const dataRoot = NodePath.join(tmpRoot, "data-root");
        const receiptsRoot = NodePath.join(tmpRoot, "receipts");
        const exit = yield* Effect.exit(
          withHostProcess(
            afterCodexApprovalDecision({
              logicalOperationId: "codex-approval-deny-live-receipt",
              command: ["git", "reset", "--hard"],
              approved: false,
            }),
            {
              ZAIN_CORE_PATH: debugCorePath,
              ZAIN_CORE_DATA_ROOT: dataRoot,
              ZAIN_CORE_EFFECT_ROOT: receiptsRoot,
              ZAIN_REQUIRE_CORE_MEDIATION: "1",
            },
            tmpRoot,
          ),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        const receiptsFile = NodePath.join(receiptsRoot, "effect_receipts.jsonl");
        expect(NodeFS.existsSync(receiptsFile)).toBe(true);
        const contents = NodeFS.readFileSync(receiptsFile, "utf8");
        expect(contents).toContain("codex-approval-deny-live-receipt");
        expect(contents).toContain('"decision":"DENY"');
        expect(contents).not.toContain('"decision":"ALLOW"');
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "afterCodexApprovalDecision stays inactive and writes no receipts without ZAIN_CORE_MEDIATION_SPIKE or REQUIRE flags",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-codex-off-"));
        try {
          const dummyCore = NodePath.join(tmpRoot, "dummy-core.exe");
          NodeFS.writeFileSync(dummyCore, "dummy", "utf8");
          const dataRoot = NodePath.join(tmpRoot, "data-root");
          const receiptsRoot = NodePath.join(tmpRoot, "receipts");
          const dummyExit = yield* Effect.exit(
            withHostProcess(
              afterCodexApprovalDecision({
                logicalOperationId: "codex-approval-default-off-dummy",
                command: ["git", "status"],
                approved: true,
              }),
              {
                ZAIN_CORE_PATH: dummyCore,
                ZAIN_CORE_DATA_ROOT: dataRoot,
                ZAIN_CORE_EFFECT_ROOT: receiptsRoot,
              },
              tmpRoot,
            ),
          );
          expect(Exit.isSuccess(dummyExit)).toBe(true);
          expect(NodeFS.existsSync(receiptsRoot)).toBe(false);

          if (!NodeFS.existsSync(debugCorePath)) {
            return;
          }
          const exit = yield* Effect.exit(
            withHostProcess(
              afterCodexApprovalDecision({
                logicalOperationId: "codex-approval-default-off",
                command: ["git", "status"],
                approved: true,
              }),
              {
                ZAIN_CORE_PATH: debugCorePath,
                ZAIN_CORE_DATA_ROOT: dataRoot,
                ZAIN_CORE_EFFECT_ROOT: receiptsRoot,
              },
              tmpRoot,
            ),
          );
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(NodeFS.existsSync(receiptsRoot)).toBe(false);
          expect(NodeFS.existsSync(NodePath.join(receiptsRoot, "effect_receipts.jsonl"))).toBe(
            false,
          );
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "afterCodexApprovalDecision opts in via ZAIN_CORE_MEDIATION_SPIKE=1 without REQUIRE and writes receipt when Core is present",
    () =>
      Effect.gen(function* () {
        if (!NodeFS.existsSync(debugCorePath)) {
          return;
        }
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-codex-spike-"));
        try {
          const dataRoot = NodePath.join(tmpRoot, "data-root");
          const receiptsRoot = NodePath.join(tmpRoot, "receipts");
          const exit = yield* Effect.exit(
            withHostProcess(
              afterCodexApprovalDecision({
                logicalOperationId: "codex-approval-spike-opt-in",
                command: ["git", "status"],
                approved: true,
              }),
              {
                ZAIN_CORE_PATH: debugCorePath,
                ZAIN_CORE_DATA_ROOT: dataRoot,
                ZAIN_CORE_EFFECT_ROOT: receiptsRoot,
                ZAIN_CORE_MEDIATION_SPIKE: "1",
              },
              tmpRoot,
            ),
          );
          expect(Exit.isSuccess(exit)).toBe(true);
          const receiptsFile = NodePath.join(receiptsRoot, "effect_receipts.jsonl");
          expect(NodeFS.existsSync(receiptsFile)).toBe(true);
          const contents = NodeFS.readFileSync(receiptsFile, "utf8");
          expect(contents).toContain("codex-approval-spike-opt-in");
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "recordAcpFsWriteThroughCore soft-skips and executes performWrite when Core is missing and REQUIRE is unset",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-acp-soft-"));
        try {
          const missingCore = NodePath.join(tmpRoot, "missing-zain-core.exe");
          const targetFile = NodePath.join(tmpRoot, "out.txt");
          let wrote = false;
          const result = yield* withHostProcess(
            recordAcpFsWriteThroughCore({
              logicalOperationId: "acp-write-soft-skip",
              exactTarget: targetFile,
              contents: "hello soft skip",
              principal: "antigravity-acp-test",
              performWrite: () =>
                Effect.sync(() => {
                  wrote = true;
                  NodeFS.writeFileSync(targetFile, "hello soft skip", "utf8");
                }),
            }),
            {
              ZAIN_CORE_PATH: missingCore,
              ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "data-root"),
            },
            tmpRoot,
          );
          expect(result).toEqual({ mediated: false });
          expect(wrote).toBe(true);
          expect(NodeFS.readFileSync(targetFile, "utf8")).toBe("hello soft skip");
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "recordAcpFsWriteThroughCore fails with CoreBridgeError and skips performWrite when Core is missing and REQUIRE=1",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-acp-fail-"));
        try {
          const missingCore = NodePath.join(tmpRoot, "missing-zain-core.exe");
          const targetFile = NodePath.join(tmpRoot, "out.txt");
          let wrote = false;
          const exit = yield* Effect.exit(
            withHostProcess(
              recordAcpFsWriteThroughCore({
                logicalOperationId: "acp-write-fail-closed",
                exactTarget: targetFile,
                contents: "should not write",
                principal: "antigravity-acp-test",
                performWrite: () =>
                  Effect.sync(() => {
                    wrote = true;
                    NodeFS.writeFileSync(targetFile, "should not write", "utf8");
                  }),
              }),
              {
                ZAIN_CORE_PATH: missingCore,
                ZAIN_CORE_DATA_ROOT: NodePath.join(tmpRoot, "data-root"),
                ZAIN_REQUIRE_CORE_MEDIATION: "1",
              },
              tmpRoot,
            ),
          );
          expect(wrote).toBe(false);
          expect(NodeFS.existsSync(targetFile)).toBe(false);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const failure = Cause.squash(exit.cause);
            expect(failure).toBeInstanceOf(CoreBridgeError);
            if (failure instanceof CoreBridgeError) {
              expect(failure.reason).toBe("core_missing");
            }
          }
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "recordAcpFsWriteThroughCore mediates, writes receipt, and executes performWrite when Core is present",
    () =>
      Effect.gen(function* () {
        if (!NodeFS.existsSync(debugCorePath)) {
          return;
        }
        const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zain-acp-live-"));
        try {
          const dataRoot = NodePath.join(tmpRoot, "data-root");
          const receiptsRoot = NodePath.join(tmpRoot, "receipts");
          const targetFile = NodePath.join(tmpRoot, "mediated.txt");
          const result = yield* withHostProcess(
            recordAcpFsWriteThroughCore({
              logicalOperationId: "acp-write-live-mediated",
              exactTarget: targetFile,
              contents: "mediated content",
              principal: "antigravity-acp-test",
              receiptsRoot,
              performWrite: () =>
                Effect.sync(() => {
                  NodeFS.writeFileSync(targetFile, "mediated content", "utf8");
                }),
            }),
            {
              ZAIN_CORE_PATH: debugCorePath,
              ZAIN_CORE_DATA_ROOT: dataRoot,
              ZAIN_REQUIRE_CORE_MEDIATION: "1",
            },
            tmpRoot,
          );
          expect(result).toEqual({ mediated: true });
          expect(NodeFS.readFileSync(targetFile, "utf8")).toBe("mediated content");
          const receiptsFile = NodePath.join(receiptsRoot, "effect_receipts.jsonl");
          expect(NodeFS.existsSync(receiptsFile)).toBe(true);
          expect(NodeFS.readFileSync(receiptsFile, "utf8")).toContain("acp-write-live-mediated");
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }),
  );
});
