// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeStringDecoder from "node:string_decoder";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";

import * as PtyAdapter from "@thehalfmoon/shared/PtyAdapter";

import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../coreBridge/CoreBridgeService.ts";
import { type ContainedProcessHandle, ProcessHost } from "../process/ProcessHost.ts";
import { ProviderContainmentBypassService } from "../security/ProviderContainmentFloor.ts";

export class NodePtyModuleLoadError extends Schema.TaggedError<NodePtyModuleLoadError>()(
  "NodePtyModuleLoadError",
  {
    platform: Schema.String,
    architecture: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load node-pty for ${this.platform}-${this.architecture}.`;
  }
}

type NodePtyModuleLoader = () => Promise<typeof import("node-pty")>;

// node-pty's native addon stays external; single-executables need require to resolve disk modules and spawn helpers.
const requireForNodePty = NodeModule.createRequire(import.meta.url);

const loadNodePty: NodePtyModuleLoader = () =>
  Promise.resolve().then(() => requireForNodePty("node-pty") as typeof import("node-pty"));

export const NodePtyModuleLoaderRef = Context.Reference<NodePtyModuleLoader>(
  "server/terminal/NodePtyModuleLoader",
  { defaultValue: () => loadNodePty },
);

let didEnsureSpawnHelperExecutable = false;

const resolveNodePtySpawnHelperPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const packageJsonPath = requireForNodePty.resolve("node-pty/package.json");
  const packageDir = path.dirname(packageJsonPath);
  const candidates = [
    path.join(packageDir, "build", "Release", "spawn-helper"),
    path.join(packageDir, "build", "Debug", "spawn-helper"),
    path.join(packageDir, "prebuilds", `${platform}-${architecture}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    if (yield* fs.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}).pipe(Effect.orElseSucceed(() => null));

const ensureNodePtySpawnHelperExecutable = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return;
  if (didEnsureSpawnHelperExecutable) return;

  const helperPath = yield* resolveNodePtySpawnHelperPath;
  if (!helperPath) return;
  didEnsureSpawnHelperExecutable = true;

  if (!(yield* fs.exists(helperPath))) {
    return;
  }

  yield* fs.chmod(helperPath, 0o755).pipe(Effect.orElseSucceed(() => undefined));
});

// node-pty has no public readiness event; ready_datapipe sets pid before our listener.
// Deferred pipe creation: https://github.com/microsoft/node-pty/pull/885
const waitForWindowsPid = (
  process: import("node-pty").IPty,
  trackedProcess: NodePtyProcess,
  shell: string,
) =>
  Effect.callback<void, PtyAdapter.PtySpawnError>((resume) => {
    const hasPid = () => Number.isInteger(process.pid) && process.pid > 0;
    const failure = (cause: unknown) =>
      Effect.fail(new PtyAdapter.PtySpawnError({ adapter: "node-pty", shell, cause }));

    if (hasPid()) {
      resume(Effect.void);
      return;
    }

    if (!("_socket" in process) || !(process._socket instanceof NodeNet.Socket)) {
      resume(failure(new Error("Windows PTY readiness socket is unavailable.")));
      return;
    }

    const socket = process._socket;
    const onReady = () => {
      cleanup();
      resume(
        hasPid()
          ? Effect.void
          : failure(new Error("Windows PTY became ready without a valid PID.")),
      );
    };
    const onError = (cause: Error) => {
      cleanup();
      resume(failure(cause));
    };
    const onClose = () => onError(new Error("Windows PTY closed before its PID was available."));
    let stopExit = () => {};
    const cleanup = () => {
      socket.off("ready_datapipe", onReady);
      socket.off("error", onError);
      socket.off("close", onClose);
      stopExit();
    };
    socket.once("ready_datapipe", onReady);
    socket.once("error", onError);
    socket.once("close", onClose);
    stopExit = trackedProcess.onExit(({ exitCode }) =>
      onError(
        new Error(`Windows PTY exited before its PID was available (exit code ${exitCode}).`),
      ),
    );
    return Effect.sync(cleanup);
  });

// The private agent cancels pending connections before a child exists; public kill waits for first output.
const killStartingWindowsPty = (process: import("node-pty").IPty) =>
  Effect.try(() => {
    if (
      "_agent" in process &&
      typeof process._agent === "object" &&
      process._agent !== null &&
      "kill" in process._agent &&
      typeof process._agent.kill === "function"
    ) {
      process._agent.kill();
    } else {
      process.kill();
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to cancel Windows terminal startup", {
        terminalPid: process.pid,
        cause: error,
      }),
    ),
  );

