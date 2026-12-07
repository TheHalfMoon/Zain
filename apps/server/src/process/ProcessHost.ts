// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - C-25 ProcessHost owns the exclusive node:child_process boundary for zain-core --process-host.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { npmShimExecutable } from "@thehalfmoon/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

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
  readonly resizePty: (cols: number, rows: number) => Effect.Effect<void, ProcessHostError>;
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
  readonly fsGateRead: (
    root: string,
    request: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<Record<string, unknown>, ProcessHostError>;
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
  #stdoutChunks: Array<Buffer> = [];
  #stdoutChunksBytes = 0;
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

  #resetStdoutBuffer(): void {
    this.#stdoutChunks = [];
    this.#stdoutChunksBytes = 0;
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
    this.#resetStdoutBuffer();

    child.stdin.on("error", () => {});

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.#child !== child) {
        return;
      }
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl < 0) {
          const slice = start === 0 ? chunk : chunk.subarray(start);
          this.#stdoutChunks.push(slice);
          this.#stdoutChunksBytes += slice.length;
          break;
        }
        const tail = chunk.subarray(start, nl);
        let lineBuf: Buffer;
        if (this.#stdoutChunks.length === 0) {
          lineBuf = tail;
        } else {
          if (tail.length > 0) {
            this.#stdoutChunks.push(tail);
          }
          lineBuf = Buffer.concat(this.#stdoutChunks, this.#stdoutChunksBytes + tail.length);
          this.#resetStdoutBuffer();
        }
        start = nl + 1;
        const line = lineBuf.toString("utf8").trim();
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
      this.#resetStdoutBuffer();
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
      this.#resetStdoutBuffer();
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
    this.#resetStdoutBuffer();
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
    this.#resetStdoutBuffer();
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
          resizePty: (cols, rows) =>
            call({
              op: "resize_pty",
              handle_id: handleId,
              cols: Math.max(1, Math.floor(cols)),
              rows: Math.max(1, Math.floor(rows)),
            }).pipe(Effect.asVoid),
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
        fsGateRead: (root, request) => call({ op: "fs_gate_read", root, request }),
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
      fsGateRead: noopCall,
      killDaemonForTesting: Effect.void,
    });
  })();
}

