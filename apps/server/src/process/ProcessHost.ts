// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - C-25 ProcessHost owns the exclusive node:child_process boundary for zain-core --process-host.
import * as NodeChildProcess from "node:child_process";
import * as NodeStringDecoder from "node:string_decoder";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { resolveZainCorePath, ZainCorePathError } from "../coreBridge/resolveZainCorePath.ts";

export type ProcessHostFailureReason =
  | "core_missing"
  | "escape_channel_rejected"
  | "spawn_failed"
  | "ipc_disconnected"
  | "timeout"
  | "rpc_error";

export class ProcessHostError extends Error {
  readonly reason: ProcessHostFailureReason;
  readonly code: string;
  override readonly cause?: unknown;

  constructor(reason: ProcessHostFailureReason, code: string, message: string, cause?: unknown) {
    super(message);
    this.name = "ProcessHostError";
    this.reason = reason;
    this.code = code;
    this.cause = cause;
  }
}

export type ProcessIdentity = {
  readonly pid: number;
  readonly creationTime100ns: string;
};

export type QuiescenceResult =
  | { readonly status: "terminated" }
  | { readonly status: "running" }
  | { readonly status: "unknown_escape"; readonly reason: string }
  | { readonly status: "unsupported_platform" };

export type SpawnContainedInput = {
  readonly program: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly clearEnv?: boolean;
  readonly conpty?: boolean;
  readonly conptyCols?: number;
  readonly conptyRows?: number;
  readonly streamEvents?: boolean;
  readonly onStdout?: ((chunk: Buffer) => void) | undefined;
  readonly onStderr?: ((chunk: Buffer) => void) | undefined;
};

export type WaitContainedResult = {
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly stdoutEof: boolean;
  readonly stderrEof: boolean;
};

export type ContainedProcessHandle = {
  readonly handleId: number;
  readonly identity: ProcessIdentity;
  readonly writeStdin: (
    data: Buffer | string,
    eof?: boolean,
  ) => Effect.Effect<void, ProcessHostError>;
  readonly drainOutput: Effect.Effect<
    {
      readonly stdout: Buffer;
      readonly stderr: Buffer;
      readonly stdoutEof: boolean;
      readonly stderrEof: boolean;
    },
    ProcessHostError
  >;
  readonly wait: (timeoutMs?: number) => Effect.Effect<WaitContainedResult, ProcessHostError>;
  readonly terminate: Effect.Effect<void, ProcessHostError>;
  readonly close: Effect.Effect<void, ProcessHostError>;
};

export type RunBufferedInput = SpawnContainedInput & {
  readonly stdin?: Buffer | string;
  readonly timeoutMs?: number;
};

export type RunBufferedResult = {
  readonly identity: ProcessIdentity;
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
};

export interface ProcessHostShape {
  readonly classifyEscapeRisk: (
    program: string,
    args?: ReadonlyArray<string>,
  ) => Effect.Effect<string | null, ProcessHostError>;
  readonly spawnContained: (
    input: SpawnContainedInput,
  ) => Effect.Effect<ContainedProcessHandle, ProcessHostError>;
  readonly runBuffered: (
    input: RunBufferedInput,
  ) => Effect.Effect<RunBufferedResult, ProcessHostError>;
  readonly attestQuiescence: (
    identities: ReadonlyArray<ProcessIdentity>,
    escapeFlagged?: boolean,
  ) => Effect.Effect<QuiescenceResult, ProcessHostError>;
  readonly awaitQuiescence: (
    identities: ReadonlyArray<ProcessIdentity>,
    options?: { readonly timeoutMs?: number; readonly escapeFlagged?: boolean },
  ) => Effect.Effect<QuiescenceResult, ProcessHostError>;
  readonly killDaemonForTesting: Effect.Effect<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readString = (
  obj: Record<string, unknown>,
  key: string,
): Effect.Effect<string, ProcessHostError> => {
  const value = obj[key];
  return typeof value === "string"
    ? Effect.succeed(value)
    : Effect.fail(
        new ProcessHostError("rpc_error", "malformed_response", `missing string field '${key}'`),
      );
};

const readNumber = (
  obj: Record<string, unknown>,
  key: string,
): Effect.Effect<number, ProcessHostError> => {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value)
    ? Effect.succeed(value)
    : Effect.fail(
        new ProcessHostError("rpc_error", "malformed_response", `missing number field '${key}'`),
      );
};