class NodePtyProcess implements PtyAdapter.PtyProcess {
  private readonly process: import("node-pty").IPty;
  private readonly platform: NodeJS.Platform;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly exitSubscription: import("node-pty").IDisposable;

  constructor(process: import("node-pty").IPty, platform: NodeJS.Platform) {
    this.process = process;
    this.platform = platform;
    this.exitSubscription = process.onExit((event) => {
      if (this.exitEvent) return;
      this.exitEvent = { exitCode: event.exitCode, signal: event.signal ?? null };
      this.exitSubscription.dispose();
      for (const listener of this.exitListeners) listener(this.exitEvent);
      this.exitListeners.clear();
    });
  }

  get pid(): number {
    return this.process.pid;
  }

  write(data: string): void {
    this.process.write(data);
  }

  resize(cols: number, rows: number): void {
    this.process.resize(cols, rows);
  }

  kill(signal?: string): void {
    // node-pty terminates the Windows process tree without a POSIX signal.
    this.process.kill(this.platform === "win32" ? undefined : signal);
  }

  onData(callback: (data: string) => void): () => void {
    const disposable = this.process.onData(callback);
    return () => {
      disposable.dispose();
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  disposeExitSubscription(): void {
    this.exitSubscription.dispose();
    this.exitListeners.clear();
  }
}

class ProcessHostPtyProcess implements PtyAdapter.PtyProcess {
  private readonly handle: ContainedProcessHandle;
  private readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => void;
  private readonly decoder = new NodeStringDecoder.StringDecoder("utf8");
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly earlyChunks: Array<string> = [];
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private killed = false;

  constructor(
    handle: ContainedProcessHandle,
    runFork: <A, E>(effect: Effect.Effect<A, E>) => void,
  ) {
    this.handle = handle;
    this.runFork = runFork;
  }

  get pid(): number {
    return this.handle.identity.pid;
  }

  pushOutputChunk(chunk: Buffer): void {
    const text = this.decoder.write(chunk);
    if (text.length === 0) return;
    if (this.dataListeners.size === 0) {
      if (this.earlyChunks.length < 256) {
        this.earlyChunks.push(text);
      }
      return;
    }
    for (const listener of this.dataListeners) {
      listener(text);
    }
  }

  markExited(exitCode: number): void {
    if (this.exitEvent !== undefined) return;
    const tail = this.decoder.end();
    if (tail.length > 0) {
      if (this.dataListeners.size === 0) {
        if (this.earlyChunks.length < 256) {
          this.earlyChunks.push(tail);
        }
      } else {
        for (const listener of this.dataListeners) {
          listener(tail);
        }
      }
    }
    this.exitEvent = { exitCode, signal: null };
    for (const listener of this.exitListeners) {
      listener(this.exitEvent);
    }
    this.exitListeners.clear();
  }

  write(data: string): void {
    this.runFork(this.handle.writeStdin(data, false).pipe(Effect.ignore));
  }

  resize(cols: number, rows: number): void {
    this.runFork(this.handle.resizePty(cols, rows).pipe(Effect.ignore));
  }

  kill(_signal?: string): void {
    if (this.killed || this.exitEvent !== undefined) return;
    this.killed = true;
    this.runFork(this.handle.terminate.pipe(Effect.ignore));
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    while (this.earlyChunks.length > 0) {
      const next = this.earlyChunks.shift();
      if (next !== undefined) callback(next);
    }
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent !== undefined) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }
}

const make = Effect.fn("NodePtyAdapter.make")(function* () {
  const loadNodePtyModule = yield* NodePtyModuleLoaderRef;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const layerCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
  const layerProcessHost = yield* Effect.serviceOption(ProcessHost);
  const layerBypass = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderContainmentBypassService),
  );
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const nodePty = yield* Effect.tryPromise({
    try: loadNodePtyModule,
    catch: (cause) =>
      new NodePtyModuleLoadError({
        platform,
        architecture,
        cause,
      }),
  }).pipe(Effect.orDie);