export interface NodeStyleSpawnedProcess extends NodeEvents.EventEmitter {
  readonly stdin: NodeStream.Writable;
  readonly stdout: NodeStream.PassThrough;
  readonly stderr: NodeStream.PassThrough;
  readonly pid: number | undefined;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

const UNSAFE_WIN_CMD_CHARS = /[\r\n\0"%]/u;
const UNSPACED_WIN_CMD_META_CHARS = /[&|<>^()!;]/u;

/**
 * Safely resolve Windows `.cmd`/`.bat` launches for `ProcessHost.spawnContained` (`Finding 13`).
 * Prefer bypassing npm `.exe` shims cleanly via `npmShimExecutable`; otherwise reject
 * cmd-breakout / env-expansion metacharacters and invoke `cmd.exe /d /v:off /c call`
 * so `crates/core`'s `quote_win32_arg` preserves quotes around paths and spaced arguments.
 */
export function resolveSafeWindowsCmdExecution(
  program: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): { readonly program: string; readonly args: ReadonlyArray<string> } {
  const stringArgs = args.map(String);
  if (platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(program.trim())) {
    return { program, args: stringArgs };
  }
  const directExe = npmShimExecutable(program.trim());
  if (directExe !== undefined) {
    return { program: directExe, args: stringArgs };
  }
  if (UNSAFE_WIN_CMD_CHARS.test(program)) {
    throw new ProcessHostError(
      "escape_channel_rejected",
      "escape_channel_rejected",
      `ProcessHost refused unsafe Windows .cmd/.bat path characters in '${program}'.`,
    );
  }
  for (const arg of stringArgs) {
    if (UNSAFE_WIN_CMD_CHARS.test(arg)) {
      throw new ProcessHostError(
        "escape_channel_rejected",
        "escape_channel_rejected",
        `ProcessHost refused unsafe Windows .cmd/.bat argument containing quotes, %, or control characters.`,
      );
    }
    const willBeWin32Quoted = /[ \t"]/u.test(arg);
    if (!willBeWin32Quoted && UNSPACED_WIN_CMD_META_CHARS.test(arg)) {
      throw new ProcessHostError(
        "escape_channel_rejected",
        "escape_channel_rejected",
        `ProcessHost refused unquoted Windows .cmd/.bat metacharacter in argument '${arg}'.`,
      );
    }
  }
  return {
    program: "cmd.exe",
    args: ["/d", "/v:off", "/c", "call", program, ...stringArgs],
  };
}

/**
 * Spawn a `ProcessHost`-contained process (Windows Job Object `KILL_ON_JOB_CLOSE`) exposed as a
 * Node `EventEmitter` + stdio stream interface for adapters such as Claude Agent SDK (`PH-01`).
 */
export function spawnContainedNodeLikeProcess(input: {
  readonly processHost: ProcessHostShape;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => void;
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onStderrText?: ((chunk: string) => void) | undefined;
}): NodeStyleSpawnedProcess {
  const emitter = new NodeEvents.EventEmitter();
  const stdout = new NodeStream.PassThrough();
  const stderr = new NodeStream.PassThrough();
  let handle: ContainedProcessHandle | null = null;
  let currentPid: number | undefined;
  let killed = false;
  let stopped = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const pendingWrites: Array<() => void> = [];
  let pendingEof: ((err?: Error | null) => void) | null = null;

  const flushPendingWrites = () => {
    while (pendingWrites.length > 0) {
      const fn = pendingWrites.shift();
      fn?.();
    }
    if (pendingEof !== null) {
      const eofCb = pendingEof;
      pendingEof = null;
      if (handle === null) {
        eofCb();
      } else {
        input.runFork(
          handle.writeStdin(Buffer.alloc(0), true).pipe(
            Effect.match({
              onFailure: (err) => eofCb(err),
              onSuccess: () => eofCb(),
            }),
          ),
        );
      }
    }
  };

  const stdin = new NodeStream.Writable({
    write(
      chunk: Buffer | string,
      encoding: BufferEncoding,
      callback: (error?: Error | null) => void,
    ) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
      const runWrite = () => {
        if (stopped || handle === null) {
          callback(stopped ? new Error("Contained process stdin closed.") : null);
          return;
        }
        input.runFork(
          handle.writeStdin(buf, false).pipe(
            Effect.match({
              onFailure: (err) => callback(err),
              onSuccess: () => callback(),
            }),
          ),
        );
      };
      if (handle !== null) {
        runWrite();
      } else if (stopped) {
        callback(new Error("Contained process exited before stdin write."));
      } else {
        pendingWrites.push(runWrite);
      }
    },
    final(callback: (error?: Error | null) => void) {
      if (handle !== null) {
        input.runFork(
          handle.writeStdin(Buffer.alloc(0), true).pipe(
            Effect.match({
              onFailure: (err) => callback(err),
              onSuccess: () => callback(),
            }),
          ),
        );
      } else if (stopped) {
        callback();
      } else {
        pendingEof = callback;
      }
    },
  });

  const kill = (signal?: NodeJS.Signals | number): boolean => {
    if (stopped) return false;
    killed = true;
    signalCode = typeof signal === "string" ? signal : "SIGTERM";
    if (handle !== null) {
      input.runFork(handle.terminate.pipe(Effect.ignore));
    }
    return true;
  };

  const onAbort = () => {
    kill("SIGTERM");
  };
  if (input.signal) {
    if (input.signal.aborted) {
      killed = true;
      signalCode = "SIGTERM";
    } else {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  Object.defineProperties(emitter, {
    stdin: { value: stdin, enumerable: true },
    stdout: { value: stdout, enumerable: true },
    stderr: { value: stderr, enumerable: true },
    pid: { get: () => currentPid, enumerable: true },
    killed: { get: () => killed, enumerable: true },
    exitCode: { get: () => exitCode, enumerable: true },
    signalCode: { get: () => signalCode, enumerable: true },
    kill: { value: kill, enumerable: true },
  });

  input.runFork(
    Effect.gen(function* () {
      // Defer spawn setup across a yield point so callers can attach `error`/`close` listeners before immediate validation failures emit.
      yield* Effect.yieldNow;
      const resolvedExec = yield* Effect.try({
        try: () => resolveSafeWindowsCmdExecution(input.program, input.args),
        catch: (err) =>
          err instanceof ProcessHostError
            ? err
            : new ProcessHostError(
                "escape_channel_rejected",
                "escape_channel_rejected",
                String(err),
              ),
      });
      const h = yield* input.processHost.spawnContained({
        program: resolvedExec.program,
        args: resolvedExec.args,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
        streamEvents: true,
        onStdout: (chunk) => {
          stdout.push(chunk);
        },
        onStderr: (chunk) => {
          stderr.push(chunk);
          if (input.onStderrText !== undefined) {
            input.onStderrText(chunk.toString("utf8"));
          }
        },
      });
      handle = h;
      currentPid = h.identity.pid;
      flushPendingWrites();
      if (killed) {
        yield* h.terminate.pipe(Effect.ignore);
      }
      for (;;) {
        const waited = yield* h.wait(10_000);
        if (waited.stdout.length > 0) {
          stdout.push(waited.stdout);
        }
        if (waited.stderr.length > 0) {
          stderr.push(waited.stderr);
          if (input.onStderrText !== undefined) {
            input.onStderrText(waited.stderr.toString("utf8"));
          }
        }
        if (waited.exited || stopped) {
          exitCode = waited.exitCode ?? (killed ? 1 : 0);
          break;
        }
      }
      stopped = true;
      yield* h.close.pipe(Effect.ignore);
      stdout.push(null);
      stderr.push(null);
      if (input.signal) {
        input.signal.removeEventListener("abort", onAbort);
      }
      emitter.emit("exit", exitCode, signalCode);
      emitter.emit("close", exitCode, signalCode);
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          stopped = true;
          flushPendingWrites();
          stdout.push(null);
          stderr.push(null);
          if (input.signal) {
            input.signal.removeEventListener("abort", onAbort);
          }
          const errorObj = err instanceof Error ? err : new Error(String(err));
          emitter.emit("error", errorObj);
        }),
      ),
    ),
  );

  return emitter as NodeStyleSpawnedProcess;
}

/**
 * Spawn a `ProcessHost`-contained child process scoped to `Scope.Scope` presenting Effect's
 * `ChildProcessSpawner.ChildProcessHandle` contract (e.g. for `CodexClient.layerChildProcess`, `PH-01`).
 */
export const spawnContainedCodexChildProcess = Effect.fn(
  "ProcessHost.spawnContainedCodexChildProcess",
)(function* (input: {
  readonly processHost: ProcessHostShape;
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}): Effect.fn.Return<ChildProcessSpawner.ChildProcessHandle, ProcessHostError, Scope.Scope> {
  const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const stderrQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const exitDeferred = yield* Deferred.make<
    ChildProcessSpawner.ExitCode,
    PlatformError.PlatformError
  >();

  const handle = yield* input.processHost.spawnContained({
    program: input.program,
    args: input.args,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    streamEvents: true,
    onStdout: (chunk) => {
      Queue.offerUnsafe(stdoutQueue, chunk);
    },
    onStderr: (chunk) => {
      Queue.offerUnsafe(stderrQueue, chunk);
    },
  });

  yield* Effect.addFinalizer(() =>
    handle.terminate.pipe(Effect.andThen(handle.close), Effect.ignore),
  );

  yield* Effect.gen(function* () {
    for (;;) {
      const waited = yield* handle.wait(10_000);
      if (waited.stdout.length > 0) {
        Queue.offerUnsafe(stdoutQueue, waited.stdout);
      }
      if (waited.stderr.length > 0) {
        Queue.offerUnsafe(stderrQueue, waited.stderr);
      }
      if (waited.exited) {
        Queue.endUnsafe(stdoutQueue);
        Queue.endUnsafe(stderrQueue);
        yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(waited.exitCode ?? 0));
        return;
      }
    }
  }).pipe(
    Effect.catch((err) =>
      Effect.gen(function* () {
        Queue.endUnsafe(stdoutQueue);
        Queue.endUnsafe(stderrQueue);
        yield* Deferred.fail(
          exitDeferred,
          PlatformError.systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "exitCode",
            cause: err,
          }),
        );
      }),
    ),
    Effect.ensuring(handle.close.pipe(Effect.ignore)),
    Effect.forkScoped,
  );

