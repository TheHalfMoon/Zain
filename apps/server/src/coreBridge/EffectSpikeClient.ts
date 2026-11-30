// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - process boundary uses node child_process until ProcessHost (C-25).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  resolveZainCorePath,
  ZainCorePathError,
  type ResolveZainCorePathInput,
} from "./resolveZainCorePath.ts";
import { CoreBridgeError } from "./CoreBridge.ts";

export type EffectSpikeClientOptions = ResolveZainCorePathInput & {
  readonly receiptsRoot: string;
  readonly timeoutMs?: number;
  readonly spawn?: typeof NodeChildProcess.spawn;
  readonly childEnv?: NodeJS.ProcessEnv;
};

export type EffectSpikeCommand = Record<string, unknown> & {
  readonly op: string;
};

export type EffectSpikeResponse = {
  readonly ok: boolean;
  readonly error?: string;
  readonly [key: string]: unknown;
};

/**
 * Persistent JSONL client for `zain-core --effect-spike <root>`.
 * Fail-closed: missing binary, spawn failure, timeout, or `ok:false` throw.
 */
export class EffectSpikeClient {
  readonly #corePath: string;
  readonly #receiptsRoot: string;
  readonly #timeoutMs: number;
  readonly #child: NodeChildProcess.ChildProcess;
  readonly #rl: NodeReadline.Interface;
  readonly #exitPromise: Promise<void>;
  #closePromise: Promise<void> | undefined;
  #queue: Array<{
    resolve: (value: EffectSpikeResponse) => void;
    reject: (error: unknown) => void;
    timer: NodeJS.Timeout;
  }> = [];
  #closed = false;

  private constructor(
    corePath: string,
    receiptsRoot: string,
    timeoutMs: number,
    child: NodeChildProcess.ChildProcess,
    rl: NodeReadline.Interface,
  ) {
    this.#corePath = corePath;
    this.#receiptsRoot = receiptsRoot;
    this.#timeoutMs = timeoutMs;
    this.#child = child;
    this.#rl = rl;
    this.#child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits while stdin write/end is in flight; child exit/error handlers reject queue.
    });
    this.#exitPromise = new Promise<void>((resolve) => {
      let settled = false;
      let exitFallbackTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (exitFallbackTimer !== undefined) {
          clearTimeout(exitFallbackTimer);
          exitFallbackTimer = undefined;
        }
        resolve();
      };
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      child.once("close", finish);
      child.once("error", finish);
      child.once("exit", () => {
        exitFallbackTimer = setTimeout(finish, 20);
        exitFallbackTimer.unref?.();
      });
    });
    this.#rl.on("line", (line) => {
      const pending = this.#queue.shift();
      if (pending === undefined) {
        return;
      }
      clearTimeout(pending.timer);
      try {
        const parsed = JSON.parse(line) as EffectSpikeResponse;
        if (!parsed.ok) {
          pending.reject(
            new CoreBridgeError(
              "unauthorized_operation",
              `effect-spike refused: ${parsed.error ?? "unknown"}`,
            ),
          );
          return;
        }
        pending.resolve(parsed);
      } catch (error) {
        pending.reject(
          new CoreBridgeError("malformed_response", "effect-spike returned non-JSON line", error),
        );
      }
    });
    this.#child.on("exit", (code, signal) => {
      this.#closed = true;
      while (this.#queue.length > 0) {
        const pending = this.#queue.shift();
        if (pending === undefined) {
          break;
        }
        clearTimeout(pending.timer);
        pending.reject(
          new CoreBridgeError(
            "ipc_disconnected",
            `effect-spike exited (code=${code}, signal=${signal})`,
          ),
        );
      }
    });
    this.#child.on("error", (error) => {
      this.#closed = true;
      while (this.#queue.length > 0) {
        const pending = this.#queue.shift();
        if (pending === undefined) {
          break;
        }
        clearTimeout(pending.timer);
        pending.reject(
          new CoreBridgeError(
            "spawn_failed",
            `effect-spike process error: ${error.message}`,
            error,
          ),
        );
      }
    });
  }

  static async open(options: EffectSpikeClientOptions): Promise<EffectSpikeClient> {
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
      throw new CoreBridgeError(
        "core_missing",
        "failed to resolve zain-core for effect-spike",
        error,
      );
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
        `zain-core disappeared before effect-spike spawn: ${corePath}`,
        error,
      );
    }
    NodeFS.mkdirSync(options.receiptsRoot, { recursive: true });
    const spawn = options.spawn ?? NodeChildProcess.spawn;
    const child = spawn(corePath, ["--effect-spike", options.receiptsRoot], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: options.childEnv ?? options.env,
    });
    if (child.stdout === null || child.stdin === null) {
      try {
        child.kill();
      } catch {
        // ignore
      }
      throw new CoreBridgeError("spawn_failed", "effect-spike stdio pipes unavailable");
    }
    const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const client = new EffectSpikeClient(
      corePath,
      options.receiptsRoot,
      options.timeoutMs ?? 8_000,
      child,
      rl,
    );
    try {
      await client.request({ op: "ping" });
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  get corePath(): string {
    return this.#corePath;
  }

  get receiptsRoot(): string {
    return this.#receiptsRoot;
  }

  get receiptsPath(): string {
    return NodePath.join(this.#receiptsRoot, "effect_receipts.jsonl");
  }

  request(command: EffectSpikeCommand): Promise<EffectSpikeResponse> {
    if (this.#closed) {
      return Promise.reject(
        new CoreBridgeError("ipc_disconnected", "effect-spike client is closed"),
      );
    }
    return new Promise<EffectSpikeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#queue.findIndex((entry) => entry.timer === timer);
        if (index >= 0) {
          this.#queue.splice(index, 1);
        }
        reject(
          new CoreBridgeError(
            "timeout",
            `effect-spike op=${command.op} timed out after ${this.#timeoutMs}ms`,
          ),
        );
      }, this.#timeoutMs);
      this.#queue.push({ resolve, reject, timer });
      try {
        this.#child.stdin?.write(`${JSON.stringify(command)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.#queue.pop();
        reject(
          new CoreBridgeError("ipc_disconnected", "failed to write effect-spike command", error),
        );
      }
    });
  }

  async proposeAcpFsWrite(input: {
    readonly logicalOperationId: string;
    readonly exactTarget: string;
    readonly inputDigest: string;
    readonly principal: string;
  }): Promise<EffectSpikeResponse> {
    return await this.request({
      op: "propose_acp_fs_write",
      logical_operation_id: input.logicalOperationId,
      exact_target: input.exactTarget,
      input_digest: input.inputDigest,
      principal: input.principal,
    });
  }

  async proposeCodexExecApproval(input: {
    readonly logicalOperationId: string;
    readonly exactTarget: string;
    readonly inputDigest: string;
    readonly principal: string;
    readonly approved?: boolean;
  }): Promise<EffectSpikeResponse> {
    return await this.request({
      op: "propose_codex_exec_approval",
      logical_operation_id: input.logicalOperationId,
      exact_target: input.exactTarget,
      input_digest: input.inputDigest,
      principal: input.principal,
      ...(input.approved !== undefined ? { approved: input.approved } : {}),
    });
  }

  async dispatch(input: {
    readonly grantId: string;
    readonly executionIdentity: string;
  }): Promise<EffectSpikeResponse> {
    return await this.request({
      op: "dispatch",
      grant_id: input.grantId,
      execution_identity: input.executionIdentity,
    });
  }

  async report(input: {
    readonly dispatchId: string;
    readonly outcome: string;
    readonly postconditionDigest?: string;
  }): Promise<EffectSpikeResponse> {
    return await this.request({
      op: "report",
      dispatch_id: input.dispatchId,
      outcome: input.outcome,
      ...(input.postconditionDigest !== undefined
        ? { postcondition_digest: input.postconditionDigest }
        : {}),
    });
  }

  async reconcileAfterProcessLoss(): Promise<EffectSpikeResponse> {
    return await this.request({ op: "reconcile_after_process_loss" });
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) {
      return this.#closePromise;
    }
    this.#closed = true;
    while (this.#queue.length > 0) {
      const pending = this.#queue.shift();
      if (pending === undefined) {
        break;
      }
      clearTimeout(pending.timer);
      pending.reject(new CoreBridgeError("ipc_disconnected", "effect-spike client closed"));
    }
    this.#closePromise = (async () => {
      try {
        this.#rl.close();
      } catch {
        // ignore
      }
      try {
        this.#child.stdin?.end();
      } catch {
        // ignore
      }
      const exitedGracefully = await this.#awaitExitWithTimeout(3000);
      if (exitedGracefully) {
        return;
      }
      try {
        this.#child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await this.#awaitExitWithTimeout(1000);
    })();
    return this.#closePromise;
  }

  async #awaitExitWithTimeout(timeoutMs: number): Promise<boolean> {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      await this.#exitPromise;
      return true;
    }
    let timer: NodeJS.Timeout | undefined;
    const exited = await Promise.race([
      this.#exitPromise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    return exited;
  }
}
