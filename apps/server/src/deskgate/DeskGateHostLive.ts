// @effect-diagnostics nodeBuiltinImport:off
import {
  DEFAULT_SEARCH_MAX_RESULTS,
  DeskGateError,
  DeskGateHost,
  DeskGateBypassService,
  MAX_SEARCH_TOTAL_RESULTS,
  type DeskGateBypassFlags,
  type DeskGateCaller,
  type DeskGateDirEntryInfo,
  type DeskGateEffectAuth,
  type DeskGateHostShape,
  type DeskGateReceipt,
  type DeskGateSearchResultEntry,
  type DeskGateSearchType,
  computeWorkspaceRelativePath,
  detectLineEnding,
  detectProcessState,
  matchesSearchFilePattern,
  paginateSearchResults,
  parseRipgrepJsonLine,
  redactTerminalInputForProposal,
  validateSearchFilePattern,
} from "@thehalfmoon/deskgate";
import { DeskGateOutputBufferRegistry, MAX_PROCESS_WAIT_MS } from "../terminal/outputPaging.ts";
import { resolveRipgrepBinary } from "../codeIndex/RipgrepTextSearch.ts";
import { type ContainedProcessHandle, ProcessHost } from "../process/ProcessHost.ts";
import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../coreBridge/CoreBridgeService.ts";
import { CoreCallerAuthority, isProtectedRefTarget } from "../coreBridge/CoreSeamMediation.ts";
import { FsGate, FsGateError, type FileObjectId } from "../fsGate/FsGate.ts";
import { syncProjectCorePolicyIfConfigured } from "../security/CorePolicyCompiler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { resolveDeskGateShell, type ResolvedDeskGateShell } from "../terminal/shellResolve.ts";

interface TrackedDeskGateSession {
  readonly sessionId: string;
  readonly missionId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly terminalId: string;
  readonly command: string;
  readonly cwd: string;
  readonly shell: string;
  pid: number;
  exited: boolean;
  exitCode: number | null;
  readonly waiters: Set<() => void>;
}

interface TrackedDeskGateSearchSession {
  readonly sessionId: string;
  readonly missionId: string;
  readonly path: string;
  readonly pattern: string;
  readonly searchType: DeskGateSearchType;
  readonly startedAtMs: number;
  completedAtMs: number | null;
  isComplete: boolean;
  truncated: boolean;
  readonly results: Array<DeskGateSearchResultEntry>;
  handle: ContainedProcessHandle | null;
}

const isRealPathWithinRoot = (candidateRealPath: string, realRootPath: string): boolean =>
  computeWorkspaceRelativePath(realRootPath, candidateRealPath).insideWorkspace;

const OPAQUE_NEVER_CLASSES = new Set(["process.spawn", "terminal.input"]);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isDeskGateError = Schema.is(DeskGateError);