  const toWriteError = (err: ProcessHostError) =>
    PlatformError.badArgument({
      module: "ProcessHost",
      method: "writeStdin",
      description: err.message,
    });

  const stdinSink = Sink.forEach((chunk: Uint8Array) =>
    handle.writeStdin(Buffer.from(chunk), false).pipe(Effect.mapError(toWriteError)),
  );

  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(handle.identity.pid),
    exitCode: Deferred.await(exitDeferred),
    isRunning: Deferred.isDone(exitDeferred).pipe(Effect.map((done) => !done)),
    kill: () =>
      handle.terminate.pipe(
        Effect.mapError((err) =>
          PlatformError.systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "kill",
            cause: err,
          }),
        ),
      ),
    unref: Effect.succeed(Effect.void),
    stdin: stdinSink,
    stdout: Stream.fromQueue(stdoutQueue),
    stderr: Stream.fromQueue(stderrQueue),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
});

/**
 * Wrap `ProcessHost` into an Effect `ChildProcessSpawner.Service` so ACP agent runtimes run inside
 * per-spawn Windows Job Objects (`KILL_ON_JOB_CLOSE`, `C-16` / `PH-01`).
 */
export function makeContainedChildProcessSpawner(input: {
  readonly processHost: ProcessHostShape;
  readonly platform: NodeJS.Platform;
  readonly hostEnvironment?: NodeJS.ProcessEnv | undefined;
}): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  const toPlatformError = (method: string, cause: unknown) =>
    PlatformError.systemError({
      _tag: "Unknown",
      module: "ProcessHost",
      method,
      cause,
    });
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* toPlatformError(
          "spawn",
          new Error("ProcessHost only supports StandardCommand"),
        );
      }
      const rawArgs = command.args.map(String);
      const useShell = command.options.shell === true && rawArgs.length === 0;
      const baseExec = useShell
        ? {
            program: input.platform === "win32" ? "cmd.exe" : "sh",
            args:
              input.platform === "win32"
                ? ["/d", "/s", "/c", command.command]
                : ["-c", command.command],
          }
        : yield* Effect.try({
            try: () => resolveSafeWindowsCmdExecution(command.command, rawArgs, input.platform),
            catch: (cause) => toPlatformError("spawn.resolveCmd", cause),
          });
      const extendEnv = command.options.extendEnv ?? true;
      const mergedEnvSource = extendEnv
        ? { ...input.hostEnvironment, ...command.options.env }
        : (command.options.env ?? {});
      const sanitizedEnv = Object.fromEntries(
        Object.entries(mergedEnvSource).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      return yield* spawnContainedCodexChildProcess({
        processHost: input.processHost,
        program: baseExec.program,
        args: baseExec.args,
        ...(command.options.cwd !== undefined ? { cwd: command.options.cwd } : {}),
        ...(Object.keys(sanitizedEnv).length > 0 ? { env: sanitizedEnv } : {}),
      }).pipe(Effect.mapError((err) => toPlatformError("spawn", err)));
    }),
  );
}