const readBoolean = (
  obj: Record<string, unknown>,
  key: string,
): Effect.Effect<boolean, ProcessHostError> => {
  const value = obj[key];
  return typeof value === "boolean"
    ? Effect.succeed(value)
    : Effect.fail(
        new ProcessHostError("rpc_error", "malformed_response", `missing boolean field '${key}'`),
      );
};

const mapRpcFailure = (code: string, message: string): ProcessHostError => {
  if (code === "escape_channel_rejected") {
    return new ProcessHostError("escape_channel_rejected", code, message);
  }
  if (code === "process_creation_failed") {
    return new ProcessHostError("spawn_failed", code, message);
  }
  return new ProcessHostError("rpc_error", code, message);
};

class ProcessHostClient {
  #env: NodeJS.ProcessEnv;
  #platform: NodeJS.Platform;
  #child: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  #stopped = false;
  #stdoutDecoder = new NodeStringDecoder.StringDecoder("utf8");
  #stdoutRemainder = "";
  #nextRequestId = 1;
  #pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (err: ProcessHostError) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  #eventListeners = new Map<
    number,
    {
      onStdout?: ((chunk: Buffer) => void) | undefined;
      onStderr?: ((chunk: Buffer) => void) | undefined;
    }
  >();
  #earlyEvents = new Map<number, Array<{ stream: "stdout" | "stderr"; chunk: Buffer }>>();