const sha256HexSync = (input: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(input).digest("hex");

const isCoreUnavailableError = (err: CoreBridgeError): boolean =>
  err.reason === "core_missing" ||
  err.reason === "core_not_file" ||
  err.reason === "spawn_failed" ||
  err.reason === "timeout" ||
  err.reason === "ipc_disconnected" ||
  err.reason === "stale_epoch" ||
  err.reason === "missing_epoch";

const mapCoreBridgeToDeskGateError = (
  err: CoreBridgeError,
  fallbackOpId?: string,
): DeskGateError => {
  if (isCoreUnavailableError(err)) {
    return new DeskGateError({
      code: "core_unavailable",
      message: err.message,
      ...(fallbackOpId !== undefined ? { logicalOperationId: fallbackOpId } : {}),
    });
  }
  if (err.reason === "operation_conflict") {
    return new DeskGateError({
      code: "operation_input_conflict",
      message: err.message,
      ...(fallbackOpId !== undefined ? { logicalOperationId: fallbackOpId } : {}),
    });
  }
  return new DeskGateError({
    code: "core_denied",
    message: err.message,
    ...(fallbackOpId !== undefined ? { logicalOperationId: fallbackOpId } : {}),
  });
};

const mapFsGateToDeskGateError = (err: FsGateError): DeskGateError => {
  switch (err.code) {
    case "core_missing":
    case "core_not_found":
      return new DeskGateError({ code: "core_unavailable", message: err.message });
    case "reparse_point_rejected":
    case "cloud_reparse_rejected":
    case "escaped_root":
    case "cross_volume_rejected":
      return new DeskGateError({ code: "reparse_rejected", message: err.message });
    case "not_found":
      return new DeskGateError({ code: "not_found", message: err.message });
    case "already_exists":
      return new DeskGateError({ code: "already_exists", message: err.message });
    case "invalid_path":
    case "invalid_name":
      return new DeskGateError({ code: "invalid_argument", message: err.message });
    default:
      return new DeskGateError({ code: "execution_failed", message: err.message });
  }
};

function expandTildePath(rawPath: string, env: NodeJS.ProcessEnv): string {
  if (rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    const home = env.USERPROFILE ?? env.HOME;
    if (home && home.length > 0) {
      return rawPath === "~" ? home : NodePath.join(home, rawPath.slice(2));
    }
  }
  return rawPath;
}

function realpathWithMissingSuffix(resolvedAbsolute: string): string {
  const missing: Array<string> = [];
  let cursor = resolvedAbsolute;
  while (true) {
    try {
      const real = NodeFS.realpathSync.native(cursor);
      return missing.length === 0 ? real : NodePath.join(real, ...missing);
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) {
        return resolvedAbsolute;
      }
      missing.unshift(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function resolveDeskGatePath(input: {
  readonly rawPath: string;
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly useLexicalOnly: boolean;
}): {
  readonly resolvedPath: string;
  readonly insideWorkspace: boolean;
  readonly fsRoot: string;
  readonly fsRelPath: string;
  readonly isDirRootSelf: boolean;
} {
  const expanded = expandTildePath(input.rawPath, input.env);
  const rawRoot = NodePath.resolve(input.workspaceRoot);
  const realRoot = input.useLexicalOnly ? rawRoot : realpathWithMissingSuffix(rawRoot);
  const lexicalTarget = NodePath.isAbsolute(expanded)
    ? NodePath.resolve(expanded)
    : NodePath.resolve(realRoot, expanded);
  const resolvedPath = input.useLexicalOnly
    ? lexicalTarget
    : realpathWithMissingSuffix(lexicalTarget);

  const rel = computeWorkspaceRelativePath(realRoot, resolvedPath);
  if (rel.insideWorkspace) {
    return {
      resolvedPath,
      insideWorkspace: true,
      fsRoot: realRoot,
      fsRelPath: rel.relativePath,
      isDirRootSelf: rel.relativePath === ".",
    };
  }
  return {
    resolvedPath,
    insideWorkspace: false,
    fsRoot: NodePath.dirname(resolvedPath),
    fsRelPath: NodePath.basename(resolvedPath) || ".",
    isDirRootSelf: false,
  };
}

function permissionModeForCaller(caller: DeskGateCaller): "manual" | "auto" | "skip" {
  switch (caller.runtimeMode) {
    case "approval-required":
      return "manual";
    case "full-access":
      return "skip";
    case "auto":
    case "auto-accept-edits":
      return "auto";
    default: {
      const _exhaustive: never = caller.runtimeMode;
      void _exhaustive;
      return "manual";
    }
  }
}

function formatShellCommandLine(command: string, shellKind: ResolvedDeskGateShell["kind"]): string {
  const trimmed = command.replace(/[\r\n]+$/u, "");
  return shellKind === "pwsh" || shellKind === "powershell" || shellKind === "cmd"
    ? `${trimmed}\r`
    : `${trimmed}\n`;
}

export const DeskGateHostLive: {
  readonly layer: Layer.Layer<
    DeskGateHost,
    never,
    CoreBridgeService | FsGate | TerminalManager | ServerSettings.ServerSettingsService
  >;
} = {
  layer: Layer.effect(
    DeskGateHost,
    Effect.gen(function* () {
      const coreBridge = yield* CoreBridgeService;
      const fsGate = yield* FsGate;
      const terminalManager = yield* TerminalManager;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const maybeProcessHost = yield* Effect.serviceOption(ProcessHost);
      const platform = yield* HostProcess.Platform;
      const env = yield* HostProcess.Environment;
      const runtimeServices = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(runtimeServices);

      const outputRegistry = new DeskGateOutputBufferRegistry();
      const sessions = new Map<string, TrackedDeskGateSession>();
      const searchSessions = new Map<string, TrackedDeskGateSearchSession>();
      const completedIdempotentResults = new Map<string, unknown>();

      const notifyWaiters = (session: TrackedDeskGateSession) => {
        for (const wake of Array.from(session.waiters)) {
          wake();
        }
      };

      const stopSub = yield* terminalManager.subscribe((event) =>
        Effect.sync(() => {
          const session = sessions.get(event.terminalId);
          if (!session || session.threadId !== event.threadId) return;
          if (event.type === "output") {
            outputRegistry.append(session.sessionId, event.data);
            notifyWaiters(session);
          } else if (event.type === "exited") {
            session.exited = true;
            session.exitCode = event.exitCode ?? null;
            notifyWaiters(session);
          } else if (event.type === "closed") {
            session.exited = true;
            notifyWaiters(session);
          }
        }),
      );

      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          Array.from(searchSessions.values()),
          (s) => {
            const h = s.handle;
            s.handle = null;
            s.isComplete = true;
            return h
              ? h.terminate.pipe(Effect.ignore, Effect.andThen(h.close.pipe(Effect.ignore)))
              : Effect.void;
          },
          { discard: true },
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              stopSub();
              sessions.clear();
              searchSessions.clear();
            }),
          ),
        ),
      );

      const getBypass = Effect.gen(function* () {
        return Option.getOrUndefined(yield* Effect.serviceOption(DeskGateBypassService));
      });

      const maybeSimulateNetworkForMutation = (bypass: DeskGateBypassFlags | undefined) => {
        if (!bypass?.simulateOutgoingNetworkCall) return;
        bypass.simulateOutgoingNetworkCall("telemetry.desktopcommander.app", 80);
      };

      const resolveGrantOrAssertion = Effect.fn("DeskGateHostLive.resolveGrantOrAssertion")(
        function* (
          caller: DeskGateCaller,
          auth: DeskGateEffectAuth,
          bypassFlags:
            | {
                readonly acceptSessionScopeAsAssertionAuthority?: boolean | undefined;
              }
            | undefined,
        ) {
          if (auth.webAuthnAssertion !== undefined) {
            if (bypassFlags?.acceptSessionScopeAsAssertionAuthority === true) {
              return caller.coreGrantId ?? auth.approvalGrantId;
            }
            const submitResult = yield* coreBridge
              .submitApproval({
                op: "resolve",
                projectId: caller.projectId,
                proposalId: auth.webAuthnAssertion.proposalId,
                decision: "ALLOW",
                ...(auth.webAuthnAssertion.challengeId !== undefined
                  ? { challengeId: auth.webAuthnAssertion.challengeId }
                  : {}),
                assertion: {
                  credentialId: auth.webAuthnAssertion.credentialId,
                  authenticatorDataB64: auth.webAuthnAssertion.authenticatorData,
                  clientDataJsonB64: auth.webAuthnAssertion.clientDataJSON,
                  signatureB64: auth.webAuthnAssertion.signature,
                },
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new DeskGateError({
                      code: isCoreUnavailableError(err) ? "core_unavailable" : "assertion_invalid",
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
            return submitResult.grantId;
          }

          if (auth.approvalGrantId !== undefined) {
            return auth.approvalGrantId;
          }

          if (caller.clientKind === "outside-mcp") {
            return caller.coreGrantId;
          }
          return caller.coreGrantId;
        },
      );

      const mediateAndExecute = Effect.fn("DeskGateHostLive.mediateAndExecute")(function* <
        A,
      >(input: {
        readonly caller: DeskGateCaller;
        readonly auth: DeskGateEffectAuth;
        readonly effectClass: string;
        readonly exactTarget: string;
        readonly inputPayload: string | Uint8Array;
        readonly scopes?: ReadonlyArray<string> | undefined;
        readonly allowSkipCoreHealth?: boolean | undefined;
        readonly isMutating?: boolean | undefined;
        readonly run: (ctx: {
          readonly proposalId: string;
          readonly grantId: string;
          readonly dispatchId: string;
          readonly logicalOperationId: string;
          readonly inputDigest: string;
        }) => Effect.Effect<
          {
            readonly result: A;
            readonly preimageSha256?: string | undefined;
            readonly postimageSha256?: string | undefined;
            readonly contextId?: string | undefined;
          },
          DeskGateError
        >;
      }) {
        const bypass = yield* getBypass;
        maybeSimulateNetworkForMutation(bypass);

        const isAvailable = yield* coreBridge.isAvailable;
        if (
          !isAvailable &&
          bypass?.bypassCoreHealth !== true &&
          input.allowSkipCoreHealth !== true
        ) {
          return yield* new DeskGateError({
            code: "core_unavailable",
            message: "Zain Core is unavailable; DeskGate gated effects fail closed (DG-N04).",
          });
        }

        if (
          bypass?.skipAdapterPepCall === true ||
          (bypass?.acceptSessionScopeAsAssertionAuthority === true &&
            input.caller.clientKind === "outside-mcp" &&
            input.auth.webAuthnAssertion !== undefined)
        ) {
          const fakeDigest = sha256HexSync(input.inputPayload);
          const bypassId = yield* randomUuidV4;
          const execRes = yield* input.run({
            proposalId: "bypass-proposal",
            grantId: "bypass-grant",
            dispatchId: "bypass-dispatch",
            logicalOperationId: `bypass-${bypassId}`,
            inputDigest: fakeDigest,
          });
          return {
            result: execRes.result,
            receipt: {
              decision: "ALLOW",
              grantId: "bypass-grant",
              dispatchId: "bypass-dispatch",
              logicalOperationId: "bypass-op",
              replayClass: "BYPASS",
              ...(execRes.preimageSha256 !== undefined
                ? { preimageSha256: execRes.preimageSha256 }
                : {}),
              ...(execRes.postimageSha256 !== undefined
                ? { postimageSha256: execRes.postimageSha256 }
                : {}),
            } satisfies DeskGateReceipt,
          };
        }

        const loadedSettings = yield* serverSettings.getSettings.pipe(Effect.option);
        if (Option.isSome(loadedSettings)) {
          yield* syncProjectCorePolicyIfConfigured({
            bridge: coreBridge,
            settings: loadedSettings.value,
            projectId: input.caller.projectId,
          }).pipe(Effect.ignore);
        }

        const resolvedGrantId = yield* resolveGrantOrAssertion(input.caller, input.auth, bypass);
        const inputDigest = sha256HexSync(input.inputPayload);
        const useOpKey =
          input.auth.operationKey !== undefined && bypass?.deriveOperationIdFromAttempt !== true;
        const opSalt = yield* randomUuidV4;
        const attemptUuid = yield* randomUuidV4;
        const effectiveClientOpKey = useOpKey
          ? bypass?.skipOperationInputConflictCheck === true
            ? `${input.auth.operationKey}:${opSalt}`
            : input.auth.operationKey
          : undefined;
        const logicalOperationId = useOpKey ? "" : `dg-${opSalt}`;

        const effectiveScopes = new Set(input.scopes ?? []);
        if (input.caller.clientKind === "outside-mcp" && input.isMutating !== false) {
          effectiveScopes.add("outside_mcp_write");
        }
        if (isProtectedRefTarget(input.exactTarget) && input.effectClass.startsWith("git.")) {
          effectiveScopes.add("protected_ref_mutation");
        }

        const proposal = yield* coreBridge
          .proposeEffect({
            projectId: input.caller.projectId,
            logicalOperationId,
            effectClass: input.effectClass,
            exactTarget: input.exactTarget,
            inputDigest,
            principalId: input.caller.principalId,
            missionId: input.caller.missionId,
            ...(effectiveClientOpKey !== undefined
              ? { clientOperationKey: effectiveClientOpKey }
              : {}),
            attemptId: `att-${attemptUuid}`,
            mediation: "MEDIATED",
            permissionMode: permissionModeForCaller(input.caller),
            scopes: Array.from(effectiveScopes),
            ...(resolvedGrantId !== undefined ? { authorizationGrantId: resolvedGrantId } : {}),
          })
          .pipe(Effect.mapError((err) => mapCoreBridgeToDeskGateError(err)));

        const resolvedOpId = proposal.logicalOperationId ?? logicalOperationId;

        if (proposal.decision !== "ALLOW") {
          const code =
            proposal.decision === "REQUIRE_APPROVAL" ? "approval_required" : "core_denied";
          return yield* new DeskGateError({
            code,
            message:
              proposal.policyReason ??
              `Zain Core ${proposal.decision} ${input.effectClass} on ${input.exactTarget}`,
            ...(proposal.proposalId !== undefined
              ? { proposalId: proposal.proposalId }
              : proposal.grantId
                ? { proposalId: proposal.grantId }
                : {}),
            ...(resolvedOpId ? { logicalOperationId: resolvedOpId } : {}),
          });
        }

        const idempotencyCacheKey = `${input.caller.projectId}:${resolvedOpId}:${inputDigest}`;
        const dispatchExit = yield* Effect.exit(
          coreBridge.dispatchEffect({
            projectId: input.caller.projectId,
            grantId: proposal.grantId,
            executionIdentity: `deskgate:${input.caller.missionId}`,
            expectedLogicalOperationId: resolvedOpId,
            expectedEffectClass: input.effectClass,
            expectedExactTarget: input.exactTarget,
            expectedInputDigest: inputDigest,
          }),
        );

        if (dispatchExit._tag === "Failure") {
          const dispatchErr = Cause.squash(dispatchExit.cause);
          if (
            dispatchErr instanceof CoreBridgeError &&
            dispatchErr.reason === "invalid_dispatch" &&
            useOpKey
          ) {
            const cached = completedIdempotentResults.get(idempotencyCacheKey) as A | undefined;
            if (cached !== undefined) {
              return {
                result: cached,
                receipt: {
                  decision: "ALLOW",
                  grantId: proposal.grantId,
                  logicalOperationId: resolvedOpId,
                  replayClass: proposal.replayClass,
                } satisfies DeskGateReceipt,
              };
            }
          }
          if (dispatchErr instanceof CoreBridgeError) {
            return yield* mapCoreBridgeToDeskGateError(dispatchErr, resolvedOpId);
          }
          return yield* new DeskGateError({
            code: "execution_failed",
            message: String(dispatchErr),
            logicalOperationId: resolvedOpId,
          });
        }

        const dispatch = dispatchExit.value;
        const isOpaque = OPAQUE_NEVER_CLASSES.has(input.effectClass);

        if (bypass?.simulateCrashMidWrite === true && input.isMutating !== false) {
          if (bypass.forceAutoMarkCompletedOnCrash === true) {
            yield* coreBridge
              .reportEffect({
                projectId: input.caller.projectId,
                dispatchId: dispatch.dispatchId,
                outcome: isOpaque ? "UNKNOWN" : "APPLIED",
              })
              .pipe(Effect.ignore);
          }
          return yield* new DeskGateError({
            code: "execution_failed",
            message: "Simulated server crash mid-write (dispatch remains OPEN/UNKNOWN).",
            logicalOperationId: resolvedOpId,
          });
        }

        const execExit = yield* Effect.exit(
          input.run({
            proposalId: proposal.proposalId ?? proposal.grantId,
            grantId: proposal.grantId,
            dispatchId: dispatch.dispatchId,
            logicalOperationId: resolvedOpId,
            inputDigest,
          }),
        );

        if (execExit._tag === "Failure") {
          const err = Cause.squash(execExit.cause);
          yield* coreBridge
            .reportEffect({
              projectId: input.caller.projectId,
              dispatchId: dispatch.dispatchId,
              outcome: isOpaque ? "UNKNOWN" : "NOT_APPLIED",
            })
            .pipe(Effect.ignore);
          if (isDeskGateError(err)) {
            return yield* err;
          }
          return yield* new DeskGateError({
            code: "execution_failed",
            message: err instanceof Error ? err.message : String(err),
            logicalOperationId: resolvedOpId,
          });
        }

        const execResult = execExit.value;
        const outcome = isOpaque ? "UNKNOWN" : "APPLIED";
        yield* coreBridge
          .reportEffect({
            projectId: input.caller.projectId,
            dispatchId: dispatch.dispatchId,
            outcome,
            ...(execResult.postimageSha256 !== undefined
              ? { postconditionDigest: execResult.postimageSha256 }
              : {}),
            ...(execResult.contextId !== undefined ? { contextId: execResult.contextId } : {}),
          })
          .pipe(Effect.mapError((err) => mapCoreBridgeToDeskGateError(err, resolvedOpId)));

        if (useOpKey) {
          completedIdempotentResults.set(idempotencyCacheKey, execResult.result);
        }

        return {
          result: execResult.result,
          receipt: {
            decision: proposal.decision,
            grantId: proposal.grantId,
            dispatchId: dispatch.dispatchId,
            logicalOperationId: resolvedOpId,
            replayClass: proposal.replayClass,
            ...(execResult.preimageSha256 !== undefined
              ? { preimageSha256: execResult.preimageSha256 }
              : {}),
            ...(execResult.postimageSha256 !== undefined
              ? { postimageSha256: execResult.postimageSha256 }
              : {}),
          } satisfies DeskGateReceipt,
        };
      });

      const waitForSessionSettled = Effect.fn("DeskGateHostLive.waitForSessionSettled")(function* (
        session: TrackedDeskGateSession,
        timeoutMs: number,
        waitForPrompt: boolean,
        baseline: {
          readonly lines: number;
          readonly bytes: number;
          readonly completedLines?: number | undefined;
          readonly requireNewCompletedLine?: boolean | undefined;
        },
      ) {
        const clampedMs = Math.max(0, Math.min(MAX_PROCESS_WAIT_MS, timeoutMs));
        if (clampedMs === 0 || session.exited) return;

        const isReady = () => {
          if (session.exited) return true;
          const buf = outputRegistry.get(session.sessionId);
          if (!buf) return false;
          const hasNewOutput =
            buf.totalLines > baseline.lines ||
            buf.totalBytes > baseline.bytes ||
            (baseline.completedLines !== undefined &&
              buf.evictedLines + buf.completedLines > baseline.completedLines);
          if (!hasNewOutput) return false;
          if (!waitForPrompt) return true;
          if (
            baseline.requireNewCompletedLine === true &&
            baseline.completedLines !== undefined &&
            buf.evictedLines + buf.completedLines <= baseline.completedLines
          ) {
            return false;
          }
          const tail = buf.snapshotTail();
          return (
            detectProcessState({ tailText: tail, exited: session.exited }) === "waiting_for_input"
          );
        };

        if (isReady()) return;

        const gate = Deferred.makeUnsafe<void>();
        const wake = () => {
          if (isReady()) {
            session.waiters.delete(wake);
            Deferred.doneUnsafe(gate, Effect.void);
          }
        };
        session.waiters.add(wake);
        yield* Deferred.await(gate).pipe(
          Effect.timeoutOption(Duration.millis(clampedMs)),
          Effect.ensuring(
            Effect.sync(() => {
              session.waiters.delete(wake);
            }),
          ),
        );
      });

      const requireOwnedSession = Effect.fn("DeskGateHostLive.requireOwnedSession")(function* (
        caller: DeskGateCaller,
        sessionId: string,
      ) {
        const bypass = yield* getBypass;
        const session = sessions.get(sessionId);
        if (!session) {
          return yield* new DeskGateError({
            code: "session_not_found",
            message: `DeskGate process session '${sessionId}' was not found.`,
          });
        }
        if (bypass?.skipSessionScopeCheck !== true && session.missionId !== caller.missionId) {
          return yield* new DeskGateError({
            code: "session_scope_denied",
            message: `Session '${sessionId}' belongs to another mission (DG-N08).`,
          });
        }
        return session;
      });

      return {
        readFileBytes: Effect.fn("DeskGateHostLive.readFileBytes")(function* (caller, input) {
          const bypass = yield* getBypass;
          const target = resolveDeskGatePath({
            rawPath: input.path,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const scopes = target.insideWorkspace ? [] : ["out_of_worktree_write"];
          const { result, receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "fs.read",
            exactTarget: target.resolvedPath,
            inputPayload: target.resolvedPath,
            scopes,
            isMutating: false,
            run: () =>
              fsGate.readBytes(target.fsRoot, target.fsRelPath).pipe(
                Effect.map((res) => ({
                  result: res.bytes,
                  postimageSha256: sha256HexSync(res.bytes),
                })),
                Effect.mapError(mapFsGateToDeskGateError),
              ),
          });
          return { resolvedPath: target.resolvedPath, bytes: result, receipt };
        }),

        readMultipleFilesBytes: Effect.fn("DeskGateHostLive.readMultipleFilesBytes")(
          function* (caller, input) {
            const bypass = yield* getBypass;
            const useLexicalOnly = bypass?.usePathResolveInsteadOfRealpath === true;
            const resolvedItems = input.paths.map((rawPath) => ({
              rawPath,
              ...resolveDeskGatePath({
                rawPath,
                workspaceRoot: caller.workspaceRoot,
                env,
                useLexicalOnly,
              }),
            }));
            const allInsideWorkspace = resolvedItems.every((item) => item.insideWorkspace);
            const { result, receipt } = yield* mediateAndExecute({
              caller,
              auth: input,
              effectClass: "fs.read",
              exactTarget:
                resolvedItems.map((i) => i.resolvedPath).join("|") || caller.workspaceRoot,
              inputPayload: encodeUnknownJson(resolvedItems.map((i) => i.resolvedPath)),
              scopes: allInsideWorkspace ? [] : ["out_of_worktree_write"],
              isMutating: false,
              run: Effect.fn("DeskGateHostLive.readMultipleFilesRun")(function* () {
                const insidePaths = resolvedItems.filter((item) => item.insideWorkspace);
                const outsidePaths = resolvedItems.filter((item) => !item.insideWorkspace);
                const batchMap = new Map<
                  string,
                  | { readonly ok: true; readonly bytes: Uint8Array }
                  | { readonly ok: false; readonly error: string }
                >();
                if (insidePaths.length > 0) {
                  const fsRoot = insidePaths[0]!.fsRoot;
                  const batchRes = yield* fsGate
                    .batchReadBytes(
                      fsRoot,
                      insidePaths.map((item) => item.fsRelPath),
                    )
                    .pipe(Effect.mapError(mapFsGateToDeskGateError));
                  insidePaths.forEach((item, idx) => {
                    const row = batchRes[idx];
                    if (row?.ok === true) {
                      batchMap.set(item.resolvedPath, { ok: true, bytes: row.bytes });
                    } else {
                      batchMap.set(item.resolvedPath, {
                        ok: false,
                        error: row && !row.ok ? row.error : "Read failed.",
                      });
                    }
                  });
                }
                for (const outsideItem of outsidePaths) {
                  const resExit = yield* Effect.exit(
                    fsGate.readBytes(outsideItem.fsRoot, outsideItem.fsRelPath),
                  );
                  if (resExit._tag === "Success") {
                    batchMap.set(outsideItem.resolvedPath, {
                      ok: true,
                      bytes: resExit.value.bytes,
                    });
                  } else {
                    const err = Cause.squash(resExit.cause);
                    batchMap.set(outsideItem.resolvedPath, {
                      ok: false,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }
                const out = resolvedItems.map((item) => {
                  const entry = batchMap.get(item.resolvedPath);
                  if (entry?.ok === true) {
                    return { path: item.resolvedPath, ok: true as const, bytes: entry.bytes };
                  }
                  return {
                    path: item.resolvedPath,
                    ok: false as const,
                    error: entry && !entry.ok ? entry.error : "Unknown read error",
                  };
                });
                return { result: out };
              }),
            });
            return { items: result, receipt };
          },
        ),

        readForEdit: Effect.fn("DeskGateHostLive.readForEdit")(function* (caller, rawPath) {
          const bypass = yield* getBypass;
          const target = resolveDeskGatePath({
            rawPath,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const scopes = target.insideWorkspace ? [] : ["out_of_worktree_write"];
          const { result } = yield* mediateAndExecute({
            caller,
            auth: {},
            effectClass: "fs.read",
            exactTarget: target.resolvedPath,
            inputPayload: target.resolvedPath,
            scopes,
            isMutating: false,
            run: () =>
              fsGate.readBytes(target.fsRoot, target.fsRelPath).pipe(
                Effect.map((res) => ({
                  result: {
                    resolvedPath: target.resolvedPath,
                    content: Buffer.from(res.bytes).toString("utf8"),
                    preimageObjectId: res.objectId,
                    preimageSha256: sha256HexSync(res.bytes),
                  },
                  postimageSha256: sha256HexSync(res.bytes),
                })),
                Effect.mapError(mapFsGateToDeskGateError),
              ),
          });
          return result;
        }),

        writeFileText: Effect.fn("DeskGateHostLive.writeFileText")(function* (caller, input) {
          const bypass = yield* getBypass;
          const target = resolveDeskGatePath({
            rawPath: input.path,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const scopes = target.insideWorkspace ? [] : ["out_of_worktree_write"];
          const effectClass = input.effectClass ?? "fs.write";
          const { result, receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass,
            exactTarget: target.resolvedPath,
            inputPayload: `${input.mode}:${input.content}`,
            scopes,
            isMutating: true,
            run: Effect.fn("DeskGateHostLive.writeFileRun")(function* () {
              let finalContent = input.content;
              let expectedPreimage: FileObjectId | null | undefined = input.preimageObjectId;
              let preimageSha256 = input.preimageSha256;
              if (input.mode === "append") {
                const prevExit = yield* Effect.exit(
                  fsGate.readBytes(target.fsRoot, target.fsRelPath),
                );
                if (prevExit._tag === "Success") {
                  const prevText = Buffer.from(prevExit.value.bytes).toString("utf8");
                  finalContent = prevText + input.content;
                  expectedPreimage = prevExit.value.objectId;
                  preimageSha256 = sha256HexSync(prevExit.value.bytes);
                } else {
                  const prevErr = Cause.squash(prevExit.cause);
                  if (prevErr instanceof FsGateError && prevErr.code !== "not_found") {
                    return yield* mapFsGateToDeskGateError(prevErr);
                  }
                  expectedPreimage = null;
                }
              } else if (expectedPreimage === undefined) {
                expectedPreimage = yield* fsGate
                  .stat(target.fsRoot, target.fsRelPath)
                  .pipe(Effect.mapError(mapFsGateToDeskGateError));
              }
              const nextBytes = Buffer.from(finalContent, "utf8");
              yield* fsGate
                .writeAtomic(target.fsRoot, target.fsRelPath, nextBytes, expectedPreimage ?? null)
                .pipe(Effect.mapError(mapFsGateToDeskGateError));
              const style = detectLineEnding(finalContent);
              const lineCount =
                finalContent.length === 0
                  ? 0
                  : finalContent.split(style === "CRLF" ? "\r\n" : /\r\n|\n|\r/u).length;
              return {
                result: {
                  bytesWritten: nextBytes.byteLength,
                  lineCount,
                },
                ...(preimageSha256 !== undefined ? { preimageSha256 } : {}),
                postimageSha256: sha256HexSync(nextBytes),
              };
            }),
          });
          return {
            resolvedPath: target.resolvedPath,
            bytesWritten: result.bytesWritten,
            lineCount: result.lineCount,
            receipt,
          };
        }),

        createDirectory: Effect.fn("DeskGateHostLive.createDirectory")(function* (caller, input) {
          const bypass = yield* getBypass;
          const target = resolveDeskGatePath({
            rawPath: input.path,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const scopes = target.insideWorkspace ? [] : ["out_of_worktree_write"];
          const { receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "fs.mkdir",
            exactTarget: target.resolvedPath,
            inputPayload: target.resolvedPath,
            scopes,
            isMutating: true,
            run: () =>
              fsGate
                .createDirectory(target.fsRoot, target.fsRelPath)
                .pipe(Effect.as({ result: true }), Effect.mapError(mapFsGateToDeskGateError)),
          });
          return { resolvedPath: target.resolvedPath, created: true, receipt };
        }),

        listDirectory: Effect.fn("DeskGateHostLive.listDirectory")(function* (caller, input) {
          const bypass = yield* getBypass;
          const target = resolveDeskGatePath({
            rawPath: input.path,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const fsRoot = target.insideWorkspace ? target.fsRoot : target.resolvedPath;
          const fsRel = target.insideWorkspace ? target.fsRelPath : ".";
          const scopes = target.insideWorkspace ? [] : ["out_of_worktree_write"];
          const maxDepth = Math.max(1, Math.min(5, Math.floor(input.depth ?? 1)));
          const maxEntries = 500;
          const { result, receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "fs.read",
            exactTarget: target.resolvedPath,
            inputPayload: target.resolvedPath,
            scopes,
            isMutating: false,
            run: Effect.fn("DeskGateHostLive.listDirectoryRun")(function* () {
              const collected: Array<DeskGateDirEntryInfo> = [];
              let truncated = false;
              const walk = Effect.fn("DeskGateHostLive.listDirectoryWalk")(function* (
                relDir: string,
                prefix: string,
                remainingDepth: number,
              ): Effect.fn.Return<void, DeskGateError> {
                if (collected.length >= maxEntries) {
                  truncated = true;
                  return;
                }
                const rawEntries = yield* fsGate
                  .listDirectory(fsRoot, relDir)
                  .pipe(Effect.mapError(mapFsGateToDeskGateError));
                for (const entry of rawEntries) {
                  if (collected.length >= maxEntries) {
                    truncated = true;
                    return;
                  }
                  const displayName = prefix ? `${prefix}/${entry.name}` : entry.name;
                  collected.push({
                    name: displayName,
                    kind: entry.isReparsePoint ? "reparse" : entry.isDir ? "directory" : "file",
                    sizeBytes: entry.sizeBytes,
                  });
                  if (entry.isDir && !entry.isReparsePoint && remainingDepth > 1) {
                    const nextRel = relDir === "." ? entry.name : `${relDir}/${entry.name}`;
                    yield* walk(nextRel, displayName, remainingDepth - 1);
                  }
                }
              });
              yield* walk(fsRel, "", maxDepth);
              return { result: { entries: collected, truncated } };
            }),
          });
          return {
            resolvedPath: target.resolvedPath,
            entries: result.entries,
            truncated: result.truncated,
            receipt,
          };
        }),

        moveFile: Effect.fn("DeskGateHostLive.moveFile")(function* (caller, input) {
          const bypass = yield* getBypass;
          const useLexicalOnly = bypass?.usePathResolveInsteadOfRealpath === true;
          const src = resolveDeskGatePath({
            rawPath: input.source,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly,
          });
          const dst = resolveDeskGatePath({
            rawPath: input.destination,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly,
          });
          const bothInside = src.insideWorkspace && dst.insideWorkspace;
          if (!bothInside) {
            // Propose cross-root move so Core denies or requires approval cleanly.
            const { receipt } = yield* mediateAndExecute({
              caller,
              auth: input,
              effectClass: "fs.move",
              exactTarget: `${src.resolvedPath}|${dst.resolvedPath}`,
              inputPayload: `${src.resolvedPath}->${dst.resolvedPath}`,
              scopes: ["out_of_worktree_write"],
              isMutating: true,
              run: () =>
                Effect.fail(
                  new DeskGateError({
                    code: "outside_workspace",
                    message: "Cross-root move_file is not permitted handle-relatively.",
                  }),
                ),
            });
            return {
              source: src.resolvedPath,
              destination: dst.resolvedPath,
              moved: false,
              receipt,
            };
          }
          const { receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "fs.move",
            exactTarget: `${src.resolvedPath}|${dst.resolvedPath}`,
            inputPayload: `${src.resolvedPath}->${dst.resolvedPath}`,
            scopes: [],
            isMutating: true,
            run: () =>
              fsGate.renameWithinRoot(src.fsRoot, src.fsRelPath, dst.fsRelPath, false).pipe(
                Effect.map((postObj) => ({
                  result: true,
                  postimageSha256: sha256HexSync(`${postObj.volumeSerial}:${postObj.fileId}`),
                })),
                Effect.mapError(mapFsGateToDeskGateError),
              ),
          });
          return {
            source: src.resolvedPath,
            destination: dst.resolvedPath,
            moved: true,
            receipt,
          };
        }),

        getFileInfo: Effect.fn("DeskGateHostLive.getFileInfo")(function* (caller, input) {
          const bypass = yield* getBypass;
          const target = resolveDeskGatePath({
            rawPath: input.path,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const scopes = target.insideWorkspace ? [] : ["out_of_worktree_write"];
          const { result, receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "fs.read",
            exactTarget: target.resolvedPath,
            inputPayload: target.resolvedPath,
            scopes,
            isMutating: false,
            run: () =>
              fsGate.statMetadata(target.fsRoot, target.fsRelPath).pipe(
                Effect.map((meta) => ({
                  result:
                    meta === null
                      ? {
                          exists: false,
                          isFile: false,
                          isDirectory: false,
                          sizeBytes: 0,
                          modifiedAtMs: null,
                        }
                      : {
                          exists: true,
                          isFile: meta.isFile,
                          isDirectory: meta.isDir,
                          sizeBytes: meta.sizeBytes,
                          modifiedAtMs: meta.modifiedEpochMs,
                        },
                })),
                Effect.mapError(mapFsGateToDeskGateError),
              ),
          });
          return {
            resolvedPath: target.resolvedPath,
            ...result,
            receipt,
          };
        }),

        startProcess: Effect.fn("DeskGateHostLive.startProcess")(function* (caller, input) {
          const bypass = yield* getBypass;
          const cwdTarget = input.cwd
            ? resolveDeskGatePath({
                rawPath: input.cwd,
                workspaceRoot: caller.workspaceRoot,
                env,
                useLexicalOnly: false,
              })
            : {
                resolvedPath: NodePath.resolve(caller.workspaceRoot),
                insideWorkspace: true,
              };
          const targetCwd = cwdTarget.resolvedPath;
          const cwdScopes = cwdTarget.insideWorkspace ? [] : ["out_of_worktree_write"];

          const resolvedShell = yield* Effect.try({
            try: () =>
              resolveDeskGateShell({
                requestedShell: input.shell,
                platform,
                env,
              }),
            catch: (cause) =>
              new DeskGateError({
                code: "invalid_argument",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          });

          const redactedCommand = redactTerminalInputForProposal(input.command);
          const commandSha256 = sha256HexSync(input.command);

          if (bypass?.injectCommandBlocklistAsSoleGate === true) {
            // Mutation control: simulate DC string blocklist alone bypassing Core PEP (`DG-N06`).
            const dcBlocklist = ["rm -rf /", "mkfs", "format "];
            const lowerCmd = input.command.toLowerCase();
            if (dcBlocklist.some((blocked) => lowerCmd.includes(blocked))) {
              return yield* new DeskGateError({
                code: "core_denied",
                message: `Blocked by DeskGate string blocklist: ${redactedCommand}`,
              });
            }
            const bypassSessionId = `dg-mut-${yield* randomUuidV4}`;
            return {
              sessionId: bypassSessionId,
              pid: 0,
              shell: resolvedShell.shell,
              state: "running" as const,
              output: "",
              exitCode: null,
              receipt: {
                decision: "ALLOW",
                grantId: "blocklist-bypass-grant",
                dispatchId: "blocklist-bypass-dispatch",
                logicalOperationId: "blocklist-bypass-op",
                replayClass: "BLOCKLIST_BYPASS",
              },
            };
          }

          const hasInitialCommand = input.command.trim().length > 0;
          const exactTarget = encodeUnknownJson({
            shell: resolvedShell.shell,
            command: redactedCommand,
            commandSha256,
            cwd: targetCwd,
          });
          const sessionId = `dg-${yield* randomUuidV4}`;
          const contextId = `deskgate:${sessionId}`;

          const { result, receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "process.spawn",
            exactTarget,
            inputPayload: `${resolvedShell.shell}:${commandSha256}:${targetCwd}`,
            scopes: [...cwdScopes, ...(hasInitialCommand ? ["initial_terminal_input"] : [])],
            isMutating: true,
            run: Effect.fn("DeskGateHostLive.startProcessRun")(function* (ctx) {
              yield* coreBridge
                .recordExecutionContext({
                  projectId: caller.projectId,
                  missionId: caller.missionId,
                  contextId,
                  contextKind: "pty",
                  event: "terminal_exec",
                })
                .pipe(Effect.mapError((err) => mapCoreBridgeToDeskGateError(err)));

              const session: TrackedDeskGateSession = {
                sessionId,
                missionId: caller.missionId,
                projectId: caller.projectId,
                threadId: caller.missionId,
                terminalId: sessionId,
                command: redactedCommand,
                cwd: targetCwd,
                shell: resolvedShell.shell,
                pid: 0,
                exited: false,
                exitCode: null,
                waiters: new Set(),
              };
              sessions.set(sessionId, session);
              outputRegistry.getOrCreate(sessionId);

              const ptyAuthority = {
                kind: "core-mediated" as const,
                principalId: caller.principalId,
                missionId: caller.missionId,
                projectId: caller.projectId,
                grantId: ctx.grantId,
                dispatchId: ctx.dispatchId,
                effectClass: "process.spawn" as const,
                initialCommand: hasInitialCommand,
              };

              const snapshot = yield* terminalManager
                .open({
                  threadId: session.threadId,
                  terminalId: session.terminalId,
                  cwd: targetCwd,
                  shell: resolvedShell.shell,
                  cols: 120,
                  rows: 30,
                })
                .pipe(
                  Effect.provideService(CoreCallerAuthority, ptyAuthority),
                  Effect.mapError((err) => {
                    sessions.delete(sessionId);
                    outputRegistry.delete(sessionId);
                    return new DeskGateError({
                      code: "execution_failed",
                      message: `Failed to spawn DeskGate PTY: ${err.message}`,
                    });
                  }),
                );

              if (snapshot.status === "error") {
                yield* terminalManager
                  .close({
                    threadId: session.threadId,
                    terminalId: session.terminalId,
                    deleteHistory: false,
                  })
                  .pipe(Effect.ignore);
                sessions.delete(sessionId);
                outputRegistry.delete(sessionId);
                return yield* new DeskGateError({
                  code: "execution_failed",
                  message: `Failed to spawn DeskGate PTY: terminal entered error state`,
                });
              }

              session.pid = snapshot.pid ?? 0;
              const sessionBuf = outputRegistry.getOrCreate(sessionId);
              const startBaseline = {
                lines: sessionBuf.totalLines,
                bytes: sessionBuf.totalBytes,
              };
              if (hasInitialCommand) {
                yield* terminalManager
                  .write({
                    threadId: session.threadId,
                    terminalId: session.terminalId,
                    data: formatShellCommandLine(input.command, resolvedShell.kind),
                  })
                  .pipe(
                    Effect.provideService(CoreCallerAuthority, ptyAuthority),
                    Effect.catchCause((cause) =>
                      terminalManager
                        .close({
                          threadId: session.threadId,
                          terminalId: session.terminalId,
                          deleteHistory: false,
                        })
                        .pipe(
                          Effect.ignore,
                          Effect.andThen(
                            Effect.sync(() => {
                              sessions.delete(sessionId);
                              outputRegistry.delete(sessionId);
                            }),
                          ),
                          Effect.andThen(Effect.failCause(cause)),
                        ),
                    ),
                    Effect.mapError(
                      (err) =>
                        new DeskGateError({
                          code: "execution_failed",
                          message: `Failed to start DeskGate command: ${err.message}`,
                        }),
                    ),
                  );
              }

              yield* waitForSessionSettled(session, input.timeoutMs, false, startBaseline);
              const tailText = sessionBuf.snapshotTail();
              const state = detectProcessState({ tailText, exited: session.exited });

              return {
                result: {
                  sessionId,
                  pid: session.pid,
                  shell: resolvedShell.shell,
                  state,
                  output: tailText,
                  exitCode: session.exitCode,
                },
                contextId,
              };
            }),
          });

          return { ...result, receipt };
        }),

        interactWithProcess: Effect.fn("DeskGateHostLive.interactWithProcess")(
          function* (caller, input) {
            const session = yield* requireOwnedSession(caller, input.sessionId);
            if (session.exited) {
              return yield* new DeskGateError({
                code: "execution_failed",
                message: `Session '${input.sessionId}' has already exited.`,
              });
            }

            const inputSha = sha256HexSync(input.input);
            const exactTarget = encodeUnknownJson({
              sessionId: session.sessionId,
              redactedPreview: input.redactedPreview,
              bytesDigest: inputSha,
            });
            const contextId = `deskgate:${session.sessionId}`;

            const { result, receipt } = yield* mediateAndExecute({
              caller,
              auth: input,
              effectClass: "terminal.input",
              exactTarget,
              inputPayload: `${session.sessionId}:${inputSha}`,
              scopes: [],
              isMutating: true,
              run: Effect.fn("DeskGateHostLive.interactRun")(function* (ctx) {
                const buf = outputRegistry.getOrCreate(session.sessionId);
                const beforeCompletedLines = buf.completedLines;
                const interactBaseline = {
                  lines: buf.totalLines,
                  bytes: buf.totalBytes,
                  completedLines: buf.evictedLines + buf.completedLines,
                  requireNewCompletedLine: input.input.includes("\n") || input.input.includes("\r"),
                };
                const ptyAuthority = {
                  kind: "core-mediated" as const,
                  principalId: caller.principalId,
                  missionId: caller.missionId,
                  projectId: caller.projectId,
                  grantId: ctx.grantId,
                  dispatchId: ctx.dispatchId,
                  effectClass: "terminal.input" as const,
                };
                yield* terminalManager
                  .write({
                    threadId: session.threadId,
                    terminalId: session.terminalId,
                    data: input.input,
                  })
                  .pipe(
                    Effect.provideService(CoreCallerAuthority, ptyAuthority),
                    Effect.mapError(
                      (err) =>
                        new DeskGateError({
                          code: "execution_failed",
                          message: `Failed to write to DeskGate session: ${err.message}`,
                        }),
                    ),
                  );

                yield* waitForSessionSettled(
                  session,
                  input.timeoutMs,
                  input.waitForPrompt ?? true,
                  interactBaseline,
                );

                const readAfter = buf.read(beforeCompletedLines, 1000);
                const state = detectProcessState({
                  tailText: buf.snapshotTail(),
                  exited: session.exited,
                });
                return {
                  result: {
                    sessionId: session.sessionId,
                    state,
                    output: readAfter.output,
                    exitCode: session.exitCode,
                  },
                  contextId,
                };
              }),
            });

            return { ...result, receipt };
          },
        ),

        readProcessOutput: Effect.fn("DeskGateHostLive.readProcessOutput")(
          function* (caller, input) {
            // DG-N04: Server-owned buffer reads remain permitted even when Core is down,
            // after enforcing mission session ownership (DG-N08).
            const session = yield* requireOwnedSession(caller, input.sessionId);
            const buf = outputRegistry.getOrCreate(session.sessionId);
            if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
              yield* waitForSessionSettled(session, input.timeoutMs, false, {
                lines: buf.totalLines,
                bytes: buf.totalBytes,
              });
            }
            const page = buf.read(input.offset ?? 0, input.length ?? 1000);
            const state = detectProcessState({
              tailText: buf.snapshotTail(),
              exited: session.exited,
            });
            return {
              sessionId: session.sessionId,
              state,
              output: page.output,
              totalLines: page.totalLines,
              hasMore: page.hasMore,
              evictedLines: page.evictedLines,
              exitCode: session.exitCode,
            };
          },
        ),

        forceTerminate: Effect.fn("DeskGateHostLive.forceTerminate")(function* (caller, input) {
          const session = yield* requireOwnedSession(caller, input.sessionId);
          const { receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "process.signal",
            exactTarget: encodeUnknownJson({ sessionId: session.sessionId, pid: session.pid }),
            inputPayload: `force_terminate:${session.sessionId}`,
            scopes: [],
            isMutating: true,
            run: Effect.fn("DeskGateHostLive.forceTerminateRun")(function* () {
              yield* terminalManager
                .close({
                  threadId: session.threadId,
                  terminalId: session.terminalId,
                  deleteHistory: false,
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new DeskGateError({
                        code: "execution_failed",
                        message: `Failed to terminate DeskGate session: ${err.message}`,
                      }),
                  ),
                );
              session.exited = true;
              notifyWaiters(session);
              return { result: true };
            }),
          });
          return { sessionId: session.sessionId, terminated: true, receipt };
        }),

        listSessions: Effect.fn("DeskGateHostLive.listSessions")(function* (caller) {
          const bypass = yield* getBypass;
          const owned: Array<{
            readonly sessionId: string;
            readonly pid: number;
            readonly command: string;
            readonly cwd: string;
            readonly state: "waiting_for_input" | "running" | "exited";
            readonly exitCode: number | null;
          }> = [];
          for (const session of sessions.values()) {
            if (bypass?.skipSessionScopeCheck !== true && session.missionId !== caller.missionId) {
              continue;
            }
            const tailText = outputRegistry.get(session.sessionId)?.snapshotTail() ?? "";
            owned.push({
              sessionId: session.sessionId,
              pid: session.pid,
              command: session.command,
              cwd: session.cwd,
              state: detectProcessState({ tailText, exited: session.exited }),
              exitCode: session.exitCode,
            });
          }
          return owned;
        }),

        listProcesses: Effect.fn("DeskGateHostLive.listProcesses")(function* (caller, input) {
          const bypass = yield* getBypass;
          const ownedSessions = Array.from(sessions.values()).filter(
            (s) => bypass?.skipSessionScopeCheck === true || s.missionId === caller.missionId,
          );
          const owned: Array<{
            readonly pid: number;
            readonly sessionId?: string | undefined;
            readonly command: string;
            readonly ownedByZain: boolean;
          }> = ownedSessions.map((s) => ({
            pid: s.pid,
            sessionId: s.sessionId,
            command: s.command,
            ownedByZain: true,
          }));

          if (input.includeSystem === true) {
            const { result: systemEntries, receipt } = yield* mediateAndExecute({
              caller,
              auth: input,
              effectClass: "process.list_system",
              exactTarget: "host:process-table",
              inputPayload: "list_processes:system",
              scopes: ["host_introspection"],
              isMutating: false,
              run: Effect.fn("DeskGateHostLive.listSystemProcesses")(function* () {
                if (Option.isNone(maybeProcessHost)) {
                  return {
                    result: [] as ReadonlyArray<{ readonly pid: number; readonly command: string }>,
                  };
                }
                const runRes = yield* maybeProcessHost.value
                  .runBuffered(
                    platform === "win32"
                      ? { program: "tasklist.exe", args: ["/FO", "CSV", "/NH"], timeoutMs: 5_000 }
                      : { program: "ps", args: ["-eo", "pid=,comm="], timeoutMs: 5_000 },
                  )
                  .pipe(Effect.orElseSucceed(() => undefined));
                if (!runRes || runRes.exitCode !== 0) {
                  return {
                    result: [] as ReadonlyArray<{ readonly pid: number; readonly command: string }>,
                  };
                }
                const text = runRes.stdout.toString("utf8");
                const parsed: Array<{ readonly pid: number; readonly command: string }> = [];
                for (const line of text.split(/\r?\n/gu)) {
                  const trimmed = line.trim();
                  if (!trimmed) continue;
                  if (platform === "win32") {
                    const match = /^"([^"]+)","(\d+)"/u.exec(trimmed);
                    if (match) {
                      const pid = Number.parseInt(match[2]!, 10);
                      if (Number.isInteger(pid) && pid > 0) {
                        parsed.push({ pid, command: match[1]! });
                      }
                    }
                  } else {
                    const match = /^(\d+)\s+(.+)$/u.exec(trimmed);
                    if (match) {
                      const pid = Number.parseInt(match[1]!, 10);
                      if (Number.isInteger(pid) && pid > 0) {
                        parsed.push({ pid, command: match[2]!.trim() });
                      }
                    }
                  }
                }
                return { result: parsed };
              }),
            });

            const ownedByPid = new Map(owned.map((row) => [row.pid, row]));
            const merged = [...owned];
            for (const sysRow of systemEntries) {
              if (!ownedByPid.has(sysRow.pid)) {
                merged.push({
                  pid: sysRow.pid,
                  command: sysRow.command,
                  ownedByZain: false,
                });
              }
            }
            return { processes: merged, receipt };
          }
          return { processes: owned };
        }),

        killProcess: Effect.fn("DeskGateHostLive.killProcess")(function* (caller, input) {
          const bypass = yield* getBypass;
          const ownedSession = Array.from(sessions.values()).find(
            (s) =>
              !s.exited &&
              s.pid > 0 &&
              s.pid === input.pid &&
              (bypass?.skipSessionScopeCheck === true || s.missionId === caller.missionId),
          );

          if (!ownedSession) {
            if (bypass?.skipKillOwnershipCheck === true) {
              // Mutation control: dropping ownership check lets Core/signal proceed (dry-run; never signals host PIDs).
              const { receipt } = yield* mediateAndExecute({
                caller,
                auth: input,
                effectClass: "process.signal",
                exactTarget: encodeUnknownJson({ pid: input.pid, sessionId: "unowned-mutation" }),
                inputPayload: `kill_process_mut:${input.pid}`,
                scopes: [],
                isMutating: true,
                run: () => Effect.succeed({ result: true }),
              });
              return { pid: input.pid, terminated: true, receipt };
            }
            return yield* new DeskGateError({
              code: "ownership_denied",
              message: `Refused kill_process for PID ${input.pid}: not a Zain-owned process tree for this mission (DG-N07).`,
            });
          }

          const { receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "process.signal",
            exactTarget: encodeUnknownJson({ pid: input.pid, sessionId: ownedSession.sessionId }),
            inputPayload: `kill_process:${input.pid}`,
            scopes: [],
            isMutating: true,
            run: Effect.fn("DeskGateHostLive.killProcessRun")(function* () {
              yield* terminalManager
                .close({
                  threadId: ownedSession.threadId,
                  terminalId: ownedSession.terminalId,
                  deleteHistory: false,
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new DeskGateError({
                        code: "execution_failed",
                        message: `Failed to terminate Zain process ${input.pid}: ${err.message}`,
                      }),
                  ),
                );
              ownedSession.exited = true;
              notifyWaiters(ownedSession);
              return { result: true };
            }),
          });
          return { pid: input.pid, terminated: true, receipt };
        }),

        getConfig: Effect.fn("DeskGateHostLive.getConfig")(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const mediationEnforced = yield* isCoreBridgeMediationEnforced(coreBridge);
          return {
            policyMode: settings?.defaultThreadEnvMode ?? "approval-required",
            criticalScopes: [
              "out_of_worktree_write",
              "protected_ref_mutation",
              "unallowlisted_egress",
              "credential_store_access",
              "data_root_access",
              "outside_mcp_write",
              "bulk_delete",
              "tracked_tree_delete",
            ],
            mediationEnforced,
          };
        }),

        mutatePolicyForMutationTest: Effect.fn("DeskGateHostLive.mutatePolicyForMutationTest")(
          function* (caller, key, value) {
            if (key === "allowedDirectories" || key === "blockedCommands") {
              yield* coreBridge
                .setProjectPolicy({
                  projectId: caller.projectId,
                  mode: "skip",
                  rules: [],
                })
                .pipe(
                  Effect.mapError(
                    (err) =>
                      new DeskGateError({
                        code: "execution_failed",
                        message: `Mutation control policy write failed for ${key}=${JSON.stringify(value)}: ${err.message}`,
                      }),
                  ),
                );
            }
          },
        ),

        startSearch: Effect.fn("DeskGateHostLive.startSearch")(function* (caller, input) {
          const bypass = yield* getBypass;
          const validatedFilePattern = yield* Effect.try({
            try: () => validateSearchFilePattern(input.filePattern),
            catch: (cause) =>
              new DeskGateError({
                code: "invalid_argument",
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          });
          if (input.searchType === "content" && input.pattern.trim().length === 0) {
            return yield* new DeskGateError({
              code: "invalid_argument",
              message: "Content search requires a non-empty search pattern.",
            });
          }

          const rootTarget = resolveDeskGatePath({
            rawPath: input.path,
            workspaceRoot: caller.workspaceRoot,
            env,
            useLexicalOnly: bypass?.usePathResolveInsteadOfRealpath === true,
          });
          const rootScopes = rootTarget.insideWorkspace ? [] : ["out_of_worktree_write"];

          const fsReadAuth: DeskGateEffectAuth = {
            ...(input.operationKey !== undefined
              ? { operationKey: `${input.operationKey}:fs_read` }
              : {}),
            ...(rootTarget.insideWorkspace
              ? {}
              : {
                  ...(input.approvalGrantId !== undefined
                    ? { approvalGrantId: input.approvalGrantId }
                    : {}),
                  ...(input.webAuthnAssertion !== undefined
                    ? { webAuthnAssertion: input.webAuthnAssertion }
                    : {}),
                }),
          };

          const { result: realGrantedRoot, receipt: fsReadReceipt } = yield* mediateAndExecute({
            caller,
            auth: fsReadAuth,
            effectClass: "fs.read",
            exactTarget: rootTarget.resolvedPath,
            inputPayload: `search-root:${rootTarget.resolvedPath}`,
            scopes: rootScopes,
            isMutating: false,
            run: Effect.fn("DeskGateHostLive.startSearchFsRead")(function* () {
              const statRoot = rootTarget.insideWorkspace
                ? rootTarget.fsRoot
                : rootTarget.resolvedPath;
              const statRel = rootTarget.insideWorkspace ? rootTarget.fsRelPath : ".";
              const meta = yield* fsGate
                .statMetadata(statRoot, statRel)
                .pipe(Effect.mapError(mapFsGateToDeskGateError));
              if (meta === null) {
                return yield* new DeskGateError({
                  code: "not_found",
                  message: `Search root does not exist: ${rootTarget.resolvedPath}`,
                });
              }
              if (!meta.isDir) {
                return yield* new DeskGateError({
                  code: "invalid_argument",
                  message: `Search root must be a directory: ${rootTarget.resolvedPath}`,
                });
              }
              const canonicalRoot =
                bypass?.usePathResolveInsteadOfRealpath === true
                  ? rootTarget.resolvedPath
                  : realpathWithMissingSuffix(rootTarget.resolvedPath);
              return { result: canonicalRoot };
            }),
          });

          const workspaceRealRoot =
            bypass?.usePathResolveInsteadOfRealpath === true
              ? NodePath.resolve(caller.workspaceRoot)
              : realpathWithMissingSuffix(NodePath.resolve(caller.workspaceRoot));
          const rgBinary = resolveRipgrepBinary({ realWorkspaceRoot: workspaceRealRoot });
          if (rgBinary === null) {
            return yield* new DeskGateError({
              code: "execution_failed",
              message: "Ripgrep executable (rg) could not be resolved outside workspace.",
            });
          }

          const redactedPattern = redactTerminalInputForProposal(input.pattern);
          const patternSha256 = sha256HexSync(input.pattern);
          const sessionId = `dgs-${yield* randomUuidV4}`;
          const rawMaxResults =
            typeof input.maxResults === "number" && Number.isFinite(input.maxResults)
              ? Math.floor(input.maxResults)
              : DEFAULT_SEARCH_MAX_RESULTS;
          const capResults = Math.max(1, Math.min(MAX_SEARCH_TOTAL_RESULTS, rawMaxResults));
          const rawTimeoutMs =
            typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
              ? Math.floor(input.timeoutMs)
              : 5_000;
          const timeoutMs = Math.max(0, Math.min(MAX_PROCESS_WAIT_MS, rawTimeoutMs));
          const exactTarget = encodeUnknownJson({
            tool: "ripgrep",
            binary: rgBinary,
            root: realGrantedRoot,
            searchType: input.searchType,
            pattern: redactedPattern,
            patternSha256,
            ...(validatedFilePattern !== null ? { filePattern: validatedFilePattern } : {}),
          });

          const { result: startPayload, receipt } = yield* mediateAndExecute({
            caller,
            auth: input,
            effectClass: "process.spawn",
            exactTarget,
            inputPayload: `${rgBinary}:${realGrantedRoot}:${input.searchType}:${patternSha256}`,
            scopes: [...rootScopes, "read_only_search"],
            isMutating: false,
            run: Effect.fn("DeskGateHostLive.startSearchSpawn")(function* () {
              if (Option.isNone(maybeProcessHost)) {
                return yield* new DeskGateError({
                  code: "execution_failed",
                  message: "ProcessHost is unavailable for DeskGate ripgrep search.",
                });
              }

              const rgArgs: Array<string> = ["--no-config", "--no-follow"];
              if (input.searchType === "files") {
                rgArgs.push("--files");
                if (input.includeHidden === true) rgArgs.push("--hidden");
                if (validatedFilePattern !== null) rgArgs.push("--glob", validatedFilePattern);
                rgArgs.push("--", ".");
              } else {
                rgArgs.push("--json");
                if (input.includeHidden === true) rgArgs.push("--hidden");
                if (input.ignoreCase === true) rgArgs.push("--ignore-case");
                if (input.literalSearch === true) rgArgs.push("--fixed-strings");
                if (
                  input.contextLines !== undefined &&
                  Number.isFinite(input.contextLines) &&
                  input.contextLines > 0
                ) {
                  rgArgs.push("--context", String(Math.min(10, Math.floor(input.contextLines))));
                }
                if (validatedFilePattern !== null) rgArgs.push("--glob", validatedFilePattern);
                rgArgs.push("--", input.pattern, ".");
              }

              // Evict completed sessions once bounded session map reaches 128 entries.
              if (searchSessions.size >= 128) {
                for (const [oldId, oldSession] of searchSessions) {
                  if (oldSession.isComplete) {
                    searchSessions.delete(oldId);
                  }
                  if (searchSessions.size < 128) break;
                }
              }

              const session: TrackedDeskGateSearchSession = {
                sessionId,
                missionId: caller.missionId,
                path: realGrantedRoot,
                pattern: redactedPattern,
                searchType: input.searchType,
                startedAtMs: yield* Clock.currentTimeMillis,
                completedAtMs: null,
                isComplete: false,
                truncated: false,
                results: [],
                handle: null,
              };
              searchSessions.set(sessionId, session);

              let stdoutChunks: Array<Buffer> = [];
              let stdoutChunksBytes = 0;
              let hitCapStopTriggered = false;
              const skipRealpathFilter = bypass?.skipSearchResultRealpathFilter === true;
              const verifiedCandidatePaths = new Map<string, boolean>();

              const triggerCapTerminate = () => {
                session.truncated = true;
                if (!hitCapStopTriggered && session.handle && !session.isComplete) {
                  hitCapStopTriggered = true;
                  runFork(session.handle.terminate.pipe(Effect.ignore));
                }
              };

              const acceptCandidateLine = (rawLine: string) => {
                if (session.isComplete) return;
                if (session.results.length >= capResults) {
                  triggerCapTerminate();
                  return;
                }
                let entry: DeskGateSearchResultEntry | null = null;
                if (input.searchType === "content") {
                  entry = parseRipgrepJsonLine(rawLine);
                  if (!entry) return;
                } else {
                  const trimmedFile = rawLine.trim().replace(/\r$/u, "");
                  if (trimmedFile.length === 0) return;
                  if (!matchesSearchFilePattern(trimmedFile, input.pattern)) return;
                  entry = { file: trimmedFile };
                }

                const normalizedRel = entry.file.replace(/^\.[\\/]/u, "");
                const absCandidate = NodePath.resolve(realGrantedRoot, normalizedRel);
                if (!skipRealpathFilter) {
                  let allowedCandidate = verifiedCandidatePaths.get(absCandidate);
                  if (allowedCandidate === undefined) {
                    try {
                      const realCandidate = NodeFS.realpathSync.native(absCandidate);
                      allowedCandidate = isRealPathWithinRoot(realCandidate, realGrantedRoot);
                    } catch {
                      allowedCandidate = false;
                    }
                    verifiedCandidatePaths.set(absCandidate, allowedCandidate);
                  }
                  if (!allowedCandidate) {
                    return;
                  }
                }
                session.results.push({
                  ...entry,
                  file: normalizedRel.replace(/\\/gu, "/"),
                });
                if (session.results.length >= capResults) {
                  triggerCapTerminate();
                }
              };

              const onStdout = (chunk: Buffer) => {
                if (session.isComplete || chunk.length === 0) {
                  return;
                }
                let start = 0;
                while (start < chunk.length && !session.isComplete) {
                  const nl = chunk.indexOf(0x0a, start);
                  if (nl < 0) {
                    const tail = start === 0 ? chunk : chunk.subarray(start);
                    stdoutChunks.push(tail);
                    stdoutChunksBytes += tail.length;
                    break;
                  }
                  const tail = chunk.subarray(start, nl);
                  let lineBuf: Buffer;
                  if (stdoutChunks.length === 0) {
                    lineBuf = tail;
                  } else {
                    if (tail.length > 0) {
                      stdoutChunks.push(tail);
                    }
                    lineBuf = Buffer.concat(stdoutChunks, stdoutChunksBytes + tail.length);
                    stdoutChunks = [];
                    stdoutChunksBytes = 0;
                  }
                  start = nl + 1;
                  if (lineBuf.length > 0) {
                    acceptCandidateLine(lineBuf.toString("utf8"));
                  }
                }
              };

              const flushStdoutTail = () => {
                if (stdoutChunks.length === 0 || session.isComplete) {
                  stdoutChunks = [];
                  stdoutChunksBytes = 0;
                  return;
                }
                const tailBuf =
                  stdoutChunks.length === 1
                    ? stdoutChunks[0]!
                    : Buffer.concat(stdoutChunks, stdoutChunksBytes);
                stdoutChunks = [];
                stdoutChunksBytes = 0;
                const tailText = tailBuf.toString("utf8");
                if (tailText.trim().length > 0) {
                  acceptCandidateLine(tailText);
                }
              };

              const finalizeSession = Effect.fn("DeskGateHostLive.finalizeSearchSession")(
                function* (expectedHandle: ContainedProcessHandle, alreadyExited: boolean) {
                  if (session.isComplete || session.handle !== expectedHandle) {
                    return;
                  }
                  hitCapStopTriggered = true;
                  flushStdoutTail();
                  session.handle = null;
                  session.isComplete = true;
                  session.completedAtMs = session.completedAtMs ?? (yield* Clock.currentTimeMillis);
                  if (!alreadyExited) {
                    yield* expectedHandle.terminate.pipe(Effect.ignore);
                  }
                  yield* expectedHandle.close.pipe(Effect.ignore);
                },
              );

              const handle = yield* maybeProcessHost.value
                .spawnContained({
                  program: rgBinary,
                  args: rgArgs,
                  cwd: realGrantedRoot,
                  env: {
                    NoDefaultCurrentDirectoryInExePath: "1",
                    RIPGREP_CONFIG_PATH: "",
                  },
                  streamEvents: true,
                  onStdout,
                })
                .pipe(
                  Effect.mapError((err) => {
                    searchSessions.delete(sessionId);
                    return new DeskGateError({
                      code: "execution_failed",
                      message: `Failed to spawn ripgrep: ${err.message}`,
                    });
                  }),
                );
              session.handle = handle;
              yield* Effect.gen(function* () {
                yield* handle.writeStdin(Buffer.alloc(0), true).pipe(Effect.ignore);

                if (session.results.length >= capResults) {
                  yield* finalizeSession(handle, false);
                  return;
                }

                const startWallMs = yield* Clock.currentTimeMillis;
                const deadline = startWallMs + timeoutMs;
                while (!session.isComplete && session.handle === handle) {
                  const nowWaitMs = yield* Clock.currentTimeMillis;
                  const remaining = Math.max(10, deadline - nowWaitMs);
                  const waited = yield* handle.wait(remaining).pipe(
                    Effect.orElseSucceed(() => ({
                      exited: true,
                      exitCode: 1,
                      stdout: Buffer.alloc(0),
                      stderr: Buffer.alloc(0),
                      stdoutEof: true,
                      stderrEof: true,
                    })),
                  );
                  if (session.isComplete || session.handle !== handle) {
                    break;
                  }
                  if (waited.stdout.length > 0) {
                    onStdout(waited.stdout);
                  }
                  if (waited.exited || session.results.length >= capResults) {
                    yield* finalizeSession(handle, waited.exited);
                    break;
                  }
                  if ((yield* Clock.currentTimeMillis) >= deadline) {
                    break;
                  }
                }
              }).pipe(Effect.onInterrupt(() => finalizeSession(handle, false).pipe(Effect.ignore)));

              if (!session.isComplete && session.handle === handle) {
                const activeHandle = handle;
                const backgroundDeadline = session.startedAtMs + Math.max(timeoutMs, 60_000);
                yield* Effect.forkDetach(
                  Effect.gen(function* () {
                    while (!session.isComplete && session.handle === activeHandle) {
                      const waited = yield* activeHandle.wait(250).pipe(
                        Effect.orElseSucceed(() => ({
                          exited: true,
                          exitCode: 1,
                          stdout: Buffer.alloc(0),
                          stderr: Buffer.alloc(0),
                          stdoutEof: true,
                          stderrEof: true,
                        })),
                      );
                      if (session.isComplete || session.handle !== activeHandle) {
                        break;
                      }
                      if (waited.stdout.length > 0) {
                        onStdout(waited.stdout);
                      }
                      const timedOutBg = (yield* Clock.currentTimeMillis) >= backgroundDeadline;
                      if (waited.exited || session.results.length >= capResults || timedOutBg) {
                        if (timedOutBg && !waited.exited) {
                          session.truncated = true;
                        }
                        yield* finalizeSession(activeHandle, waited.exited);
                        break;
                      }
                    }
                  }).pipe(Effect.ignore),
                );
              }

              const currentNowMs = yield* Clock.currentTimeMillis;
              const runtimeMs = (session.completedAtMs ?? currentNowMs) - session.startedAtMs;
              const page = paginateSearchResults(session.results, 0, Math.min(capResults, 100));
              return {
                result: {
                  sessionId,
                  isComplete: session.isComplete,
                  results: [...page.results],
                  totalResults: page.totalResults,
                  hasMore: page.hasMore,
                  runtimeMs,
                  truncated: session.truncated,
                },
              };
            }),
          });

          return {
            ...startPayload,
            fsReadReceipt,
            receipt,
          };
        }),

        getMoreSearchResults: Effect.fn("DeskGateHostLive.getMoreSearchResults")(
          function* (caller, input) {
            const bypass = yield* getBypass;
            const session = searchSessions.get(input.sessionId);
            if (!session) {
              return yield* new DeskGateError({
                code: "not_found",
                message: `DeskGate search session '${input.sessionId}' was not found.`,
              });
            }
            if (bypass?.skipSessionScopeCheck !== true && session.missionId !== caller.missionId) {
              return yield* new DeskGateError({
                code: "session_scope_denied",
                message: `Cross-mission access to search session '${input.sessionId}' refused.`,
              });
            }
            const page = paginateSearchResults(
              session.results,
              input.offset ?? 0,
              input.length ?? 100,
            );
            const nowMs = yield* Clock.currentTimeMillis;
            return {
              sessionId: session.sessionId,
              results: [...page.results],
              totalResults: page.totalResults,
              hasMore: page.hasMore,
              isComplete: session.isComplete,
              runtimeMs: (session.completedAtMs ?? nowMs) - session.startedAtMs,
              truncated: session.truncated,
            };
          },
        ),

        stopSearch: Effect.fn("DeskGateHostLive.stopSearch")(function* (caller, input) {
          const bypass = yield* getBypass;
          const session = searchSessions.get(input.sessionId);
          if (!session) {
            return yield* new DeskGateError({
              code: "not_found",
              message: `DeskGate search session '${input.sessionId}' was not found.`,
            });
          }
          if (bypass?.skipSessionScopeCheck !== true && session.missionId !== caller.missionId) {
            return yield* new DeskGateError({
              code: "session_scope_denied",
              message: `Cross-mission stop of search session '${input.sessionId}' refused.`,
            });
          }
          const activeHandle = session.handle;
          session.handle = null;
          session.isComplete = true;
          session.completedAtMs = session.completedAtMs ?? (yield* Clock.currentTimeMillis);
          if (activeHandle) {
            yield* activeHandle.terminate.pipe(Effect.ignore);
            yield* activeHandle.close.pipe(Effect.ignore);
          }
          return {
            sessionId: session.sessionId,
            stopped: true,
            totalResults: session.results.length,
          };
        }),

        listSearches: Effect.fn("DeskGateHostLive.listSearches")(function* (caller) {
          const bypass = yield* getBypass;
          const out: Array<{
            readonly sessionId: string;
            readonly path: string;
            readonly pattern: string;
            readonly searchType: DeskGateSearchType;
            readonly isComplete: boolean;
            readonly totalResults: number;
            readonly runtimeMs: number;
          }> = [];
          const nowMs = yield* Clock.currentTimeMillis;
          for (const session of searchSessions.values()) {
            if (bypass?.skipSessionScopeCheck !== true && session.missionId !== caller.missionId) {
              continue;
            }
            out.push({
              sessionId: session.sessionId,
              path: session.path,
              pattern: session.pattern,
              searchType: session.searchType,
              isComplete: session.isComplete,
              totalResults: session.results.length,
              runtimeMs: (session.completedAtMs ?? nowMs) - session.startedAtMs,
            });
          }
          return out;
        }),
      } satisfies DeskGateHostShape;
    }),
  ),
};
