// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - process boundary uses node child_process until ProcessHost (C-25).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { encodeFrame, tryDecodeFrames, FrameCodecError } from "./frameCodec.ts";
import {
  resolveZainCorePath,
  ZainCorePathError,
  type ResolveZainCorePathInput,
} from "./resolveZainCorePath.ts";

export type CoreHealthStatus = "healthy" | "degraded";

export type CoreBridgeHealthResult = {
  readonly status: CoreHealthStatus;
  readonly corePath: string;
  readonly launchId: number;
  readonly requestId: number;
};

export type CoreBridgeFailureReason =
  | "core_missing"
  | "core_not_file"
  | "spawn_failed"
  | "timeout"
  | "ipc_disconnected"
  | "malformed_response"
  | "unsupported_protocol"
  | "unauthorized_operation"
  | "unexpected_response"
  | "stale_epoch"
  | "missing_epoch"
  | "operation_conflict"
  | "invalid_grant"
  | "invalid_dispatch"
  | "policy_denied"
  | "secret_boundary"
  | "ledger_error"
  | "chunk_error"
  | "invalid_input";

export const mapProtocolErrorCodeToReason = (code: string): CoreBridgeFailureReason => {
  switch (code) {
    case "unsupported_protocol":
      return "unsupported_protocol";
    case "malformed_message":
    case "invalid_correlation":
      return "invalid_input";
    case "unauthorized_principal":
    case "unsupported_operation":
      return "unauthorized_operation";
    case "stale_fencing_epoch":
      return "stale_epoch";
    case "missing_fencing_epoch":
      return "missing_epoch";
    case "operation_input_conflict":
      return "operation_conflict";
    case "invalid_grant":
      return "invalid_grant";
    case "invalid_dispatch":
      return "invalid_dispatch";
    case "policy_denied":
      return "policy_denied";
    case "secret_boundary_violation":
      return "secret_boundary";
    case "ledger_error":
      return "ledger_error";
    case "chunk_error":
      return "chunk_error";
    default:
      return "malformed_response";
  }
};

export class CoreBridgeError extends Error {
  readonly reason: CoreBridgeFailureReason;
  override readonly cause?: unknown;

  constructor(reason: CoreBridgeFailureReason, message: string, cause?: unknown) {
    super(message);
    this.name = "CoreBridgeError";
    this.reason = reason;
    this.cause = cause;
  }
}

