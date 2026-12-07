import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("registers checkpoint quarantine list and restore RPCs", () => {
    const list = WsRpcGroup.requests.get(WS_METHODS.vcsListCheckpointQuarantines);
    const restore = WsRpcGroup.requests.get(WS_METHODS.vcsRestoreCheckpointQuarantineEntry);
    if (list === undefined) throw new Error("vcs.listCheckpointQuarantines is not registered");
    if (restore === undefined) {
      throw new Error("vcs.restoreCheckpointQuarantineEntry is not registered");
    }

    const decodeList = Schema.decodeUnknownExit(list.payloadSchema);
    const decodeRestore = Schema.decodeUnknownExit(restore.payloadSchema);

    expect(Exit.isSuccess(decodeList({ cwd: "D:\\repo" }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeRestore({
          cwd: "D:\\repo",
          quarantineDirectory: "D:\\repo\\.git\\zain-checkpoint-quarantine\\stamp",
          relativePath: "keep-me.txt",
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeList({}))).toBe(true);
    expect(Exit.isFailure(decodeRestore({ cwd: "D:\\repo" }))).toBe(true);
  });

  it("registers Z-11 modelGateway.listRoutes RPC", () => {
    const list = WsRpcGroup.requests.get(WS_METHODS.modelGatewayListRoutes);
    if (list === undefined) throw new Error("modelGateway.listRoutes is not registered");

    const decode = Schema.decodeUnknownExit(list.payloadSchema);
    expect(Exit.isSuccess(decode({}))).toBe(true);
  });

  it("registers Z-11 modelGateway.probeRoute RPC", () => {
    const probe = WsRpcGroup.requests.get(WS_METHODS.modelGatewayProbeRoute);
    if (probe === undefined) throw new Error("modelGateway.probeRoute is not registered");

    const decode = Schema.decodeUnknownExit(probe.payloadSchema);
    expect(Exit.isSuccess(decode({ routeId: "local:openai-compatible:default" }))).toBe(true);
    expect(Exit.isFailure(decode({}))).toBe(true);
  });

  it("registers Z-31 checkpoint selection reject RPC", () => {
    const reject = WsRpcGroup.requests.get(WS_METHODS.vcsRejectCheckpointSelection);
    if (reject === undefined) throw new Error("vcs.rejectCheckpointSelection is not registered");

    const decode = Schema.decodeUnknownExit(reject.payloadSchema);
    expect(
      Exit.isSuccess(
        decode({
          cwd: "D:\\repo",
          relativePath: "src/a.ts",
          checkpointRef: "refs/zain/checkpoints/demo/turn/0",
          selection: { kind: "file" },
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          cwd: "D:\\repo",
          relativePath: "src/a.ts",
          checkpointRef: "refs/zain/checkpoints/demo/turn/0",
          selection: { kind: "hunkIndex", hunkIndex: 0 },
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decode({ cwd: "D:\\repo" }))).toBe(true);
  });

  it("registers Wave J-5 nativeEngine.inspect RPC", () => {
    const inspect = WsRpcGroup.requests.get(WS_METHODS.nativeEngineInspect);
    if (inspect === undefined) throw new Error("nativeEngine.inspect is not registered");

    const decodePayload = Schema.decodeUnknownExit(inspect.payloadSchema);
    const decodeResult = Schema.decodeUnknownExit(inspect.successSchema);
    expect(Exit.isSuccess(decodePayload({}))).toBe(true);
    expect(Exit.isSuccess(decodePayload({ sessionId: "zain-sess-0001" }))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeResult({
          engineBinaryFound: true,
          daemonRunning: false,
          coreMediationEnforced: true,
          fencingEpoch: 1,
          activeSessionCount: 0,
          sessions: [],
          swarmPlanVersion: 0,
          swarmNodes: [],
          updatedAtMs: 0,
        }),
      ),
    ).toBe(true);
  });
});
