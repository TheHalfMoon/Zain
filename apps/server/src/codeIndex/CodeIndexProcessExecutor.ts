// @effect-diagnostics nodeBuiltinImport:off
import * as NodeStringDecoder from "node:string_decoder";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface CodeIndexProcessExecInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface CodeIndexProcessExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface CodeIndexProcessStreamResult {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stoppedEarly: boolean;
}

export interface CodeIndexProcessExecutor {
  readonly exec: (input: CodeIndexProcessExecInput) => Promise<CodeIndexProcessExecResult>;
  readonly streamStdoutLines: (
    input: CodeIndexProcessExecInput,
    onLine: (line: string) => boolean,
  ) => Promise<CodeIndexProcessStreamResult>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

class StopEarlySignal {
  readonly _tag = "StopEarlySignal";
}

function isStopEarlySignal(value: unknown): value is StopEarlySignal {
  return value instanceof StopEarlySignal;
}

class OutputLimitSignal {
  readonly _tag = "OutputLimitSignal";
}

function normalizeExitCode(code: ChildProcessSpawner.ExitCode): number {
  return Number(code);
}

const collectLimitedText = Effect.fn("codeIndex.collectLimitedText")(function* <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
) {
  const chunks: Array<Buffer> = [];
  let totalBytes = 0;
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.suspend(() => {
      if (totalBytes + chunk.byteLength > maxBytes) {
        return Effect.fail(new OutputLimitSignal());
      }
      chunks.push(Buffer.from(chunk));
      totalBytes += chunk.byteLength;
      return Effect.void;
    }),
  ).pipe(
    Effect.catchIf(
      (cause): cause is OutputLimitSignal => cause instanceof OutputLimitSignal,
      () => Effect.void,
    ),
  );
  return Buffer.concat(chunks, totalBytes).toString("utf8");
});

export function makeCodeIndexProcessExecutor(
  providedSpawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
): CodeIndexProcessExecutor {
  const runWithSpawner = <A, E>(
    effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  ): Promise<A> => {
    if (providedSpawner !== undefined) {
      return Effect.runPromise(
        Effect.provideService(effect, ChildProcessSpawner.ChildProcessSpawner, providedSpawner),
      );
    }
    return Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));
  };

  const buildCommand = (input: CodeIndexProcessExecInput) => {
    const cleanEnv: Record<string, string> = {};
    if (input.env) {
      for (const [k, v] of Object.entries(input.env)) {
        if (v !== undefined) cleanEnv[k] = v;
      }
    }
    return ChildProcess.make(input.command, input.args, {
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.env !== undefined ? { env: cleanEnv, extendEnv: true } : {}),
      shell: false,
      forceKillAfter: Duration.millis(1_000),
    });
  };

  const exec = (input: CodeIndexProcessExecInput): Promise<CodeIndexProcessExecResult> => {
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

    const program = Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const scoped = Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(buildCommand(input));
          const writeStdin =
            input.stdin === undefined
              ? Effect.void
              : Stream.run(Stream.encodeText(Stream.make(input.stdin)), child.stdin);
          const [stdout, stderr] = yield* Effect.all(
            [
              collectLimitedText(child.stdout, maxOutputBytes),
              collectLimitedText(child.stderr, MAX_STDERR_BYTES),
              writeStdin,
            ],
            { concurrency: "unbounded" },
          );
          const exitCode = yield* child.exitCode;
          return {
            exitCode: normalizeExitCode(exitCode),
            stdout,
            stderr,
            timedOut: false,
          } satisfies CodeIndexProcessExecResult;
        }),
      );
      const timed = yield* scoped.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      if (Option.isSome(timed)) {
        return timed.value;
      }
      return {
        exitCode: null,
        stdout: "",
        stderr: `Process '${input.command}' timed out after ${timeoutMs} ms`,
        timedOut: true,
      } satisfies CodeIndexProcessExecResult;
    });

    return runWithSpawner(program);
  };

  const streamStdoutLines = (
    input: CodeIndexProcessExecInput,
    onLine: (line: string) => boolean,
  ): Promise<CodeIndexProcessStreamResult> => {
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const program = Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let stoppedEarly = false;
      let bufferedStderr = "";

      const scoped = Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(buildCommand(input));
          const decoder = new NodeStringDecoder.StringDecoder("utf8");
          let carry = "";

          const stderrFiber = yield* collectLimitedText(child.stderr, MAX_STDERR_BYTES).pipe(
            Effect.forkChild,
          );

          yield* Stream.runForEach(child.stdout, (chunk) =>
            Effect.suspend(() => {
              carry += decoder.write(Buffer.from(chunk));
              let newlineIdx = carry.indexOf("\n");
              while (newlineIdx !== -1) {
                const rawLine = carry.slice(0, newlineIdx);
                const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
                carry = carry.slice(newlineIdx + 1);
                if (!onLine(cleanLine)) {
                  stoppedEarly = true;
                  return Effect.fail(new StopEarlySignal());
                }
                newlineIdx = carry.indexOf("\n");
              }
              return Effect.void;
            }),
          );

          const trailing = carry + decoder.end();
          if (trailing.length > 0 && !stoppedEarly) {
            const cleanTrailing = trailing.endsWith("\r") ? trailing.slice(0, -1) : trailing;
            if (!onLine(cleanTrailing)) {
              stoppedEarly = true;
              return yield* Effect.fail(new StopEarlySignal());
            }
          }

          bufferedStderr = yield* Fiber.join(stderrFiber).pipe(Effect.orElseSucceed(() => ""));
          const exitCode = yield* child.exitCode;
          return {
            exitCode: normalizeExitCode(exitCode),
            stderr: bufferedStderr,
            stoppedEarly: false,
          } satisfies CodeIndexProcessStreamResult;
        }),
      ).pipe(
        Effect.catchIf(isStopEarlySignal, () =>
          Effect.succeed({
            exitCode: 0,
            stderr: bufferedStderr,
            stoppedEarly: true,
          } satisfies CodeIndexProcessStreamResult),
        ),
      );

      const timed = yield* scoped.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      if (Option.isSome(timed)) {
        return timed.value;
      }
      return {
        exitCode: null,
        stderr: `Process '${input.command}' timed out after ${timeoutMs} ms`,
        stoppedEarly: false,
      } satisfies CodeIndexProcessStreamResult;
    });

    return runWithSpawner(program);
  };

  return { exec, streamStdoutLines };
}