  constructor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
    this.#env = env;
    this.#platform = platform;
  }

  registerListeners(
    handleId: number,
    onStdout?: (chunk: Buffer) => void,
    onStderr?: (chunk: Buffer) => void,
  ): void {
    this.#eventListeners.set(handleId, { onStdout, onStderr });
    const queued = this.#earlyEvents.get(handleId);
    if (queued) {
      this.#earlyEvents.delete(handleId);
      for (const item of queued) {
        if (item.stream === "stdout") onStdout?.(item.chunk);
        else onStderr?.(item.chunk);
      }
    }
  }

  unregisterListeners(handleId: number): void {
    this.#eventListeners.delete(handleId);
    this.#earlyEvents.delete(handleId);
  }

  #failAll(err: ProcessHostError): void {
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.#pending.clear();
    this.#eventListeners.clear();
    this.#earlyEvents.clear();
  }

  #ensureStarted(): NodeChildProcess.ChildProcessWithoutNullStreams {
    if (this.#child && !this.#child.killed && this.#child.exitCode === null) {
      return this.#child;
    }
    let corePath: string;
    try {
      corePath = resolveZainCorePath({ env: this.#env, platform: this.#platform });
    } catch (cause) {
      const code = cause instanceof ZainCorePathError ? `core_${cause.reason}` : "core_missing";
      throw new ProcessHostError(
        "core_missing",
        code,
        cause instanceof Error ? cause.message : String(cause),
        cause,
      );
    }

    const child = NodeChildProcess.spawn(
      corePath,
      ["--process-host", "--parent-pid", String(process.pid)],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.#child = child;
    this.#stdoutDecoder = new NodeStringDecoder.StringDecoder("utf8");
    this.#stdoutRemainder = "";

    child.stdin.on("error", () => {});

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.#child !== child) {
        return;
      }
      this.#stdoutRemainder += this.#stdoutDecoder.write(chunk);
      while (true) {
        const nl = this.#stdoutRemainder.indexOf("\n");
        if (nl < 0) {
          break;
        }
        const line = this.#stdoutRemainder.slice(0, nl).trim();
        this.#stdoutRemainder = this.#stdoutRemainder.slice(nl + 1);
        if (!line) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(parsed)) {
          continue;
        }
        if (
          (parsed.event === "stdout" || parsed.event === "stderr") &&
          typeof parsed.handle_id === "number" &&
          typeof parsed.data_base64 === "string"
        ) {
          const chunkBuf = Buffer.from(parsed.data_base64, "base64");
          const listener = this.#eventListeners.get(parsed.handle_id);
          if (listener) {
            if (parsed.event === "stdout") listener.onStdout?.(chunkBuf);
            else listener.onStderr?.(chunkBuf);
          } else {
            const arr = this.#earlyEvents.get(parsed.handle_id) ?? [];
            if (arr.length < 64) {
              arr.push({ stream: parsed.event, chunk: chunkBuf });
              this.#earlyEvents.set(parsed.handle_id, arr);
            }
          }
          continue;
        }
        if (typeof parsed.id !== "number") {
          continue;
        }
        const pending = this.#pending.get(parsed.id);
        if (!pending) {
          continue;
        }
        this.#pending.delete(parsed.id);
        clearTimeout(pending.timer);
        if (parsed.ok !== true) {
          const code = typeof parsed.code === "string" ? parsed.code : "rpc_error";
          const msg = typeof parsed.error === "string" ? parsed.error : "process-host call failed";
          pending.reject(mapRpcFailure(code, msg));
        } else {
          pending.resolve(parsed);
        }
      }
    });

    child.on("error", (cause) => {
      if (this.#child !== child) {
        return;
      }
      this.#child = null;
      this.#stdoutDecoder.end();
      this.#failAll(
        new ProcessHostError(
          "spawn_failed",
          "spawn_failed",
          `zain-core spawn error: ${cause.message}`,
          cause,
        ),
      );
    });

    child.on("exit", (exitCode, signal) => {
      if (this.#child !== child) {
        return;
      }
      this.#child = null;
      this.#stdoutDecoder.end();
      this.#failAll(
        new ProcessHostError(
          "ipc_disconnected",
          "ipc_disconnected",
          `zain-core --process-host exited (code=${String(exitCode)}, signal=${String(signal)})`,
        ),
      );
    });

    return child;
  }

  request(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    if (this.#stopped) {
      return Promise.reject(
        new ProcessHostError("ipc_disconnected", "daemon_stopped", "process-host daemon stopped"),
      );
    }
    let child: NodeChildProcess.ChildProcessWithoutNullStreams;
    try {
      child = this.#ensureStarted();
    } catch (err) {
      return Promise.reject(
        err instanceof ProcessHostError
          ? err
          : new ProcessHostError("spawn_failed", "spawn_failed", String(err), err),
      );
    }

    const id = this.#nextRequestId++;
    const line = `${JSON.stringify({ ...payload, id })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new ProcessHostError(
            "timeout",
            "timeout",
            `process-host op timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      this.#pending.set(id, { resolve, reject, timer });
      child.stdin.write(line, "utf8", (err) => {
        if (err) {
          const pending = this.#pending.get(id);
          if (pending) {
            this.#pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(
              new ProcessHostError("ipc_disconnected", "stdin_write_failed", err.message, err),
            );
          }
        }
      });
    });
  }

  killAbrupt(): void {
    const child = this.#child;
    this.#child = null;
    this.#stdoutDecoder.end();
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
    }
    this.#failAll(
      new ProcessHostError("ipc_disconnected", "daemon_killed", "process-host daemon killed"),
    );
  }

  stop(): Promise<void> {
    this.#stopped = true;
    const child = this.#child;
    this.#child = null;
    this.#stdoutDecoder.end();
    this.#failAll(
      new ProcessHostError("ipc_disconnected", "daemon_stopped", "process-host daemon stopped"),
    );
    if (!child || child.exitCode !== null) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, 750);
      child.once("exit", finish);
      child.once("error", finish);
      child.stdin.end();
    });
  }
}

const toProcessHostError = (fallback: string, cause: unknown): ProcessHostError =>
  cause instanceof ProcessHostError
    ? cause
    : new ProcessHostError("rpc_error", "rpc_error", `${fallback}: ${String(cause)}`, cause);