export type CoreBridgeProbeOptions = ResolveZainCorePathInput & {
  readonly timeoutMs?: number;
  readonly launchId?: number;
  readonly requestId?: number;
  /**
   * When set, spawn `zain-core --data-root <path>` so SEC-09 OS lock + fencing
   * epoch mint apply (C-02). Omit for legacy framed probes without a data root.
   */
  readonly dataRoot?: string;
  /** Injected spawn for tests. */
  readonly spawn?: typeof NodeChildProcess.spawn;
  /** Child env; defaults to the resolver `env` input. */
  readonly childEnv?: NodeJS.ProcessEnv;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * C-01 Inc4 / C-06 precursor: spawn packaged `zain-core`, perform a single
 * protocol-v1 Health handshake, then tear down. Fail-closed on any fault.
 *
 * Does **not** yet mediate S2/S3 effects (protocol effect kinds + adapter wire
 * follow). Packaging presence alone is not authority — this proves runtime IPC.
 */
export const probeCoreHealth = async (
  options: CoreBridgeProbeOptions,
): Promise<CoreBridgeHealthResult> => {
  let corePath: string;
  try {
    corePath = resolveZainCorePath(options);
  } catch (error) {
    if (error instanceof ZainCorePathError) {
      throw new CoreBridgeError(
        error.reason === "not_file" ? "core_not_file" : "core_missing",
        error.message,
        error,
      );
    }
    throw new CoreBridgeError("core_missing", "failed to resolve zain-core path", error);
  }

  // Confirm still a file at probe time (TOCTOU residual documented; fail-closed).
  try {
    if (!NodeFS.statSync(corePath).isFile()) {
      throw new CoreBridgeError("core_not_file", `zain-core is not a file: ${corePath}`);
    }
  } catch (error) {
    if (error instanceof CoreBridgeError) {
      throw error;
    }
    throw new CoreBridgeError(
      "core_missing",
      `zain-core disappeared before spawn: ${corePath}`,
      error,
    );
  }

  const timeoutMs = options.timeoutMs ?? 5_000;
  const launchId = options.launchId ?? 1;
  const requestId = options.requestId ?? 1;
  const spawn = options.spawn ?? NodeChildProcess.spawn;
  const childEnv = options.childEnv ?? options.env;

  const request = {
    protocol_version: 1,
    kind: "request",
    principal: "desktop_host",
    launch_id: launchId,
    request_id: requestId,
    operation: "health",
    payload: {},
  };

  const spawnArgs =
    typeof options.dataRoot === "string" && options.dataRoot.length > 0
      ? ["--data-root", options.dataRoot]
      : [];

  let child: NodeChildProcess.ChildProcess;
  try {
    child = spawn(corePath, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: childEnv,
    });
  } catch (error) {
    throw new CoreBridgeError("spawn_failed", `failed to spawn zain-core at ${corePath}`, error);
  }

  child.stdin?.on("error", () => {
    // Ignore EPIPE when child exits while stdin handshake write/end is in flight.
  });

  return await new Promise<CoreBridgeHealthResult>((resolve, reject) => {
    let settled = false;
    let stdout: Buffer = Buffer.alloc(0);
    let settledExit = false;
    let exitFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((res) => {
      resolveExit = () => {
        if (!settledExit) {
          settledExit = true;
          if (exitFallbackTimer !== undefined) {
            clearTimeout(exitFallbackTimer);
            exitFallbackTimer = undefined;
          }
          res();
        }
      };
    });
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit();
    } else {
      child.once("close", resolveExit);
      child.once("exit", () => {
        exitFallbackTimer = setTimeout(resolveExit, 20);
        exitFallbackTimer.unref();
      });
      child.once("error", resolveExit);
    }
    const awaitExit = (): Promise<void> => {
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        exitPromise,
        new Promise<void>((res) => {
          waitTimer = setTimeout(res, 1_000);
          waitTimer.unref();
        }),
      ]).finally(() => {
        if (waitTimer !== undefined) {
          clearTimeout(waitTimer);
        }
      });
    };

    const fail = (reason: CoreBridgeFailureReason, message: string, cause?: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      void awaitExit().finally(() => {
        reject(new CoreBridgeError(reason, message, cause));
      });
    };
    const succeed = (result: CoreBridgeHealthResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
      void awaitExit().finally(() => {
        resolve(result);
      });
    };

    const timer = setTimeout(() => {
      fail("timeout", `zain-core Health handshake timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.on("error", (error) => {
      fail("spawn_failed", `zain-core process error: ${error.message}`, error);
    });
    child.on("exit", (code, signal) => {
      if (!settled) {
        fail(
          "ipc_disconnected",
          `zain-core exited before Health response (code=${code}, signal=${signal})`,
        );
      }
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = Buffer.concat([stdout, chunk]);
      try {
        const { frames, rest } = tryDecodeFrames(stdout);
        stdout = rest;
        for (const frame of frames) {
          if (!isRecord(frame)) {
            fail("malformed_response", "Health response frame is not an object");
            return;
          }
          if (frame.kind === "protocol_error") {
            const code =
              isRecord(frame.payload) && typeof frame.payload.code === "string"
                ? frame.payload.code
                : "unknown";
            fail(mapProtocolErrorCodeToReason(code), `zain-core protocol_error: ${code}`);
            return;
          }
          if (frame.kind !== "response" || frame.operation !== "health") {
            fail(
              "unexpected_response",
              `expected health response, got kind=${String(frame.kind)} operation=${String(frame.operation)}`,
            );
            return;
          }
          if (frame.protocol_version !== 1 && frame.protocol_version !== 2) {
            fail(
              "unsupported_protocol",
              `unexpected protocol_version ${String(frame.protocol_version)}`,
            );
            return;
          }
          if (frame.launch_id !== launchId || frame.request_id !== requestId) {
            fail(
              "malformed_response",
              `Health response correlation mismatch (launch_id=${String(frame.launch_id)}, request_id=${String(frame.request_id)})`,
            );
            return;
          }
          const status =
            isRecord(frame.payload) && frame.payload.status === "degraded"
              ? "degraded"
              : isRecord(frame.payload) && frame.payload.status === "healthy"
                ? "healthy"
                : null;
          if (status === null) {
            fail("malformed_response", "Health response missing status");
            return;
          }
          succeed({ status, corePath, launchId, requestId });
          return;
        }
      } catch (error) {
        if (error instanceof FrameCodecError) {
          fail("malformed_response", error.message, error);
          return;
        }
        fail("malformed_response", "failed to decode Core frame", error);
      }
    });

    try {
      const ok = child.stdin?.write(encodeFrame(request));
      if (ok === false) {
        child.stdin?.once("drain", () => {
          // frame already queued
        });
      }
    } catch (error) {
      fail("ipc_disconnected", "failed to write Health request to zain-core stdin", error);
    }
  });
};

/**
 * Fail-closed gate helper for product paths that require a live Core.
 * Returns the health result or throws `CoreBridgeError`.
 */
export const requireCoreHealthy = async (
  options: CoreBridgeProbeOptions,
): Promise<CoreBridgeHealthResult> => {
  const result = await probeCoreHealth(options);
  if (result.status !== "healthy" && result.status !== "degraded") {
    throw new CoreBridgeError("unexpected_response", "Core health status not recognized");
  }
  return result;
};