  const ensureNodePtySpawnHelperExecutableCached = yield* Effect.cached(
    ensureNodePtySpawnHelperExecutable().pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Architecture, architecture),
      Effect.orElseSucceed(() => undefined),
    ),
  );

  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("NodePtyAdapter.spawn")(function* (input) {
      yield* ensureNodePtySpawnHelperExecutableCached;
      const callBypass = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderContainmentBypassService),
      );
      const containmentBypass = callBypass ?? layerBypass;
      const callCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
      const callProcessHost = yield* Effect.serviceOption(ProcessHost);
      const activeCoreBridge = Option.isSome(callCoreBridge) ? callCoreBridge : layerCoreBridge;
      const activeProcessHost = Option.isSome(callProcessHost) ? callProcessHost : layerProcessHost;
      const mediationEnforced = Option.isSome(activeCoreBridge)
        ? yield* isCoreBridgeMediationEnforced(activeCoreBridge.value)
        : false;

      // ConPTY ignores node-pty's name option for TERM; set it explicitly to avoid missing/16-color values.
      const env =
        platform === "win32" && input.env["TERM"] === undefined
          ? { ...input.env, TERM: "xterm-256color" }
          : input.env;

      if (
        platform === "win32" &&
        mediationEnforced &&
        containmentBypass?.skipProcessHostContainment !== true &&
        Option.isNone(activeProcessHost)
      ) {
        return yield* new PtyAdapter.PtySpawnError({
          adapter: "process-host-conpty",
          shell: input.shell,
          cause: new Error(
            "ProcessHost PH-01 is required on Windows when Core mediation is enforced, but ProcessHost service is absent.",
          ),
        });
      }

      if (
        platform === "win32" &&
        mediationEnforced &&
        Option.isSome(activeProcessHost) &&
        containmentBypass?.skipProcessHostContainment !== true
      ) {
        const sanitizedEnv = Object.fromEntries(
          Object.entries(env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
        let processHostPty: ProcessHostPtyProcess | null = null;
        const bufferedEarly: Array<Buffer> = [];
        const onChunk = (chunk: Buffer) => {
          if (processHostPty !== null) {
            processHostPty.pushOutputChunk(chunk);
          } else if (bufferedEarly.length < 256) {
            bufferedEarly.push(chunk);
          }
        };
        const handle = yield* activeProcessHost.value
          .spawnContained({
            program: input.shell,
            args: input.args ?? [],
            cwd: input.cwd,
            env: sanitizedEnv,
            conpty: true,
            conptyCols: input.cols,
            conptyRows: input.rows,
            streamEvents: true,
            onStdout: onChunk,
            onStderr: onChunk,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new PtyAdapter.PtySpawnError({
                  adapter: "process-host-conpty",
                  shell: input.shell,
                  cause,
                }),
            ),
          );
        processHostPty = new ProcessHostPtyProcess(handle, runFork);
        while (bufferedEarly.length > 0) {
          const chunk = bufferedEarly.shift();
          if (chunk !== undefined) processHostPty.pushOutputChunk(chunk);
        }
        const activePty = processHostPty;
        runFork(
          Effect.gen(function* () {
            for (;;) {
              const waited = yield* handle.wait(10_000);
              if (waited.stdout.length > 0) activePty.pushOutputChunk(waited.stdout);
              if (waited.stderr.length > 0) activePty.pushOutputChunk(waited.stderr);
              if (waited.exited) {
                yield* handle.close.pipe(Effect.ignore);
                activePty.markExited(waited.exitCode ?? 0);
                return;
              }
            }
          }).pipe(
            Effect.catch(() =>
              handle.close.pipe(
                Effect.ignore,
                Effect.andThen(Effect.sync(() => activePty.markExited(1))),
              ),
            ),
          ),
        );
        return activePty;
      }

      const ptyProcess = yield* Effect.try({
        try: () => {
          const nativeProcess = nodePty.spawn(input.shell, input.args ?? [], {
            cwd: input.cwd,
            cols: input.cols,
            rows: input.rows,
            env,
            name: "xterm-256color",
          });
          return { nativeProcess, process: new NodePtyProcess(nativeProcess, platform) };
        },
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: input.shell,
            cause,
          }),
      });
      if (platform === "win32") {
        yield* waitForWindowsPid(ptyProcess.nativeProcess, ptyProcess.process, input.shell).pipe(
          Effect.onError(() =>
            Effect.sync(() => ptyProcess.process.disposeExitSubscription()).pipe(
              Effect.andThen(killStartingWindowsPty(ptyProcess.nativeProcess)),
            ),
          ),
        );
      }
      return ptyProcess.process;
    }),
  });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