export class ProcessHost extends Context.Service<ProcessHost, ProcessHostShape>()(
  "zain/process/ProcessHost",
) {
  static readonly layer = Layer.effect(
    ProcessHost,
    Effect.gen(function* () {
      const env = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const client = new ProcessHostClient(env, platform);

      yield* Effect.addFinalizer(() => Effect.promise(() => client.stop()));

      const call = (
        payload: Record<string, unknown>,
        timeoutMs?: number,
      ): Effect.Effect<Record<string, unknown>, ProcessHostError> =>
        Effect.tryPromise({
          try: () => client.request(payload, timeoutMs),
          catch: (cause) => toProcessHostError("ProcessHost RPC failed", cause),
        });

      const makeHandle = (handleId: number, identity: ProcessIdentity): ContainedProcessHandle => {
        const drainOutput: ContainedProcessHandle["drainOutput"] = call({
          op: "drain_output",
          handle_id: handleId,
        }).pipe(
          Effect.flatMap((resp) =>
            Effect.gen(function* () {
              const outB64 = yield* readString(resp, "stdout_base64");
              const errB64 = yield* readString(resp, "stderr_base64");
              const stdoutEof = yield* readBoolean(resp, "stdout_eof");
              const stderrEof = yield* readBoolean(resp, "stderr_eof");
              return {
                stdout: Buffer.from(outB64, "base64"),
                stderr: Buffer.from(errB64, "base64"),
                stdoutEof,
                stderrEof,
              };
            }),
          ),
        );

        const wait: ContainedProcessHandle["wait"] = (timeoutMs = 5_000) =>
          call(
            { op: "wait", handle_id: handleId, timeout_ms: timeoutMs },
            Math.max(10_000, timeoutMs + 5_000),
          ).pipe(
            Effect.flatMap((resp) =>
              Effect.gen(function* () {
                const exited = yield* readBoolean(resp, "exited");
                const outB64 = yield* readString(resp, "stdout_base64");
                const errB64 = yield* readString(resp, "stderr_base64");
                const stdoutEof = yield* readBoolean(resp, "stdout_eof");
                const stderrEof = yield* readBoolean(resp, "stderr_eof");
                return {
                  exited,
                  exitCode: typeof resp.exit_code === "number" ? resp.exit_code : null,
                  stdout: Buffer.from(outB64, "base64"),
                  stderr: Buffer.from(errB64, "base64"),
                  stdoutEof,
                  stderrEof,
                };
              }),
            ),
          );

        return {
          handleId,
          identity,
          writeStdin: (data, eof = false) => {
            const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
            return call({
              op: "write_stdin",
              handle_id: handleId,
              data_base64: bytes.toString("base64"),
              eof,
            }).pipe(Effect.asVoid);
          },
          drainOutput,
          wait,
          terminate: call({ op: "terminate", handle_id: handleId }).pipe(Effect.asVoid),
          close: call({ op: "close", handle_id: handleId }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                client.unregisterListeners(handleId);
              }),
            ),
            Effect.asVoid,
          ),
        };
      };

      const spawnContained: ProcessHostShape["spawnContained"] = (input) =>
        call({
          op: "spawn",
          program: input.program,
          args: input.args ?? [],
          ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
          ...(input.env !== undefined ? { env: input.env } : {}),
          ...(input.clearEnv !== undefined ? { clear_env: input.clearEnv } : {}),
          ...(input.conpty !== undefined ? { conpty: input.conpty } : {}),
          ...(input.conptyCols !== undefined ? { conpty_cols: input.conptyCols } : {}),
          ...(input.conptyRows !== undefined ? { conpty_rows: input.conptyRows } : {}),
          ...(input.streamEvents !== undefined ||
          input.onStdout !== undefined ||
          input.onStderr !== undefined
            ? { stream_events: true }
            : {}),
        }).pipe(
          Effect.flatMap((resp) =>
            Effect.gen(function* () {
              const handleId = yield* readNumber(resp, "handle_id");
              const pid = yield* readNumber(resp, "pid");
              const creationTime100ns = yield* readString(resp, "creation_time_100ns");
              if (input.onStdout || input.onStderr) {
                client.registerListeners(handleId, input.onStdout, input.onStderr);
              }
              return makeHandle(handleId, { pid, creationTime100ns });
            }),
          ),
        );

      const runBuffered: ProcessHostShape["runBuffered"] = Effect.fn("ProcessHost.runBuffered")(
        function* (input: RunBufferedInput) {
          const timeoutMs = input.timeoutMs ?? 20_000;
          const handle = yield* spawnContained(input);
          return yield* Effect.ensuring(
            Effect.gen(function* () {
              if (input.stdin !== undefined) {
                yield* handle.writeStdin(input.stdin, true);
              } else {
                yield* call({
                  op: "write_stdin",
                  handle_id: handle.handleId,
                  eof: true,
                });
              }
              const stdoutChunks: Buffer[] = [];
              const stderrChunks: Buffer[] = [];
              let waitedMs = 0;
              const pollStepMs = 500;
              while (waitedMs < timeoutMs) {
                const sliceMs = Math.min(pollStepMs, timeoutMs - waitedMs);
                const waited = yield* handle.wait(sliceMs);
                if (waited.stdout.length > 0) {
                  stdoutChunks.push(waited.stdout);
                }
                if (waited.stderr.length > 0) {
                  stderrChunks.push(waited.stderr);
                }
                if (waited.exited) {
                  return {
                    identity: handle.identity,
                    exitCode: waited.exitCode ?? 1,
                    stdout: Buffer.concat(stdoutChunks),
                    stderr: Buffer.concat(stderrChunks),
                  } satisfies RunBufferedResult;
                }
                waitedMs += sliceMs;
              }
              yield* Effect.ignore(handle.terminate);
              return yield* Effect.fail(
                new ProcessHostError(
                  "timeout",
                  "run_buffered_timeout",
                  `contained command timed out after ${timeoutMs}ms`,
                ),
              );
            }),
            Effect.ignore(handle.close),
          );
        },
      );

      const attestQuiescence: ProcessHostShape["attestQuiescence"] = Effect.fn(
        "ProcessHost.attestQuiescence",
      )(function* (identities: ReadonlyArray<ProcessIdentity>, escapeFlagged = false) {
        const resp = yield* call({
          op: "attest_quiescence",
          identities: identities.map((id) => ({
            pid: id.pid,
            creation_time_100ns: id.creationTime100ns,
          })),
          escape_flagged: escapeFlagged,
        });
        const status = yield* readString(resp, "status");
        if (status === "terminated") return { status: "terminated" } as const;
        if (status === "running") return { status: "running" } as const;
        if (status === "unsupported_platform") {
          return { status: "unsupported_platform" } as const;
        }
        return {
          status: "unknown_escape",
          reason: typeof resp.reason === "string" ? resp.reason : "unknown_escape",
        } as const;
      });

      const awaitQuiescence: ProcessHostShape["awaitQuiescence"] = Effect.fn(
        "ProcessHost.awaitQuiescence",
      )(function* (
        identities: ReadonlyArray<ProcessIdentity>,
        options?: { readonly timeoutMs?: number; readonly escapeFlagged?: boolean },
      ) {
        const timeoutMs = options?.timeoutMs ?? 2_000;
        const escapeFlagged = options?.escapeFlagged ?? false;
        const stepMs = 40;
        let elapsedMs = 0;
        let last = yield* attestQuiescence(identities, escapeFlagged);
        while (last.status === "running" && elapsedMs < timeoutMs) {
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, stepMs)));
          elapsedMs += stepMs;
          last = yield* attestQuiescence(identities, escapeFlagged);
        }
        return last;
      });

      return {
        classifyEscapeRisk: (program, args = []) =>
          call({ op: "classify_escape", program, args }).pipe(
            Effect.map((resp) =>
              typeof resp.escape_reason === "string" ? resp.escape_reason : null,
            ),
          ),
        spawnContained,
        runBuffered,
        attestQuiescence,
        awaitQuiescence,
        killDaemonForTesting: Effect.sync(() => {
          client.killAbrupt();
        }),
      } satisfies ProcessHostShape;
    }),
  );

  static readonly layerNoop: Layer.Layer<ProcessHost> = (() => {
    const noopFail = Effect.fail(
      new ProcessHostError("core_missing", "noop", "ProcessHost.layerNoop"),
    );
    const noopCall = () => noopFail;
    const noopNull = Effect.succeed(null);
    const noopClassify = () => noopNull;
    const noopUnsupported = Effect.succeed({ status: "unsupported_platform" as const });
    const noopAttest = () => noopUnsupported;
    return Layer.succeed(ProcessHost, {
      classifyEscapeRisk: noopClassify,
      spawnContained: noopCall,
      runBuffered: noopCall,
      attestQuiescence: noopAttest,
      awaitQuiescence: noopAttest,
      killDaemonForTesting: Effect.void,
    });
  })();
}
