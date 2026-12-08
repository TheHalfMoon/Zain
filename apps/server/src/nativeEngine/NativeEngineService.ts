// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - NativeEngineService launches zain-engine via ProcessHost (zero node:child_process) and mediates all tools via DeskGateHost + CoreBridgeService.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DeskGateError,
  DeskGateHost,
  type DeskGateCaller,
  type DeskGateEffectAuth,
  type DeskGateReceipt,
} from "@thehalfmoon/deskgate";
import {
  ZainEngineClient,
  transportEndpoint,
  type HistoryMessage,
  type RuntimeCommand,
  type ServerFrame,
  type SessionInfo,
  type ToolConfiguration,
} from "@thehalfmoon/native-engine-client";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { LocalCodeIndexService } from "../codeIndex/LocalCodeIndexService.ts";
import { CoreBridgeService } from "../coreBridge/CoreBridgeService.ts";
import { NativeEngineBrainService } from "./NativeEngineBrainService.ts";
import { ProcessHost, type ContainedProcessHandle } from "../process/ProcessHost.ts";
import { recordGrantUsage, registerAdapterGrantInvalidator } from "../security/GrantLifecycle.ts";
import { resolveDeskGateShell, type ResolvedDeskGateShell } from "../terminal/shellResolve.ts";
import {
  parseAutonomySummaryFromRuntimeData,
  recordNativeEngineDaemonState,
  recordNativeEngineSessionSnapshot,
} from "./NativeEngineInspector.ts";
import { resolveZainEnginePath, ZainEnginePathError } from "./resolveZainEnginePath.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const isCoreBridgeUnavailableReason = (reason: string): boolean =>
  reason === "core_missing" ||
  reason === "core_not_file" ||
  reason === "spawn_failed" ||
  reason === "timeout" ||
  reason === "ipc_disconnected" ||
  reason === "stale_epoch" ||
  reason === "missing_epoch";

export type NativeEngineErrorCode =
  | "engine_missing"
  | "spawn_failed"
  | "handshake_failed"
  | "core_unavailable"
  | "core_denied"
  | "stale_epoch"
  | "protocol_error"
  | "timeout"
  | "verification_failed";

export class NativeEngineError extends Error {
  readonly code: NativeEngineErrorCode;
  override readonly cause?: unknown;

  constructor(code: NativeEngineErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "NativeEngineError";
    this.code = code;
    this.cause = cause;
  }
}

export interface MediatedToolExecutionRecord {
  readonly callId: string;
  readonly name: string;
  readonly output: string;
  readonly error?: string | undefined;
  readonly advisoryRisk?: unknown;
  readonly receipt?: DeskGateReceipt | undefined;
}

export interface NativeEngineTurnResult {
  readonly sessionId: string;
  readonly text: string;
  readonly toolExecutions: ReadonlyArray<MediatedToolExecutionRecord>;
  readonly stoppedReason?: string | undefined;
}

export interface NativeEngineSendTurnInput {
  readonly caller: DeskGateCaller;
  readonly sessionId: string;
  readonly content: string;
  readonly auth?: DeskGateEffectAuth | undefined;
  readonly timeoutMs?: number | undefined;
  readonly toolTimeoutMs?: number | undefined;
  readonly onBeforeToolExecute?: (() => Effect.Effect<void>) | undefined;
}

export interface NativeEngineDirectEffectInput {
  readonly caller: DeskGateCaller;
  readonly effectClass: "fs.write" | "process.spawn";
  readonly target: string;
  readonly content?: string | undefined;
  readonly command?: string | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly waitForExit?: boolean | undefined;
  readonly auth?: DeskGateEffectAuth | undefined;
}

export interface NativeEngineServiceShape {
  readonly endpoint: string;
  readonly socketPath: string;
  readonly serverVersion: string;
  readonly enginePid: number;
  readonly isReady: Effect.Effect<boolean>;
  readonly ping: Effect.Effect<void, NativeEngineError>;
  readonly createSession: (options?: {
    readonly workingDir?: string;
    readonly systemPrompt?: string;
  }) => Effect.Effect<SessionInfo, NativeEngineError>;
  readonly listSessions: (options?: {
    readonly includeArchived?: boolean;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<SessionInfo>, NativeEngineError>;
  readonly getHistory: (
    sessionId: string,
  ) => Effect.Effect<ReadonlyArray<HistoryMessage>, NativeEngineError>;
  readonly sendTurn: (
    input: NativeEngineSendTurnInput,
  ) => Effect.Effect<NativeEngineTurnResult, NativeEngineError>;
  readonly cancelSession: (sessionId: string) => Effect.Effect<void, NativeEngineError>;
  readonly configureTools: (
    sessionId: string,
    tools: ToolConfiguration,
  ) => Effect.Effect<void, NativeEngineError>;
  readonly runtimeCommand: (input: {
    readonly sessionId: string;
    readonly command: RuntimeCommand;
    readonly args?: ReadonlyArray<string>;
  }) => Effect.Effect<
    { readonly data: Record<string, unknown>; readonly message: string },
    NativeEngineError
  >;
  readonly setContextCap: (
    sessionId: string,
    maxContextTokens: number | null,
  ) => Effect.Effect<
    { readonly maxContextTokens?: number | null; readonly effectiveBudget: number },
    NativeEngineError
  >;
  readonly compactSession: (
    sessionId: string,
  ) => Effect.Effect<{ readonly message: string }, NativeEngineError>;
  readonly transferSession: (sessionId: string) => Effect.Effect<SessionInfo, NativeEngineError>;
  readonly peekSession: (
    sessionId: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<HistoryMessage>, NativeEngineError>;
  readonly softInterrupt: (input: {
    readonly sessionId: string;
    readonly content: string;
    readonly urgent?: boolean;
    readonly clientId?: string;
  }) => Effect.Effect<void, NativeEngineError>;
  readonly cancelSoftInterrupts: (input: {
    readonly sessionId: string;
    readonly clientIds?: ReadonlyArray<string>;
  }) => Effect.Effect<
    { readonly cancelled: ReadonlyArray<string>; readonly not_queued: ReadonlyArray<string> },
    NativeEngineError
  >;
  readonly exportSessionSnapshot: (
    sessionId: string,
  ) => Effect.Effect<Record<string, unknown>, NativeEngineError>;
  readonly hydrateSessionSnapshot: (
    sessionId: string,
    snapshot: Record<string, unknown>,
  ) => Effect.Effect<
    { readonly session: SessionInfo; readonly restoredMessages: number },
    NativeEngineError
  >;
  readonly mediateToolCall: (input: {
    readonly sessionId: string;
    readonly caller: DeskGateCaller;
    readonly callId: string;
    readonly name: string;
    readonly rawArgs: Record<string, unknown>;
    readonly auth?: DeskGateEffectAuth | undefined;
    readonly toolTimeoutMs?: number;
    readonly onBeforeToolExecute?: (() => Effect.Effect<void>) | undefined;
  }) => Effect.Effect<
    MediatedToolExecutionRecord & {
      readonly truncated: boolean;
      readonly omittedBytes: number;
    },
    NativeEngineError
  >;
  /** Fail-closed Core mediation helper proving direct engine mutations cannot bypass Core. */
  readonly dispatchDirectEngineEffect: (input: NativeEngineDirectEffectInput) => Effect.Effect<
    {
      readonly receipt: DeskGateReceipt;
      readonly process?: {
        readonly sessionId: string;
        readonly shell: string;
        readonly state: string;
        readonly exitCode: number | null;
        readonly output: string;
      };
    },
    NativeEngineError
  >;
}

const toJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const IPC_PRECLAMP_MAX_BYTES = 512 * 1024;
const IPC_PRECLAMP_ERROR_BYTES = 16 * 1024;

function floorUtf8Boundary(buf: Buffer, maxOffset: number): number {
  let idx = Math.max(0, Math.min(maxOffset, buf.length));
  while (idx > 0 && idx < buf.length && (buf[idx]! & 0xc0) === 0x80) {
    idx -= 1;
  }
  return idx;
}

function ceilUtf8Boundary(buf: Buffer, minOffset: number): number {
  let idx = Math.max(0, Math.min(minOffset, buf.length));
  while (idx < buf.length && (buf[idx]! & 0xc0) === 0x80) {
    idx += 1;
  }
  return idx;
}

function clampIpcPayloadString(raw: string, maxBytes: number = IPC_PRECLAMP_MAX_BYTES): string {
  const buf = Buffer.from(raw, "utf8");
  const totalBytes = buf.length;
  if (totalBytes <= maxBytes) return raw;
  const notice = `\n... [host ipc pre-clamp: omitted from ${totalBytes} bytes; engine limit follows] ...\n`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, "utf8"));
  if (budget === 0) {
    return buf.subarray(0, floorUtf8Boundary(buf, maxBytes)).toString("utf8");
  }
  const headBudget = Math.floor((budget * 2) / 5);
  const tailBudget = budget - headBudget;
  const headEnd = floorUtf8Boundary(buf, headBudget);
  const tailStart = Math.max(headEnd, ceilUtf8Boundary(buf, totalBytes - tailBudget));
  return `${buf.subarray(0, headEnd).toString("utf8")}${notice}${buf.subarray(tailStart).toString("utf8")}`;
}

interface ActiveTurnState {
  readonly sessionId: string;
  stale: boolean;
  staleReason?: string | undefined;
}

function hasUnquotedShellBreakout(
  command: string,
  shellKind: ResolvedDeskGateShell["kind"],
): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\0" || ch === "\r" || ch === "\n") return true;
    if (ch === "\\" && quote !== "'") {
      if (shellKind !== "cmd" && shellKind !== "powershell" && shellKind !== "pwsh") {
        i++;
      }
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || (shellKind !== "cmd" && ch === "'")) {
      quote = ch;
      continue;
    }
    if (shellKind === "cmd" && ch === ")") return true;
    if (
      (shellKind === "sh" || shellKind === "bash" || shellKind === "zsh") &&
      (ch === "}" || ch === "#")
    ) {
      return true;
    }
    if ((shellKind === "pwsh" || shellKind === "powershell") && ch === "#") return true;
  }
  return quote !== null;
}

