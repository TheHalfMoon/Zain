// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - process boundary uses node child_process until ProcessHost (C-25).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { CoreBridgeError, type CoreBridgeFailureReason } from "./CoreBridge.ts";
import { encodeFrame, tryDecodeFrames, FrameCodecError } from "./frameCodec.ts";
import {
  resolveZainCorePath,
  ZainCorePathError,
  type ResolveZainCorePathInput,
} from "./resolveZainCorePath.ts";

export type CoreBridgeSessionOptions = ResolveZainCorePathInput & {
  readonly dataRoot: string;
  readonly timeoutMs?: number;
  readonly spawn?: typeof NodeChildProcess.spawn;
  readonly childEnv?: NodeJS.ProcessEnv;
};

export type CoreBridgeSessionState = "stopped" | "starting" | "running" | "restarting";

type PendingRequest = {
  readonly launchId: number;
  readonly requestId: number;
  readonly operation: string;
  readonly resolve: (frame: Record<string, unknown>) => void;
  readonly reject: (error: CoreBridgeError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * C-06: long-lived framed Core process with spawn / health / restart / fail-closed.
 *
 * Holds the SEC-09 data-root lock for the session lifetime via `--data-root`.
 * Effect mediation remains on the JSONL effect-spike path until C-02 effect kinds land.
 */
export class CoreBridgeSession {
  #options: CoreBridgeSessionOptions;
  #state: CoreBridgeSessionState = "stopped";
  #child: NodeChildProcess.ChildProcess | null = null;
  #childExitPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #stdout: Buffer = Buffer.alloc(0);
  #nextRequestId = 1;
  #launchId = 1;
  #pending = new Map<number, PendingRequest>();
  #corePath: string | null = null;
  /** Bumped on each spawn so stale exit handlers cannot poison a restarted child. */
  #generation = 0;

  constructor(options: CoreBridgeSessionOptions) {
    this.#options = options;
  }

  get state(): CoreBridgeSessionState {
    return this.#state;
  }

  get corePath(): string | null {
    return this.#corePath;
  }

  async start(): Promise<void> {
    while (this.#stopPromise !== null) {
      await this.#stopPromise;
    }
    if (this.#state === "running" || this.#state === "starting") {
      return;
    }
    this.#state = "starting";
    try {
      await this.#spawnChild();
      await this.health();
      this.#state = "running";
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.#stopPromise !== null) {
      return this.#stopPromise;
    }
    let settledSynchronously = false;
    const promise = (async () => {
      try {
        this.#rejectAllPending("ipc_disconnected", "CoreBridgeSession stopped");
        const child = this.#child;
        const exitPromise = this.#childExitPromise;
        if (child !== null) {
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
          if (exitPromise !== null) {
            const alreadyExited = child.exitCode !== null || child.signalCode !== null;
            if (alreadyExited) {
              await this.#awaitChildExit(exitPromise, 1_000);
            } else {
              const exitedGracefully = await this.#awaitChildExit(exitPromise, 3_000);
              if (!exitedGracefully) {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // ignore
                }
                await this.#awaitChildExit(exitPromise, 1_000);
              }
            }
          }
        }
      } finally {
        this.#child = null;
        this.#childExitPromise = null;
        this.#stdout = Buffer.alloc(0);
        this.#state = "stopped";
        this.#stopPromise = null;
        settledSynchronously = true;
      }
    })();
    if (!settledSynchronously) {
      this.#stopPromise = promise;
    }
    return promise;
  }

  async #awaitChildExit(exitPromise: Promise<void>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async restart(): Promise<void> {
    this.#state = "restarting";
    await this.stop();
    this.#launchId += 1;
    this.#nextRequestId = 1;
    await this.start();
  }

  async health(): Promise<{ status: "healthy" | "degraded" }> {
    const frame = await this.#request("health", {});
    const status =
      isRecord(frame.payload) && frame.payload.status === "degraded"
        ? "degraded"
        : isRecord(frame.payload) && frame.payload.status === "healthy"
          ? "healthy"
          : null;
    if (status === null) {
      throw new CoreBridgeError("malformed_response", "Health response missing status");
    }
    return { status };
  }

  async version(): Promise<{
    coreVersion: string;
    buildId: string;
    fencingEpoch?: number;
  }> {
    const frame = await this.#request("version", {});
    if (!isRecord(frame.payload)) {
      throw new CoreBridgeError("malformed_response", "Version response missing payload");
    }
    const coreVersion =
      typeof frame.payload.core_version === "string" ? frame.payload.core_version : null;
    const buildId = typeof frame.payload.build_id === "string" ? frame.payload.build_id : null;
    if (coreVersion === null || buildId === null) {
      throw new CoreBridgeError("malformed_response", "Version response missing identity fields");
    }
    return {
      coreVersion,
      buildId,
      ...(typeof frame.payload.fencing_epoch === "number"
        ? { fencingEpoch: frame.payload.fencing_epoch }
        : {}),
    };
  }

  async #spawnChild(): Promise<void> {
    let corePath: string;
    try {
      corePath = resolveZainCorePath(this.#options);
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

    this.#corePath = corePath;
    const spawn = this.#options.spawn ?? NodeChildProcess.spawn;
    const childEnv = this.#options.childEnv ?? this.#options.env;
    let child: NodeChildProcess.ChildProcess;
    try {
      child = spawn(corePath, ["--data-root", this.#options.dataRoot], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv,
      });
    } catch (error) {
      throw new CoreBridgeError("spawn_failed", `failed to spawn zain-core at ${corePath}`, error);
    }

    child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits while stdin write/end is in flight; child exit/error handlers report failure.
    });

    this.#generation += 1;
    const generation = this.#generation;
    this.#child = child;
    this.#stdout = Buffer.alloc(0);

    let settledExit = false;
    let exitFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = () => {
        if (!settledExit) {
          settledExit = true;
          if (exitFallbackTimer !== undefined) {
            clearTimeout(exitFallbackTimer);
            exitFallbackTimer = undefined;
          }
          resolve();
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
    this.#childExitPromise = exitPromise;

    child.on("error", (error) => {
      if (generation !== this.#generation || this.#child !== child) {
        return;
      }
      this.#rejectAllPending("spawn_failed", `zain-core process error: ${error.message}`, error);
      this.#child = null;
      if (this.#stopPromise === null) {
        this.#state = "stopped";
      }
    });
    child.on("exit", (code, signal) => {
      if (generation !== this.#generation || this.#child !== child) {
        return;
      }
      this.#rejectAllPending(
        "ipc_disconnected",
        `zain-core exited (code=${code}, signal=${signal})`,
      );
      this.#child = null;
      if (this.#stopPromise === null && (this.#state === "running" || this.#state === "starting")) {
        this.#state = "stopped";
      }
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (generation !== this.#generation || this.#child !== child) {
        return;
      }
      this.#onStdout(chunk);
    });
  }

  #onStdout(chunk: Buffer): void {
    this.#stdout = Buffer.concat([this.#stdout, chunk]);
    try {
      const { frames, rest } = tryDecodeFrames(this.#stdout);
      this.#stdout = rest;
      for (const frame of frames) {
        if (!isRecord(frame)) {
          this.#rejectAllPending("malformed_response", "Core frame is not an object");
          continue;
        }
        if (frame.kind === "protocol_error") {
          const code =
            isRecord(frame.payload) && typeof frame.payload.code === "string"
              ? frame.payload.code
              : "unknown";
          const requestId = typeof frame.request_id === "number" ? frame.request_id : undefined;
          const reason: CoreBridgeFailureReason =
            code === "unsupported_protocol"
              ? "unsupported_protocol"
              : code === "unauthorized_principal" || code === "unsupported_operation"
                ? "unauthorized_operation"
                : "malformed_response";
          if (requestId !== undefined && this.#pending.has(requestId)) {
            const pending = this.#pending.get(requestId)!;
            clearTimeout(pending.timer);
            this.#pending.delete(requestId);
            pending.reject(new CoreBridgeError(reason, `zain-core protocol_error: ${code}`));
          } else {
            this.#rejectAllPending(reason, `zain-core protocol_error: ${code}`);
          }
          continue;
        }
        if (frame.kind !== "response" || typeof frame.request_id !== "number") {
          continue;
        }
        const pending = this.#pending.get(frame.request_id);
        if (!pending) {
          continue;
        }
        clearTimeout(pending.timer);
        this.#pending.delete(frame.request_id);
        if (frame.launch_id !== pending.launchId) {
          pending.reject(
            new CoreBridgeError(
              "malformed_response",
              `launch_id mismatch (expected ${pending.launchId}, got ${String(frame.launch_id)})`,
            ),
          );
          continue;
        }
        if (frame.operation !== pending.operation) {
          pending.reject(
            new CoreBridgeError(
              "unexpected_response",
              `expected ${pending.operation}, got ${String(frame.operation)}`,
            ),
          );
          continue;
        }
        pending.resolve(frame);
      }
    } catch (error) {
      if (error instanceof FrameCodecError) {
        this.#rejectAllPending("malformed_response", error.message, error);
        return;
      }
      this.#rejectAllPending("malformed_response", "failed to decode Core frame", error);
    }
  }

  #request(operation: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.#child;
    if (!child?.stdin) {
      return Promise.reject(
        new CoreBridgeError("ipc_disconnected", "CoreBridgeSession has no live Core process"),
      );
    }
    const requestId = this.#nextRequestId;
    this.#nextRequestId += 1;
    const launchId = this.#launchId;
    const timeoutMs = this.#options.timeoutMs ?? 5_000;
    const request = {
      protocol_version: 1,
      kind: "request",
      principal: "desktop_host",
      launch_id: launchId,
      request_id: requestId,
      operation,
      payload,
    };

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(
          new CoreBridgeError(
            "timeout",
            `CoreBridgeSession ${operation} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.#pending.set(requestId, {
        launchId,
        requestId,
        operation,
        resolve,
        reject,
        timer,
      });
      try {
        child.stdin!.write(encodeFrame(request));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(requestId);
        reject(
          new CoreBridgeError("ipc_disconnected", "failed to write request to zain-core", error),
        );
      }
    });
  }

  #rejectAllPending(reason: CoreBridgeFailureReason, message: string, cause?: unknown): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new CoreBridgeError(reason, message, cause));
      this.#pending.delete(id);
    }
  }
}