function wrapOneShotExitCommand(command: string, shellKind: ResolvedDeskGateShell["kind"]): string {
  const trimmed = command.replace(/[\r\n]+$/u, "").trim();
  if (trimmed.length === 0 || hasUnquotedShellBreakout(trimmed, shellKind)) {
    throw new NativeEngineError(
      "verification_failed",
      "Verification command rejected: empty, multiline, unbalanced quotes, or shell-grouping breakout detected.",
    );
  }
  if (shellKind === "pwsh" || shellKind === "powershell") {
    return `$global:LASTEXITCODE = $null; ${trimmed}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } elseif ($?) { exit 0 } else { exit 1 }`;
  }
  if (shellKind === "cmd") {
    return `(${trimmed}) && exit 0 || exit 1`;
  }
  return `{ ${trimmed}; }; exit $?`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ALLOWLISTED_ENGINE_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "ComSpec",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "ZAIN_SCRATCH_DIR",
]);

function buildSafeEngineChildEnv(hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWLISTED_ENGINE_ENV_KEYS) {
    const val = hostEnv[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

export class NativeEngineService extends Context.Service<
  NativeEngineService,
  NativeEngineServiceShape
>()("zain/nativeEngine/NativeEngineService") {
  static readonly layer = Layer.effect(
    NativeEngineService,
    Effect.gen(function* () {
      const processHost = yield* ProcessHost;
      const coreBridge = yield* CoreBridgeService;
      const deskGate = yield* DeskGateHost;
      const brainServiceOpt = yield* Effect.serviceOption(NativeEngineBrainService);
      const codeIndexOpt = yield* Effect.serviceOption(LocalCodeIndexService);
      const env = yield* HostProcess.Environment;
      const platform = yield* HostProcess.Platform;
      const runtimeServices = yield* Effect.context<never>();
      const runPromise = Effect.runPromiseWith(runtimeServices);
      const runFork = Effect.runForkWith(runtimeServices);

      const enginePath = yield* Effect.try({
        try: () => resolveZainEnginePath({ env, platform }),
        catch: (err) => {
          const msg =
            err instanceof ZainEnginePathError
              ? err.message
              : `failed to resolve zain-engine executable: ${String(err)}`;
          return new NativeEngineError("engine_missing", msg, err);
        },
      });

      const authToken = NodeCrypto.randomBytes(32).toString("hex");
      const runDir = NodePath.join(coreBridge.dataRoot, "run");
      NodeFS.mkdirSync(runDir, { recursive: true, mode: 0o700 });
      const socketPath = NodePath.join(
        runDir,
        `zain-engine-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}.sock`,
      );
      const endpoint = transportEndpoint(socketPath, platform);
      const childEnv = buildSafeEngineChildEnv(env);

      let closed = false;

      const handle: ContainedProcessHandle = yield* processHost
        .spawnContained({
          program: enginePath,
          args: ["--socket", socketPath, "--stdin-watchdog", "--auth-token-stdin"],
          cwd: NodeOS.tmpdir(),
          env: childEnv,
          clearEnv: true,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new NativeEngineError(
                "spawn_failed",
                `ProcessHost failed to spawn contained zain-engine: ${err.message}`,
                err,
              ),
          ),
        );

      yield* handle.writeStdin(`${authToken}\n`, false).pipe(
        Effect.mapError(
          (err) =>
            new NativeEngineError(
              "spawn_failed",
              `failed to deliver auth token to zain-engine over stdin: ${String(err)}`,
              err,
            ),
        ),
        Effect.tapError(() =>
          handle.terminate.pipe(Effect.andThen(handle.close.pipe(Effect.ignore)), Effect.ignore),
        ),
      );

      const cleanupProcessAndSocket = async (connectedClient: ZainEngineClient | null) => {
        closed = true;
        try {
          connectedClient?.close();
        } catch {
          // Best-effort client close.
        }
        try {
          await runPromise(handle.writeStdin(Buffer.alloc(0), true).pipe(Effect.ignore));
        } catch {
          // Best-effort stdin EOF to trigger --stdin-watchdog.
        }
        try {
          await runPromise(
            handle
              .wait(400)
              .pipe(
                Effect.andThen(handle.terminate.pipe(Effect.ignore)),
                Effect.andThen(handle.close.pipe(Effect.ignore)),
                Effect.ignore,
              ),
          );
        } catch {
          // Best-effort containment shutdown.
        }
        if (platform !== "win32") {
          try {
            NodeFS.rmSync(socketPath, { force: true });
          } catch {
            // Ignore socket cleanup failure.
          }
        }
      };

      const client: ZainEngineClient = yield* Effect.tryPromise({
        try: () =>
          ZainEngineClient.connect({
            socketPath,
            platform,
            authToken,
            clientName: "zain-server/0.1.0",
            connectTimeoutMs: 8_000,
            requestTimeoutMs: 15_000,
          }),
        catch: (err) =>
          new NativeEngineError(
            "handshake_failed",
            `failed to connect/authenticate to zain-engine at ${endpoint}: ${String(err)}`,
            err,
          ),
      }).pipe(Effect.tapError(() => Effect.promise(() => cleanupProcessAndSocket(null))));

      const activeTurns = new Map<string, ActiveTurnState>();
      const grantedSessionIdsByGrantId = new Map<string, Set<string>>();

      const invalidateSessions = (sessionIds: ReadonlySet<string> | null, reason: string) => {
        for (const [sessionId, turn] of activeTurns.entries()) {
          if (sessionIds !== null && !sessionIds.has(sessionId)) {
            continue;
          }
          turn.stale = true;
          turn.staleReason = reason;
          runFork(Effect.tryPromise(() => client.cancel(sessionId)).pipe(Effect.ignore));
        }
      };

      const invalidateAllTurns = (reason: string) => {
        invalidateSessions(null, reason);
      };

      const unsubServiceClose = client.onClose((err) => {
        closed = true;
        invalidateAllTurns(`engine_disconnected:${String(err ?? "eof")}`);
        recordNativeEngineDaemonState({
          daemonRunning: false,
          engineBinaryFound: false,
          coreMediationEnforced: false,
          fencingEpoch: null,
        });
      });

      const unregisterGrantInvalidator = registerAdapterGrantInvalidator({
        id: `native-engine:${process.pid}:${NodeCrypto.randomBytes(4).toString("hex")}`,
        provider: "native-engine",
        principalPrefixes: ["native-engine:"],
        evictGrant: (grantId) => {
          const affected = grantedSessionIdsByGrantId.get(grantId);
          if (!affected || affected.size === 0) {
            return false;
          }
          grantedSessionIdsByGrantId.delete(grantId);
          invalidateSessions(affected, `grant_revoked:${grantId}`);
          return true;
        },
        evictAllScopedGrants: () => {
          grantedSessionIdsByGrantId.clear();
          invalidateAllTurns("fencing_epoch_or_grant_invalidated");
        },
        restartStandaloneSession: (detail) =>
          Effect.sync(() => {
            invalidateAllTurns(detail);
          }),
      });

      const initialMediationEnforced = yield* coreBridge.isMediationEnforced;
      const initialFencingEpoch = yield* coreBridge.fencingEpoch;
      recordNativeEngineDaemonState({
        daemonRunning: true,
        engineBinaryFound: true,
        coreMediationEnforced: initialMediationEnforced,
        fencingEpoch: initialFencingEpoch,
        env,
        platform,
      });

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          unsubServiceClose();
          unregisterGrantInvalidator();
          recordNativeEngineDaemonState({
            daemonRunning: false,
            engineBinaryFound: false,
            coreMediationEnforced: false,
            fencingEpoch: null,
          });
          await cleanupProcessAndSocket(client);
        }),
      );

      const executeMediatedToolCall = Effect.fn("NativeEngineService.executeMediatedToolCall")(
        function* (input: {
          readonly caller: DeskGateCaller;
          readonly turn: ActiveTurnState;
          readonly startEpoch: number | null;
          readonly mediationEnforced: boolean;
          readonly callId: string;
          readonly name: string;
          readonly rawArgs: Record<string, unknown>;
          readonly auth?: DeskGateEffectAuth | undefined;
          readonly toolTimeoutMs: number;
          readonly reportViaToolResult?: boolean | undefined;
          readonly onBeforeToolExecute?: (() => Effect.Effect<void>) | undefined;
        }): Effect.fn.Return<MediatedToolExecutionRecord, NativeEngineError> {
          if (input.onBeforeToolExecute !== undefined) {
            yield* input.onBeforeToolExecute();
          }

          const advisoryRisk = input.rawArgs._zain_advisory_risk;
          const sanitizedArgs: Record<string, unknown> = { ...input.rawArgs };
          delete sanitizedArgs._zain_advisory_risk;

          const checkEpochValid = Effect.gen(function* () {
            if (input.turn.stale) {
              return yield* Effect.fail(
                new NativeEngineError(
                  "stale_epoch",
                  input.turn.staleReason ?? "fencing_epoch invalidated mid-turn",
                ),
              );
            }
            const currentEpoch = yield* coreBridge.fencingEpoch;
            if (
              input.mediationEnforced &&
              (currentEpoch === null ||
                input.startEpoch === null ||
                currentEpoch !== input.startEpoch)
            ) {
              return yield* Effect.fail(
                new NativeEngineError(
                  "stale_epoch",
                  `fencing_epoch mismatch (start=${String(input.startEpoch)}, current=${String(currentEpoch)})`,
                ),
              );
            }
          });

          const epochCheckBefore = yield* Effect.result(checkEpochValid);
          if (epochCheckBefore._tag === "Failure") {
            if (input.reportViaToolResult !== false) {
              yield* Effect.tryPromise(() =>
                client.sendToolResult({
                  sessionId: input.turn.sessionId,
                  callId: input.callId,
                  output: "",
                  error: epochCheckBefore.failure.message,
                }),
              ).pipe(Effect.ignore);
            }
            return yield* Effect.fail(epochCheckBefore.failure);
          }

          const authFields: DeskGateEffectAuth = input.auth ?? {};

          let output = "";
          let toolError: string | undefined;
          let receipt: DeskGateReceipt | undefined;

          const runDeskGate = Effect.gen(function* () {
            switch (input.name) {
              case "fs_read":
              case "read_file": {
                const pathVal = sanitizedArgs.path;
                if (typeof pathVal !== "string" || pathVal.trim().length === 0) {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "fs_read requires non-empty string 'path'",
                  });
                }
                const res = yield* deskGate.readFileBytes(input.caller, {
                  path: pathVal,
                  ...authFields,
                });
                receipt = res.receipt;
                return Buffer.from(res.bytes).toString("utf8");
              }
              case "fs_write":
              case "write_file": {
                const pathVal = sanitizedArgs.path;
                const contentVal = sanitizedArgs.content;
                const modeVal = sanitizedArgs.mode === "append" ? "append" : "rewrite";
                if (typeof pathVal !== "string" || typeof contentVal !== "string") {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "fs_write requires string 'path' and 'content'",
                  });
                }
                const res = yield* deskGate.writeFileText(input.caller, {
                  path: pathVal,
                  content: contentVal,
                  mode: modeVal,
                  effectClass: "fs.write",
                  ...authFields,
                });
                receipt = res.receipt;
                return encodeUnknownJson({
                  resolvedPath: res.resolvedPath,
                  bytesWritten: res.bytesWritten,
                });
              }
              case "fs_list":
              case "list_directory": {
                const pathVal = typeof sanitizedArgs.path === "string" ? sanitizedArgs.path : ".";
                const res = yield* deskGate.listDirectory(input.caller, {
                  path: pathVal,
                  ...authFields,
                });
                receipt = res.receipt;
                return encodeUnknownJson(res.entries);
              }
              case "search_text":
              case "find_files": {
                const pathVal = typeof sanitizedArgs.path === "string" ? sanitizedArgs.path : ".";
                const rawPattern =
                  typeof sanitizedArgs.pattern === "string"
                    ? sanitizedArgs.pattern
                    : typeof sanitizedArgs.query === "string"
                      ? sanitizedArgs.query
                      : "";
                if (input.name === "search_text" && rawPattern.trim().length === 0) {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "search_text requires non-empty string 'pattern' or 'query'",
                  });
                }
                const searchType = input.name === "find_files" ? "files" : "content";
                const maxResults =
                  typeof sanitizedArgs.max_results === "number" &&
                  Number.isFinite(sanitizedArgs.max_results)
                    ? Math.max(1, Math.min(100, Math.floor(sanitizedArgs.max_results)))
                    : 30;
                const res = yield* deskGate.startSearch(input.caller, {
                  path: pathVal,
                  pattern: rawPattern,
                  searchType,
                  maxResults,
                  ignoreCase: true,
                  literalSearch: true,
                  ...(typeof sanitizedArgs.file_pattern === "string"
                    ? { filePattern: sanitizedArgs.file_pattern }
                    : {}),
                  ...authFields,
                });
                receipt = res.receipt;
                return encodeUnknownJson({
                  results: res.results,
                  totalResults: res.totalResults,
                  truncated: res.truncated,
                });
              }
              case "exec":
              case "shell":
              case "start_process": {
                const commandVal = sanitizedArgs.command;
                if (typeof commandVal !== "string" || commandVal.trim().length === 0) {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "exec requires non-empty string 'command'",
                  });
                }
                if (
                  isPlainRecord(advisoryRisk) &&
                  (advisoryRisk.is_absolute_deny === true || advisoryRisk.level === "catastrophic")
                ) {
                  return yield* new DeskGateError({
                    code: "core_denied",
                    message:
                      "Blocked by escalatory catastrophic command-risk gate (zain-command-risk).",
                  });
                }
                // Non-catastrophic advisory risk from zain-command-risk NEVER loosens
                // CorePolicyCompiler, MANDATORY_CRITICAL_SCOPES, or caller.runtimeMode.
                const res = yield* deskGate.startProcess(input.caller, {
                  command: commandVal,
                  timeoutMs: input.toolTimeoutMs,
                  ...(typeof sanitizedArgs.cwd === "string" ? { cwd: sanitizedArgs.cwd } : {}),
                  ...authFields,
                });
                receipt = res.receipt;
                return encodeUnknownJson({
                  sessionId: res.sessionId,
                  pid: res.pid,
                  state: res.state,
                  exitCode: res.exitCode,
                  output: res.output,
                });
              }
              case "brain_query": {
                if (Option.isNone(brainServiceOpt)) {
                  return yield* new DeskGateError({
                    code: "core_denied",
                    message: "brain_query unavailable: NativeEngineBrainService is not mounted",
                  });
                }
                const queryVal = sanitizedArgs.query;
                if (typeof queryVal !== "string" || queryVal.trim().length === 0) {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "brain_query requires non-empty string 'query'",
                  });
                }
                const limit =
                  typeof sanitizedArgs.limit === "number" && Number.isFinite(sanitizedArgs.limit)
                    ? sanitizedArgs.limit
                    : 10;
                const category =
                  typeof sanitizedArgs.category === "string" ? sanitizedArgs.category : undefined;
                const res = yield* brainServiceOpt.value
                  .searchMemories({
                    projectId: input.caller.projectId,
                    query: queryVal.trim(),
                    limit,
                    ...(category !== undefined ? { category } : {}),
                  })
                  .pipe(
                    Effect.mapError(
                      (err) =>
                        new DeskGateError({
                          code: "core_denied",
                          message: err.message,
                        }),
                    ),
                  );
                return encodeUnknownJson(res);
              }
              case "brain_record": {
                if (Option.isNone(brainServiceOpt)) {
                  return yield* new DeskGateError({
                    code: "core_denied",
                    message: "brain_record unavailable: NativeEngineBrainService is not mounted",
                  });
                }
                const idVal = sanitizedArgs.id;
                const contentVal = sanitizedArgs.content;
                const categoryVal =
                  typeof sanitizedArgs.category === "string" &&
                  sanitizedArgs.category.trim().length > 0
                    ? sanitizedArgs.category.trim()
                    : "architecture";
                const trustVal =
                  typeof sanitizedArgs.trust === "string" && sanitizedArgs.trust.trim().length > 0
                    ? sanitizedArgs.trust.trim()
                    : "agent_observed";
                if (
                  typeof idVal !== "string" ||
                  idVal.trim().length === 0 ||
                  typeof contentVal !== "string" ||
                  contentVal.trim().length === 0
                ) {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "brain_record requires non-empty string 'id' and 'content'",
                  });
                }
                const trimmedId = idVal.trim();
                const tags = Array.isArray(sanitizedArgs.tags)
                  ? sanitizedArgs.tags.filter((t): t is string => typeof t === "string")
                  : [];

                const coreAvailable = yield* coreBridge.isAvailable;
                if (input.mediationEnforced && !coreAvailable) {
                  return yield* new DeskGateError({
                    code: "core_unavailable",
                    message: "Zain Core is unavailable; brain_record fails closed",
                  });
                }

                if (input.mediationEnforced || coreAvailable) {
                  let resolvedGrantId: string | undefined =
                    input.auth?.approvalGrantId ?? input.caller.coreGrantId;
                  if (input.auth?.webAuthnAssertion !== undefined) {
                    const assertion = input.auth.webAuthnAssertion;
                    const submitResult = yield* coreBridge
                      .submitApproval({
                        op: "resolve",
                        projectId: input.caller.projectId,
                        proposalId: assertion.proposalId,
                        decision: "ALLOW",
                        ...(assertion.challengeId !== undefined
                          ? { challengeId: assertion.challengeId }
                          : {}),
                        assertion: {
                          credentialId: assertion.credentialId,
                          authenticatorDataB64: assertion.authenticatorData,
                          clientDataJsonB64: assertion.clientDataJSON,
                          signatureB64: assertion.signature,
                        },
                      })
                      .pipe(
                        Effect.mapError(
                          (err) =>
                            new DeskGateError({
                              code: isCoreBridgeUnavailableReason(err.reason)
                                ? "core_unavailable"
                                : "assertion_invalid",
                              message: `WebAuthn assertion rejected by Core: ${err.message}`,
                            }),
                        ),
                      );
                    if (submitResult.decision !== "ALLOW" || !submitResult.grantId) {
                      return yield* new DeskGateError({
                        code: "assertion_invalid",
                        message: `Core did not mint grant for assertion (decision=${submitResult.decision ?? "none"}).`,
                      });
                    }
                    resolvedGrantId = submitResult.grantId;
                  }

                  const exactTarget = `brain://${input.caller.projectId}/${trimmedId}`;
                  const inputDigest = NodeCrypto.createHash("sha256")
                    .update(
                      encodeUnknownJson({
                        projectId: input.caller.projectId,
                        id: trimmedId,
                        category: categoryVal,
                        trust: trustVal,
                        content: contentVal,
                        tags,
                      }),
                    )
                    .digest("hex");
                  const permissionMode: "manual" | "auto" | "skip" =
                    input.caller.runtimeMode === "full-access"
                      ? "skip"
                      : input.caller.runtimeMode === "auto" ||
                          input.caller.runtimeMode === "auto-accept-edits"
                        ? "auto"
                        : "manual";
                  const logicalOperationId = `dg-${NodeCrypto.randomUUID()}`;

                  const proposal = yield* coreBridge
                    .proposeEffect({
                      projectId: input.caller.projectId,
                      logicalOperationId,
                      effectClass: "brain.record",
                      exactTarget,
                      inputDigest,
                      principalId: input.caller.principalId,
                      missionId: input.caller.missionId,
                      attemptId: `att-${NodeCrypto.randomUUID()}`,
                      mediation: "MEDIATED",
                      permissionMode,
                      scopes:
                        input.caller.clientKind === "outside-mcp" ? ["outside_mcp_write"] : [],
                      ...(resolvedGrantId !== undefined
                        ? { authorizationGrantId: resolvedGrantId }
                        : {}),
                    })
                    .pipe(
                      Effect.mapError(
                        (err) =>
                          new DeskGateError({
                            code: isCoreBridgeUnavailableReason(err.reason)
                              ? "core_unavailable"
                              : "core_denied",
                            message: err.message,
                          }),
                      ),
                    );

                  const resolvedOpId = proposal.logicalOperationId ?? logicalOperationId;
                  if (proposal.decision !== "ALLOW") {
                    const code =
                      proposal.decision === "REQUIRE_APPROVAL"
                        ? "approval_required"
                        : "core_denied";
                    return yield* new DeskGateError({
                      code,
                      message:
                        proposal.policyReason ??
                        `Zain Core ${proposal.decision} brain.record on ${exactTarget}`,
                      ...(proposal.proposalId !== undefined
                        ? { proposalId: proposal.proposalId }
                        : proposal.grantId
                          ? { proposalId: proposal.grantId }
                          : {}),
                      ...(resolvedOpId ? { logicalOperationId: resolvedOpId } : {}),
                    });
                  }

                  const dispatch = yield* coreBridge
                    .dispatchEffect({
                      projectId: input.caller.projectId,
                      grantId: proposal.grantId,
                      executionIdentity: `native-engine:${input.caller.missionId}`,
                      expectedLogicalOperationId: resolvedOpId,
                      expectedEffectClass: "brain.record",
                      expectedExactTarget: exactTarget,
                      expectedInputDigest: inputDigest,
                    })
                    .pipe(
                      Effect.mapError(
                        (err) =>
                          new DeskGateError({
                            code: isCoreBridgeUnavailableReason(err.reason)
                              ? "core_unavailable"
                              : "core_denied",
                            message: err.message,
                            logicalOperationId: resolvedOpId,
                          }),
                      ),
                    );

                  const savedExit = yield* Effect.exit(
                    brainServiceOpt.value.upsertMemory({
                      id: trimmedId,
                      projectId: input.caller.projectId,
                      category: categoryVal,
                      trust: trustVal,
                      content: contentVal,
                      tags,
                      ...(typeof sanitizedArgs.source === "string"
                        ? { source: sanitizedArgs.source }
                        : {}),
                    }),
                  );

                  if (savedExit._tag === "Failure") {
                    yield* coreBridge
                      .reportEffect({
                        projectId: input.caller.projectId,
                        dispatchId: dispatch.dispatchId,
                        outcome: "NOT_APPLIED",
                      })
                      .pipe(Effect.ignore);
                    return yield* new DeskGateError({
                      code: "execution_failed",
                      message: `brain_record persistence failed: ${String(savedExit.cause)}`,
                      logicalOperationId: resolvedOpId,
                    });
                  }

                  const saved = savedExit.value;
                  const serializedSaved = encodeUnknownJson(saved);
                  const postconditionDigest = NodeCrypto.createHash("sha256")
                    .update(serializedSaved)
                    .digest("hex");
                  yield* coreBridge
                    .reportEffect({
                      projectId: input.caller.projectId,
                      dispatchId: dispatch.dispatchId,
                      outcome: "APPLIED",
                      postconditionDigest,
                    })
                    .pipe(
                      Effect.mapError(
                        (err) =>
                          new DeskGateError({
                            code: isCoreBridgeUnavailableReason(err.reason)
                              ? "core_unavailable"
                              : "core_denied",
                            message: err.message,
                            logicalOperationId: resolvedOpId,
                          }),
                      ),
                    );

                  receipt = {
                    decision: proposal.decision,
                    grantId: proposal.grantId,
                    dispatchId: dispatch.dispatchId,
                    logicalOperationId: resolvedOpId,
                    replayClass: proposal.replayClass,
                  };
                  return serializedSaved;
                }

                if (
                  input.caller.runtimeMode === "approval-required" &&
                  !input.auth?.approvalGrantId &&
                  !input.caller.coreGrantId
                ) {
                  return yield* new DeskGateError({
                    code: "approval_required",
                    message: "brain_record requires Core grant when runtimeMode=approval-required",
                  });
                }

                const saved = yield* brainServiceOpt.value
                  .upsertMemory({
                    id: trimmedId,
                    projectId: input.caller.projectId,
                    category: categoryVal,
                    trust: trustVal,
                    content: contentVal,
                    tags,
                    ...(typeof sanitizedArgs.source === "string"
                      ? { source: sanitizedArgs.source }
                      : {}),
                  })
                  .pipe(
                    Effect.mapError(
                      (err) =>
                        new DeskGateError({
                          code: "core_denied",
                          message: err.message,
                        }),
                    ),
                  );
                return encodeUnknownJson(saved);
              }
              case "repo_map": {
                if (Option.isNone(codeIndexOpt)) {
                  return yield* new DeskGateError({
                    code: "core_denied",
                    message: "repo_map unavailable: LocalCodeIndexService is not mounted",
                  });
                }
                const codeIndex = codeIndexOpt.value;
                const res = yield* Effect.tryPromise({
                  try: async () => {
                    if (!codeIndex.hasBuiltIndex(input.caller.workspaceRoot)) {
                      await codeIndex.buildIndex({ cwd: input.caller.workspaceRoot });
                    }
                    return await codeIndex.getRepoMap({
                      cwd: input.caller.workspaceRoot,
                      ...(typeof sanitizedArgs.query === "string"
                        ? { query: sanitizedArgs.query }
                        : {}),
                      ...(Array.isArray(sanitizedArgs.focus_paths)
                        ? {
                            focusPaths: sanitizedArgs.focus_paths.filter(
                              (p): p is string => typeof p === "string",
                            ),
                          }
                        : {}),
                      ...(typeof sanitizedArgs.max_files === "number"
                        ? { maxFiles: sanitizedArgs.max_files }
                        : {}),
                      ...(typeof sanitizedArgs.max_chars === "number"
                        ? { maxChars: sanitizedArgs.max_chars }
                        : {}),
                    });
                  },
                  catch: (err) =>
                    new DeskGateError({
                      code: "core_denied",
                      message: `repo_map failed: ${err instanceof Error ? err.message : String(err)}`,
                    }),
                });
                return encodeUnknownJson(res);
              }
              case "symbol_impact": {
                if (Option.isNone(codeIndexOpt)) {
                  return yield* new DeskGateError({
                    code: "core_denied",
                    message: "symbol_impact unavailable: LocalCodeIndexService is not mounted",
                  });
                }
                const targetPath =
                  typeof sanitizedArgs.target_path === "string" &&
                  sanitizedArgs.target_path.trim().length > 0
                    ? sanitizedArgs.target_path.trim()
                    : undefined;
                const symbolName =
                  typeof sanitizedArgs.symbol_name === "string" &&
                  sanitizedArgs.symbol_name.trim().length > 0
                    ? sanitizedArgs.symbol_name.trim()
                    : undefined;
                if (targetPath === undefined && symbolName === undefined) {
                  return yield* new DeskGateError({
                    code: "invalid_argument",
                    message: "symbol_impact requires non-empty 'target_path' or 'symbol_name'",
                  });
                }
                const codeIndex = codeIndexOpt.value;
                const res = yield* Effect.tryPromise({
                  try: async () => {
                    if (!codeIndex.hasBuiltIndex(input.caller.workspaceRoot)) {
                      await codeIndex.buildIndex({ cwd: input.caller.workspaceRoot });
                    }
                    return await codeIndex.analyzeImpact({
                      cwd: input.caller.workspaceRoot,
                      ...(targetPath !== undefined ? { targetPath } : {}),
                      ...(symbolName !== undefined ? { symbolName } : {}),
                      ...(typeof sanitizedArgs.max_depth === "number"
                        ? { maxDepth: sanitizedArgs.max_depth }
                        : {}),
                      ...(typeof sanitizedArgs.limit === "number"
                        ? { limit: sanitizedArgs.limit }
                        : {}),
                    });
                  },
                  catch: (err) =>
                    new DeskGateError({
                      code: "core_denied",
                      message: `symbol_impact failed: ${err instanceof Error ? err.message : String(err)}`,
                    }),
                });
                return encodeUnknownJson(res);
              }
              default:
                return yield* new DeskGateError({
                  code: "core_denied",
                  message: `denied unknown/unmediated engine tool '${input.name}' (fail-closed)`,
                });
            }
          });

          const outcome = yield* Effect.result(runDeskGate);

          const epochCheckAfter = yield* Effect.result(checkEpochValid);
          if (epochCheckAfter._tag === "Failure") {
            if (input.reportViaToolResult !== false) {
              yield* Effect.tryPromise(() =>
                client.sendToolResult({
                  sessionId: input.turn.sessionId,
                  callId: input.callId,
                  output: "",
                  error: epochCheckAfter.failure.message,
                }),
              ).pipe(Effect.ignore);
            }
            return yield* Effect.fail(epochCheckAfter.failure);
          }

          if (outcome._tag === "Success") {
            output = outcome.success;
          } else {
            const err = outcome.failure;
            toolError = `${err.code}: ${err.message}`;
          }

          if (receipt?.decision === "ALLOW" && receipt.grantId) {
            let sessionsForGrant = grantedSessionIdsByGrantId.get(receipt.grantId);
            if (!sessionsForGrant) {
              sessionsForGrant = new Set<string>();
              grantedSessionIdsByGrantId.set(receipt.grantId, sessionsForGrant);
            }
            sessionsForGrant.add(input.turn.sessionId);
            recordGrantUsage({
              grantId: receipt.grantId,
              principalId: input.caller.principalId,
              providerSessionId: input.turn.sessionId,
            });
          }

          if (input.reportViaToolResult !== false) {
            const clampedOutput = clampIpcPayloadString(output);
            const clampedError =
              toolError !== undefined
                ? clampIpcPayloadString(toolError, IPC_PRECLAMP_ERROR_BYTES)
                : undefined;
            yield* Effect.tryPromise({
              try: () =>
                client.sendToolResult({
                  sessionId: input.turn.sessionId,
                  callId: input.callId,
                  output: clampedOutput,
                  ...(clampedError !== undefined ? { error: clampedError } : {}),
                }),
              catch: (err) =>
                new NativeEngineError(
                  "protocol_error",
                  `failed to report ToolResult to zain-engine: ${String(err)}`,
                  err,
                ),
            });
          }

          return {
            callId: input.callId,
            name: input.name,
            output,
            ...(toolError !== undefined ? { error: toolError } : {}),
            ...(advisoryRisk !== undefined ? { advisoryRisk } : {}),
            ...(receipt !== undefined ? { receipt } : {}),
          };
        },
      );

      const createSession = Effect.fn("NativeEngineService.createSession")(
        (options?: { readonly workingDir?: string; readonly systemPrompt?: string }) =>
          Effect.tryPromise({
            try: () => client.createSession(options),
            catch: (err) =>
              new NativeEngineError("protocol_error", `createSession failed: ${String(err)}`, err),
          }).pipe(
            Effect.tap((session) =>
              Effect.sync(() => {
                recordNativeEngineSessionSnapshot({
                  sessionId: session.session_id,
                  ...(session.title !== undefined ? { title: session.title } : {}),
                  status: session.status,
                });
              }),
            ),
          ),
      );

      const listSessions = Effect.fn("NativeEngineService.listSessions")(
        (options?: { readonly includeArchived?: boolean; readonly limit?: number }) =>
          Effect.tryPromise({
            try: () => client.listSessions(options),
            catch: (err) =>
              new NativeEngineError("protocol_error", `listSessions failed: ${String(err)}`, err),
          }),
      );

      const getHistory = Effect.fn("NativeEngineService.getHistory")((sessionId: string) =>
        Effect.tryPromise({
          try: () => client.getHistory(sessionId),
          catch: (err) =>
            new NativeEngineError("protocol_error", `getHistory failed: ${String(err)}`, err),
        }),
      );

      const cancelSession = Effect.fn("NativeEngineService.cancelSession")((sessionId: string) =>
        Effect.tryPromise({
          try: () => client.cancel(sessionId),
          catch: (err) =>
            new NativeEngineError("protocol_error", `cancel failed: ${String(err)}`, err),
        }),
      );

      const sendTurn = Effect.fn("NativeEngineService.sendTurn")(function* (
        input: NativeEngineSendTurnInput,
      ) {
        const mediationEnforced = yield* coreBridge.isMediationEnforced;
        const startEpoch = yield* coreBridge.fencingEpoch;
        if (mediationEnforced && startEpoch === null) {
          return yield* Effect.fail(
            new NativeEngineError(
              "core_unavailable",
              "Trusted Core fencing_epoch is required before starting engine turn",
            ),
          );
        }

        if (activeTurns.has(input.sessionId)) {
          return yield* Effect.fail(
            new NativeEngineError(
              "protocol_error",
              `concurrent sendTurn rejected for session ${input.sessionId}`,
            ),
          );
        }

        const turnState: ActiveTurnState = {
          sessionId: input.sessionId,
          stale: false,
        };
        activeTurns.set(input.sessionId, turnState);

        const toolExecutions: MediatedToolExecutionRecord[] = [];
        let accumulatedText = "";
        let stoppedReason: string | undefined;
        let cancelAndCleanup = () => {};

        return yield* Effect.tryPromise({
          try: () =>
            new Promise<NativeEngineTurnResult>((resolve, reject) => {
              let settled = false;
              let inFlightTools: Promise<void> = Promise.resolve();
              const timeoutMs = input.timeoutMs ?? 20_000;
              const timer = setTimeout(() => {
                turnState.stale = true;
                turnState.staleReason = `turn timeout after ${timeoutMs}ms`;
                void client.cancel(input.sessionId).catch(() => {});
                finishErr(
                  new NativeEngineError("timeout", `engine turn timed out after ${timeoutMs}ms`),
                );
              }, timeoutMs);

              const disposeListeners = () => {
                clearTimeout(timer);
                unsubscribe();
                unsubscribeClose();
              };

              cancelAndCleanup = () => {
                if (settled) return;
                settled = true;
                turnState.stale = true;
                turnState.staleReason = "turn fiber interrupted";
                disposeListeners();
                void client.cancel(input.sessionId).catch(() => {});
              };

              const finishOk = (val: NativeEngineTurnResult) => {
                if (settled) return;
                settled = true;
                disposeListeners();
                resolve(val);
              };

              const finishErr = (err: Error) => {
                if (settled) return;
                settled = true;
                disposeListeners();
                reject(err);
              };

              const unsubscribeClose = client.onClose((err) => {
                finishErr(
                  new NativeEngineError(
                    "protocol_error",
                    `engine connection closed during turn: ${String(err ?? "eof")}`,
                  ),
                );
              });

              const unsubscribe = client.onEvent((frame: ServerFrame) => {
                if (!("session_id" in frame) || frame.session_id !== input.sessionId) {
                  return;
                }
                if (frame.ev === "text_delta") {
                  accumulatedText += frame.text;
                } else if (frame.ev === "turn_stopped") {
                  stoppedReason = frame.reason;
                } else if (frame.ev === "tool_call") {
                  const rawArgs = isPlainRecord(frame.input) ? frame.input : {};
                  inFlightTools = inFlightTools
                    .then(() => {
                      if (settled || turnState.stale) {
                        return undefined;
                      }
                      return runPromise(
                        executeMediatedToolCall({
                          caller: input.caller,
                          turn: turnState,
                          startEpoch,
                          mediationEnforced,
                          callId: frame.call_id,
                          name: frame.name,
                          rawArgs,
                          auth: input.auth,
                          toolTimeoutMs: input.toolTimeoutMs ?? 5_000,
                          onBeforeToolExecute: input.onBeforeToolExecute,
                        }),
                      );
                    })
                    .then((record) => {
                      if (record !== undefined) {
                        toolExecutions.push(record);
                      }
                    })
                    .catch((err) => {
                      finishErr(
                        err instanceof Error
                          ? err
                          : new NativeEngineError("stale_epoch", String(err), err),
                      );
                    });
                } else if (frame.ev === "turn_done") {
                  void inFlightTools.then(() => {
                    if (turnState.stale) {
                      finishErr(
                        new NativeEngineError(
                          "stale_epoch",
                          turnState.staleReason ?? "fencing_epoch invalidated during turn",
                        ),
                      );
                      return;
                    }
                    finishOk({
                      sessionId: input.sessionId,
                      text: accumulatedText,
                      toolExecutions,
                      ...(stoppedReason !== undefined ? { stoppedReason } : {}),
                    });
                  });
                }
              });

              void client.sendMessage(input.sessionId, input.content).catch((err) => {
                finishErr(
                  new NativeEngineError(
                    "protocol_error",
                    `sendMessage failed: ${String(err)}`,
                    err,
                  ),
                );
              });
            }),
          catch: (err) =>
            err instanceof NativeEngineError
              ? err
              : new NativeEngineError("protocol_error", String(err), err),
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              cancelAndCleanup();
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (activeTurns.get(input.sessionId) === turnState) {
                activeTurns.delete(input.sessionId);
              }
            }),
          ),
        );
      });

      const dispatchDirectEngineEffect = Effect.fn(
        "NativeEngineService.dispatchDirectEngineEffect",
      )(function* (input: NativeEngineDirectEffectInput) {
        if (input.effectClass === "fs.write") {
          const res = yield* deskGate
            .writeFileText(input.caller, {
              path: input.target,
              content: input.content ?? "",
              mode: "rewrite",
              effectClass: "fs.write",
              ...input.auth,
            })
            .pipe(
              Effect.mapError((err) => {
                const code: NativeEngineErrorCode =
                  err.code === "core_unavailable" ? "core_unavailable" : "core_denied";
                return new NativeEngineError(code, err.message, err);
              }),
            );
          return { receipt: res.receipt };
        }
        const rawCommand = input.command ?? input.target;
        const oneShotRequestedShell = platform === "win32" ? (env.ComSpec ?? "cmd.exe") : undefined;
        const resolvedShell =
          input.waitForExit === true
            ? yield* Effect.try({
                try: () =>
                  resolveDeskGateShell({
                    requestedShell: oneShotRequestedShell,
                    platform,
                    env,
                  }),
                catch: (err) =>
                  new NativeEngineError(
                    "verification_failed",
                    `Failed to resolve verification shell: ${err instanceof Error ? err.message : String(err)}`,
                    err,
                  ),
              })
            : null;
        const launchCommand =
          resolvedShell !== null
            ? yield* Effect.try({
                try: () => wrapOneShotExitCommand(rawCommand, resolvedShell.kind),
                catch: (err) =>
                  err instanceof NativeEngineError
                    ? err
                    : new NativeEngineError("verification_failed", String(err), err),
              })
            : rawCommand;
        const waitTimeoutMs = input.timeoutMs ?? 5_000;

        const res = yield* deskGate
          .startProcess(input.caller, {
            command: launchCommand,
            timeoutMs: waitTimeoutMs,
            ...(resolvedShell !== null ? { shell: resolvedShell.shell } : {}),
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            ...input.auth,
          })
          .pipe(
            Effect.mapError((err) => {
              const code: NativeEngineErrorCode =
                err.code === "core_unavailable" ? "core_unavailable" : "core_denied";
              return new NativeEngineError(code, err.message, err);
            }),
          );

        let procState: string = res.state;
        let procExitCode: number | null = res.exitCode;
        let procOutput: string = res.output;

        if (input.waitForExit === true) {
          let nowMs = yield* Clock.currentTimeMillis;
          const deadline = nowMs + waitTimeoutMs;
          while (procState !== "exited" && nowMs < deadline) {
            const remainingMs = Math.max(50, Math.min(500, deadline - nowMs));
            const poll = yield* deskGate
              .readProcessOutput(input.caller, {
                sessionId: res.sessionId,
                timeoutMs: remainingMs,
              })
              .pipe(
                Effect.mapError((err) => {
                  const code: NativeEngineErrorCode =
                    err.code === "core_unavailable" ? "core_unavailable" : "core_denied";
                  return new NativeEngineError(code, err.message, err);
                }),
              );
            procState = poll.state;
            procExitCode = poll.exitCode;
            if (poll.output.length > 0) {
              procOutput = poll.output;
            }
            nowMs = yield* Clock.currentTimeMillis;
            if (procState !== "exited" && nowMs < deadline) {
              yield* Effect.sleep(Duration.millis(40));
              nowMs = yield* Clock.currentTimeMillis;
            }
          }

          if (procState !== "exited") {
            yield* deskGate
              .forceTerminate(input.caller, {
                sessionId: res.sessionId,
                ...input.auth,
              })
              .pipe(Effect.ignore);
            return yield* Effect.fail(
              new NativeEngineError(
                "timeout",
                `Verification command did not exit within ${waitTimeoutMs} ms (state=${procState})`,
              ),
            );
          }

          if (procExitCode !== 0) {
            return yield* Effect.fail(
              new NativeEngineError(
                "verification_failed",
                `Verification process exited with non-zero status ${String(procExitCode)}`,
              ),
            );
          }
        }

        return {
          receipt: res.receipt,
          process: {
            sessionId: res.sessionId,
            shell: res.shell,
            state: procState,
            exitCode: procExitCode,
            output: procOutput,
          },
        };
      });

      const runtimeCommand = Effect.fn("NativeEngineService.runtimeCommand")(function* (input: {
        readonly sessionId: string;
        readonly command: RuntimeCommand;
        readonly args?: ReadonlyArray<string>;
      }) {
        const res = yield* Effect.tryPromise({
          try: () => client.runtimeCommand(input.sessionId, input.command, input.args),
          catch: (err) =>
            new NativeEngineError("protocol_error", `runtimeCommand failed: ${String(err)}`, err),
        });
        if (input.command === "context") {
          const subcommand = input.args?.[0] ?? "status";
          if (subcommand === "status" || subcommand === "record_usage") {
            recordNativeEngineSessionSnapshot({
              sessionId: input.sessionId,
              tokensEstimate: Number(res.data.actual_input_tokens ?? res.data.tokens_estimate ?? 0),
              effectiveBudget: Number(res.data.effective_budget ?? 128_000),
              utilizationPct: Number(res.data.utilization_pct ?? 0),
              compactionCount: Number(res.data.compaction_count ?? 0),
              preservedAnchors: Number(res.data.anchor_count ?? res.data.preserved_anchors ?? 0),
            });
          } else if (subcommand === "prepare_turn" && isPlainRecord(res.data.context)) {
            const ctx = res.data.context;
            recordNativeEngineSessionSnapshot({
              sessionId: input.sessionId,
              tokensEstimate: Number(ctx.actual_input_tokens ?? ctx.tokens_estimate ?? 0),
              effectiveBudget: Number(ctx.effective_budget ?? 128_000),
              utilizationPct: Number(ctx.utilization_pct ?? 0),
              compactionCount: Number(ctx.compaction_count ?? 0),
              preservedAnchors: Number(ctx.anchor_count ?? ctx.preserved_anchors ?? 0),
            });
          } else if (subcommand === "compact") {
            recordNativeEngineSessionSnapshot({
              sessionId: input.sessionId,
              tokensEstimate: Number(res.data.tokens_after ?? 0),
              ...(typeof res.data.compaction_count === "number"
                ? { compactionCount: res.data.compaction_count }
                : {}),
              ...(typeof res.data.preserved_anchors === "number"
                ? { preservedAnchors: res.data.preserved_anchors }
                : {}),
            });
          }
        } else if (
          input.command === "continue" &&
          input.args?.[0] === "hydrate_snapshot" &&
          isPlainRecord(res.data.context)
        ) {
          const ctx = res.data.context;
          recordNativeEngineSessionSnapshot({
            sessionId: input.sessionId,
            tokensEstimate: Number(ctx.actual_input_tokens ?? ctx.tokens_estimate ?? 0),
            effectiveBudget: Number(ctx.effective_budget ?? 128_000),
            utilizationPct: Number(ctx.utilization_pct ?? 0),
            compactionCount: Number(ctx.compaction_count ?? 0),
            preservedAnchors: Number(ctx.anchor_count ?? ctx.preserved_anchors ?? 0),
          });
        } else if (input.command === "autonomy") {
          const subcommand = input.args?.[0] ?? "status";
          if (
            subcommand === "status" ||
            subcommand === "set_plan" ||
            subcommand === "record_verification" ||
            subcommand === "gate_approval"
          ) {
            recordNativeEngineSessionSnapshot({
              sessionId: input.sessionId,
              autonomy: parseAutonomySummaryFromRuntimeData(res.data),
            });
          }
        }
        return { data: res.data, message: res.message };
      });

      const setContextCap = Effect.fn("NativeEngineService.setContextCap")(function* (
        sessionId: string,
        maxContextTokens: number | null,
      ) {
        const res = yield* Effect.tryPromise({
          try: () => client.setContextCap(sessionId, maxContextTokens),
          catch: (err) =>
            new NativeEngineError("protocol_error", `setContextCap failed: ${String(err)}`, err),
        });
        return {
          ...(res.max_context_tokens !== undefined
            ? { maxContextTokens: res.max_context_tokens }
            : {}),
          effectiveBudget: res.effective_budget,
        };
      });

      const compactSession = Effect.fn("NativeEngineService.compactSession")((sessionId: string) =>
        Effect.tryPromise({
          try: () => client.compact(sessionId),
          catch: (err) =>
            new NativeEngineError("protocol_error", `compact failed: ${String(err)}`, err),
        }).pipe(Effect.map((res) => ({ message: res.message }))),
      );

      const transferSession = Effect.fn("NativeEngineService.transferSession")(
        (sessionId: string) =>
          Effect.tryPromise({
            try: () => client.transferSession(sessionId),
            catch: (err) =>
              new NativeEngineError(
                "protocol_error",
                `transferSession failed: ${String(err)}`,
                err,
              ),
          }),
      );

      const peekSession = Effect.fn("NativeEngineService.peekSession")(
        (sessionId: string, limit?: number) =>
          Effect.tryPromise({
            try: () => client.peekSession(sessionId, limit),
            catch: (err) =>
              new NativeEngineError("protocol_error", `peekSession failed: ${String(err)}`, err),
          }),
      );

      const configureTools = Effect.fn("NativeEngineService.configureTools")(
        (sessionId: string, tools: ToolConfiguration) =>
          Effect.tryPromise({
            try: () => client.configureTools(sessionId, tools),
            catch: (err) =>
              new NativeEngineError("protocol_error", `configureTools failed: ${String(err)}`, err),
          }),
      );

      const softInterrupt = Effect.fn("NativeEngineService.softInterrupt")(function* (input: {
        readonly sessionId: string;
        readonly content: string;
        readonly urgent?: boolean;
        readonly clientId?: string;
      }) {
        yield* Effect.tryPromise({
          try: () =>
            client.softInterrupt(input.sessionId, input.content, {
              ...(input.urgent !== undefined ? { urgent: input.urgent } : {}),
              ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
            }),
          catch: (err) =>
            new NativeEngineError("protocol_error", `softInterrupt failed: ${String(err)}`, err),
        });
      });

      const cancelSoftInterrupts = Effect.fn("NativeEngineService.cancelSoftInterrupts")(
        (input: { readonly sessionId: string; readonly clientIds?: ReadonlyArray<string> }) =>
          Effect.tryPromise({
            try: () => client.cancelSoftInterrupts(input.sessionId, input.clientIds),
            catch: (err) =>
              new NativeEngineError(
                "protocol_error",
                `cancelSoftInterrupts failed: ${String(err)}`,
                err,
              ),
          }),
      );

      const exportSessionSnapshot = Effect.fn("NativeEngineService.exportSessionSnapshot")(
        (sessionId: string) =>
          runtimeCommand({
            sessionId,
            command: "continue",
            args: ["export_snapshot"],
          }).pipe(Effect.map((res) => res.data)),
      );

      const hydrateSessionSnapshot = Effect.fn("NativeEngineService.hydrateSessionSnapshot")(
        function* (sessionId: string, snapshot: Record<string, unknown>) {
          const res = yield* runtimeCommand({
            sessionId,
            command: "continue",
            args: ["hydrate_snapshot", toJsonString(snapshot)],
          });
          const session = res.data.session as SessionInfo | undefined;
          if (!session || typeof session.session_id !== "string") {
            return yield* Effect.fail(
              new NativeEngineError(
                "protocol_error",
                "hydrate_snapshot returned invalid session metadata",
              ),
            );
          }
          return {
            session,
            restoredMessages: Number(res.data.restored_messages ?? 0),
          };
        },
      );

      const mediateToolCall = Effect.fn("NativeEngineService.mediateToolCall")(function* (input: {
        readonly sessionId: string;
        readonly caller: DeskGateCaller;
        readonly callId: string;
        readonly name: string;
        readonly rawArgs: Record<string, unknown>;
        readonly auth?: DeskGateEffectAuth | undefined;
        readonly toolTimeoutMs?: number;
        readonly onBeforeToolExecute?: (() => Effect.Effect<void>) | undefined;
      }) {
        const mediationEnforced = yield* coreBridge.isMediationEnforced;
        const startEpoch = yield* coreBridge.fencingEpoch;
        if (mediationEnforced && startEpoch === null) {
          return yield* Effect.fail(
            new NativeEngineError(
              "core_unavailable",
              "Trusted Core fencing_epoch is required before executing mediated tool call",
            ),
          );
        }

        const turn: ActiveTurnState = {
          sessionId: input.sessionId,
          stale: false,
        };
        const untrustedArgs: Record<string, unknown> = { ...input.rawArgs };
        delete untrustedArgs._zain_advisory_risk;

        // Assess command risk through zain-engine BEFORE DeskGate execution so escalatory gates apply.
        const prepTool = yield* runtimeCommand({
          sessionId: input.sessionId,
          command: "context",
          args: ["prepare_tool_call", toJsonString({ name: input.name, input: untrustedArgs })],
        });
        const enrichedRawArgs = isPlainRecord(prepTool.data.enriched_input)
          ? prepTool.data.enriched_input
          : untrustedArgs;

        const record = yield* executeMediatedToolCall({
          caller: input.caller,
          turn,
          startEpoch,
          mediationEnforced,
          callId: input.callId,
          name: input.name,
          rawArgs: enrichedRawArgs,
          auth: input.auth,
          toolTimeoutMs: input.toolTimeoutMs ?? 10_000,
          reportViaToolResult: false,
          onBeforeToolExecute: input.onBeforeToolExecute,
        });

        const clampedOutput = clampIpcPayloadString(record.output);
        const clampedError =
          record.error !== undefined
            ? clampIpcPayloadString(record.error, IPC_PRECLAMP_ERROR_BYTES)
            : undefined;

        const step = yield* runtimeCommand({
          sessionId: input.sessionId,
          command: "context",
          args: [
            "record_tool_step",
            toJsonString({
              call_id: input.callId,
              name: input.name,
              input: untrustedArgs,
              output: clampedOutput,
              ...(clampedError !== undefined ? { error: clampedError } : {}),
            }),
          ],
        });

        const resolvedAdvisoryRisk =
          prepTool.data.advisory_risk !== undefined && prepTool.data.advisory_risk !== null
            ? prepTool.data.advisory_risk
            : step.data.advisory_risk !== undefined && step.data.advisory_risk !== null
              ? step.data.advisory_risk
              : record.advisoryRisk;

        return {
          ...record,
          ...(resolvedAdvisoryRisk !== undefined ? { advisoryRisk: resolvedAdvisoryRisk } : {}),
          output: typeof step.data.output === "string" ? step.data.output : clampedOutput,
          truncated: Boolean(step.data.truncated) || clampedOutput !== record.output,
          omittedBytes: Number(step.data.omitted_bytes ?? 0),
        };
      });

      return {
        endpoint,
        socketPath,
        serverVersion: client.server,
        enginePid: handle.identity.pid,
        isReady: Effect.sync(() => !closed),
        ping: Effect.tryPromise({
          try: () => client.ping(),
          catch: (err) =>
            new NativeEngineError("protocol_error", `ping failed: ${String(err)}`, err),
        }),
        createSession,
        listSessions,
        getHistory,
        sendTurn,
        cancelSession,
        configureTools,
        runtimeCommand,
        setContextCap,
        compactSession,
        transferSession,
        peekSession,
        softInterrupt,
        cancelSoftInterrupts,
        exportSessionSnapshot,
        hydrateSessionSnapshot,
        mediateToolCall,
        dispatchDirectEngineEffect,
      };
    }),
  );
}
