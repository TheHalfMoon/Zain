// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import {
  AcpCorePepService,
  type AcpCorePepServiceShape,
  type AcpPendingPermissionProposal,
  type AcpRuntimePolicy,
} from "@thehalfmoon/provider-acp/server/clientPolicy";
import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { CoreBridgeError } from "../../coreBridge/CoreBridge.ts";
import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../../coreBridge/CoreBridgeService.ts";
import { FsGate, FsGateError } from "../../fsGate/FsGate.ts";
import { OrchestrationEventStore } from "../../persistence/OrchestrationEventStore.ts";
import {
  makeContainedChildProcessSpawner,
  ProcessHost,
  resolveSafeWindowsCmdExecution,
} from "../../process/ProcessHost.ts";
import {
  classifyProviderToolEffect,
  completeHumanApprovedProviderTool,
  mediateProviderToolProposal,
  normalizeAcpWireApprovalDecision,
  ProviderApprovalMediationBypassService,
} from "../../security/ProviderApprovalMediation.ts";
import {
  ProviderContainmentBypassService,
  evaluateProviderToolContainment,
} from "../../security/ProviderContainmentFloor.ts";
import { settleOrReconcileMediatedDispatch } from "../../security/EffectMediationTagging.ts";
import { registerAdapterGrantInvalidator } from "../../security/GrantLifecycle.ts";
import { syncProjectCorePolicyIfConfigured } from "../../security/CorePolicyCompiler.ts";
import * as ServerSettings from "../../serverSettings.ts";

const ACP_FILE_MAX_BYTES = 8 * 1024 * 1024;
let nextAcpPepLayerId = 0;

const PRE_MUTATION_FS_GATE_CODES = new Set([
  "reparse_point_rejected",
  "hardlink_rejected",
  "outside_root",
  "invalid_name",
  "case_sensitive_directory",
  "preimage_mismatch",
  "cross_volume_rejected",
]);

/** Test-only bypass flags for T1 / FSG-01 / T2 mutation controls; zero production callers. */
export interface AcpS3PepBypassFlags {
  readonly skipCorePropose?: boolean | undefined;
  readonly skipFsGate?: boolean | undefined;
  readonly skipProcessHost?: boolean | undefined;
}

const sha256Hex = (raw: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });

function isSubpathOrEqual(rel: string): boolean {
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel))
  );
}

function relativeInsideRoot(root: string, candidate: string): string | null {
  const rel = NodePath.relative(NodePath.resolve(root), NodePath.resolve(candidate));
  return rel !== "" && rel !== "." && isSubpathOrEqual(rel) ? rel : null;
}

function pathsOverlap(first: string, second: string, platform: NodeJS.Platform): boolean {
  if (first.trim().length === 0 || second.trim().length === 0) return false;
  const normalizeForPlatform = (value: string) => {
    const resolved = NodePath.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const a = normalizeForPlatform(first);
  const b = normalizeForPlatform(second);
  return isSubpathOrEqual(NodePath.relative(a, b)) || isSubpathOrEqual(NodePath.relative(b, a));
}

function resolveWorktreeTarget(
  cwd: string | null,
  requestPath: string,
): {
  readonly normalizedCwd: string | null;
  readonly exactTarget: string;
  readonly relativePath: string | null;
  readonly outsideWorktree: boolean;
} {
  const normalizedCwd = cwd !== null && cwd.trim().length > 0 ? NodePath.resolve(cwd) : null;
  if (normalizedCwd === null) {
    return {
      normalizedCwd: null,
      exactTarget: NodePath.resolve(requestPath),
      relativePath: null,
      outsideWorktree: true,
    };
  }
  const exactTarget = NodePath.isAbsolute(requestPath)
    ? NodePath.resolve(requestPath)
    : NodePath.resolve(normalizedCwd, requestPath);
  const rel = relativeInsideRoot(normalizedCwd, exactTarget);
  return {
    normalizedCwd,
    exactTarget,
    relativePath: rel,
    outsideWorktree: rel === null,
  };
}

function resolveAcpMissionAndPrincipal(input: {
  readonly sessionId: string;
  readonly threadId?: string | undefined;
}): { readonly missionId: string; readonly principalId: string } {
  const missionId =
    input.threadId !== undefined && input.threadId.trim().length > 0
      ? input.threadId.trim()
      : input.sessionId;
  return {
    missionId,
    principalId: `acp:session:${missionId}`,
  };
}

function projectIdForPolicy(policy: AcpRuntimePolicy): string {
  return (
    policy.coreRuntimeGrant?.projectId ??
    (policy.cwd !== null && policy.cwd.trim().length > 0
      ? NodePath.resolve(policy.cwd)
      : "acp-session")
  );
}

function permissionModeForPolicy(policy: AcpRuntimePolicy): "manual" | "auto" | "skip" {
  const grant = policy.coreRuntimeGrant;
  if (grant?.mediated === true && !grant.allowBypassPermissions) {
    if (policy.runtimeMode === "approval-required" || grant.effectiveMode === "manual") {
      return "manual";
    }
    if (grant.effectiveMode === "skip") {
      return "skip";
    }
    return "auto";
  }
  switch (policy.runtimeMode) {
    case "approval-required":
      return "manual";
    case "auto":
    case "auto-accept-edits":
      return "auto";
    case "full-access":
      return "skip";
  }
}

function toInternalAcpError(prefix: string, cause: unknown): EffectAcpErrors.AcpRequestError {
  const detail =
    cause instanceof CoreBridgeError || cause instanceof FsGateError || cause instanceof Error
      ? cause.message
      : String(cause);
  return EffectAcpErrors.AcpRequestError.internalError(`${prefix}: ${detail}`, undefined, {
    cause,
  });
}

function sanitizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const entries = Object.entries(env).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function sliceUtf8Lines(
  bytes: Buffer,
  requestPath: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
  if (bytes.byteLength > ACP_FILE_MAX_BYTES) {
    return Effect.fail(
      EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${requestPath}' exceeds ${ACP_FILE_MAX_BYTES} bytes.`,
      ),
    );
  }
  return Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () =>
      EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${requestPath}' is not a UTF-8 text file.`,
      ),
  }).pipe(
    Effect.flatMap((text) => {
      if (text.includes("\0")) {
        return Effect.fail(
          EffectAcpErrors.AcpRequestError.invalidParams(
            `File '${requestPath}' contains binary data.`,
          ),
        );
      }
      if (line == null && limit == null) {
        return Effect.succeed({ content: text });
      }
      const lines = text.split("\n");
      const start = Math.max(0, (line ?? 1) - 1);
      const end = limit == null ? lines.length : Math.min(lines.length, start + limit);
      return Effect.succeed({ content: lines.slice(start, end).join("\n") });
    }),
  );
}

function extractPermissionTargets(
  params: EffectAcpSchema.RequestPermissionRequest,
  mappedKind: "read" | "write" | "exec",
): {
  readonly targetPaths: ReadonlyArray<string>;
  readonly commandText: string | undefined;
} {
  const targetPaths: Array<string> = [];
  for (const loc of params.toolCall.locations ?? []) {
    if (typeof loc.path === "string" && loc.path.trim().length > 0) {
      targetPaths.push(loc.path.trim());
    }
  }
  const rawInput = params.toolCall.rawInput;
  const cmdParts: Array<string> = [];
  if (typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const key of ["file_path", "notebook_path", "path", "filePath", "directory"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        targetPaths.push(val.trim());
      }
    }
    if (Array.isArray(rec.edits)) {
      for (const item of rec.edits) {
        if (typeof item === "object" && item !== null) {
          const fp = Reflect.get(item, "file_path") ?? Reflect.get(item, "path");
          if (typeof fp === "string" && fp.trim().length > 0) {
            targetPaths.push(fp.trim());
          }
        }
      }
    }
    for (const key of ["command", "cmd", "script"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        cmdParts.push(val.trim());
        break;
      }
    }
  }
  if (mappedKind === "exec" && typeof params.toolCall.title === "string") {
    const trimmedTitle = params.toolCall.title.trim();
    if (trimmedTitle.length > 0 && !cmdParts.includes(trimmedTitle)) {
      cmdParts.push(trimmedTitle);
    }
  }
  return {
    targetPaths,
    commandText: cmdParts.length > 0 ? cmdParts.join(" ") : undefined,
  };
}

export function makeAcpCorePepLayer(
  bypass: AcpS3PepBypassFlags = {},
): Layer.Layer<AcpCorePepService, never, CoreBridgeService | FsGate> {
  return Layer.effect(
    AcpCorePepService,
    Effect.gen(function* () {
      const coreBridge = yield* CoreBridgeService;
      const fsGate = yield* FsGate;
      const maybeProcessHost = yield* Effect.serviceOption(ProcessHost);
      const maybeHostEnv = yield* Effect.serviceOption(HostProcess.Environment);
      const layerContainmentBypass = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderContainmentBypassService),
      );
      const layerApprovalBypass = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderApprovalMediationBypassService),
      );
      const scopedSessionGrants = new Map<string, string>();
      const sessionGrantKey = (
        projectId: string,
        principalId: string,
        effectClass: string,
        exactTarget: string,
      ) => `${projectId}\0${principalId}\0${effectClass}\0${exactTarget}`;
      const unregisterPepLayerInvalidator = registerAdapterGrantInvalidator({
        id: `acp-pep-layer:${++nextAcpPepLayerId}`,
        provider: "acp",
        evictGrant: (grantId) => {
          let evicted = false;
          for (const [k, v] of scopedSessionGrants.entries()) {
            if (v === grantId) {
              scopedSessionGrants.delete(k);
              evicted = true;
            }
          }
          return evicted;
        },
        evictAllScopedGrants: () => {
          scopedSessionGrants.clear();
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(unregisterPepLayerInvalidator));
      const mediationEnforced = yield* isCoreBridgeMediationEnforced(coreBridge);
      const isRequestMediated = (policy: AcpRuntimePolicy): boolean =>
        mediationEnforced ||
        policy.coreRuntimeGrant?.mediated === true ||
        bypass.skipCorePropose !== undefined ||
        bypass.skipFsGate !== undefined ||
        bypass.skipProcessHost !== undefined;
      const maybeEventStore = yield* Effect.serviceOption(OrchestrationEventStore);
      const layerServerSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const maybePlatform = yield* Effect.serviceOption(HostProcess.Platform);
      const platform = Option.getOrElse(maybePlatform, HostProcess.Platform.defaultValue);

      const syncConfiguredPolicyForAcp = Effect.fn("AcpCorePepLive.syncConfiguredPolicyForAcp")(
        function* (
          projectId: string,
          policy: AcpRuntimePolicy,
        ): Effect.fn.Return<"manual" | "auto" | "skip"> {
          const baseMode = permissionModeForPolicy(policy);
          const activeSettings = Option.orElse(
            yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
            () => layerServerSettings,
          );
          if (Option.isSome(activeSettings)) {
            const resolved = yield* Effect.option(activeSettings.value.getSettings);
            if (Option.isSome(resolved)) {
              const synced = yield* Effect.option(
                syncProjectCorePolicyIfConfigured({
                  bridge: coreBridge,
                  settings: resolved.value,
                  projectId,
                }),
              );
              if (Option.isSome(synced) && synced.value.isConfigured) {
                if (baseMode === "manual" || synced.value.mode === "manual") {
                  return "manual";
                }
                if (synced.value.mode === "skip" || baseMode === "skip") {
                  return "skip";
                }
              }
            }
          }
          return baseMode;
        },
      );

      const mediateReadTextFile: AcpCorePepServiceShape["mediateReadTextFile"] = Effect.fn(
        "AcpCorePepLive.mediateReadTextFile",
      )(function* (input) {
        const target = resolveWorktreeTarget(input.runtimePolicy.cwd, input.request.path);
        const callContainmentBypass =
          Option.getOrUndefined(yield* Effect.serviceOption(ProviderContainmentBypassService)) ??
          layerContainmentBypass;
        const mediatedReq = isRequestMediated(input.runtimePolicy);
        const containmentVerdict = evaluateProviderToolContainment({
          toolKind: "read",
          targetPaths: [target.exactTarget],
          workspaceRoot: input.runtimePolicy.cwd,
          dataRoot: coreBridge.dataRoot,
          mediated: true,
          hasOutOfWorktreeGrant: !mediatedReq,
          platform,
          bypass: callContainmentBypass,
        });
        if (!containmentVerdict.allowed) {
          return yield* EffectAcpErrors.AcpRequestError.internalError(containmentVerdict.detail);
        }
        if (!mediatedReq) {
          return yield* input.fallbackRead();
        }
        const projectId = projectIdForPolicy(input.runtimePolicy);
        const { missionId, principalId } = resolveAcpMissionAndPrincipal(input);
        const permissionMode = yield* syncConfiguredPolicyForAcp(projectId, input.runtimePolicy);
        const nonce = yield* randomUuidV4;
        const inputDigest = yield* sha256Hex(
          `${missionId}:${target.exactTarget}:${String(input.request.line ?? "")}:${String(input.request.limit ?? "")}`,
        );

        let containedRoot: string | null = null;
        let containedRelPath: string | null = null;
        if (!pathsOverlap(target.exactTarget, coreBridge.dataRoot, platform)) {
          if (
            !target.outsideWorktree &&
            target.normalizedCwd !== null &&
            target.relativePath !== null &&
            !pathsOverlap(target.normalizedCwd, coreBridge.dataRoot, platform)
          ) {
            containedRoot = target.normalizedCwd;
            containedRelPath = target.relativePath;
          } else {
            for (const extraRoot of input.allowedExtraRoots ?? []) {
              if (
                extraRoot.trim().length === 0 ||
                pathsOverlap(extraRoot, coreBridge.dataRoot, platform)
              ) {
                continue;
              }
              const rel = relativeInsideRoot(extraRoot, target.exactTarget);
              if (rel !== null) {
                containedRoot = NodePath.resolve(extraRoot);
                containedRelPath = rel;
                break;
              }
            }
          }
        }

        let dispatchId: string | null = null;
        if (bypass.skipCorePropose !== true) {
          if (!(yield* coreBridge.isAvailable)) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              "Trusted Core is unavailable for ACP fs/read_text_file",
            );
          }
          const proposed = yield* coreBridge
            .proposeEffect({
              projectId,
              logicalOperationId: `acp-s3-read:${missionId}:${target.exactTarget}:${nonce}`,
              effectClass: "acp.fs.read_text_file",
              exactTarget: target.exactTarget,
              inputDigest,
              principalId,
              missionId,
              mediation: "MEDIATED",
              permissionMode,
              ...(target.outsideWorktree ? { scopes: ["out_of_worktree_read"] } : {}),
            })
            .pipe(
              Effect.mapError((err) => toInternalAcpError("Core propose ACP read failed", err)),
            );
          if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              `Trusted Core refused ACP fs/read_text_file (${proposed.decision}): ${proposed.policyReason ?? target.exactTarget}`,
            );
          }
          const dispatched = yield* coreBridge
            .dispatchEffect({
              projectId,
              grantId: proposed.grantId,
              executionIdentity: `acp-s3-read:${input.sessionId}:${nonce}`,
            })
            .pipe(
              Effect.mapError((err) => toInternalAcpError("Core dispatch ACP read failed", err)),
            );
          dispatchId = dispatched.dispatchId;
        }

        const reportOutcome = (outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN", digest?: string) =>
          dispatchId === null
            ? Effect.void
            : coreBridge
                .reportEffect({
                  projectId,
                  dispatchId,
                  outcome,
                  ...(digest === undefined ? {} : { postconditionDigest: digest }),
                })
                .pipe(Effect.ignore);

        if (bypass.skipFsGate === true) {
          const fallbackExit = yield* Effect.result(input.fallbackRead());
          if (fallbackExit._tag === "Failure") {
            yield* reportOutcome("NOT_APPLIED");
            return yield* fallbackExit.failure;
          }
          yield* reportOutcome("APPLIED", inputDigest);
          return fallbackExit.success;
        }

        if (containedRoot === null || containedRelPath === null) {
          yield* reportOutcome("NOT_APPLIED");
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            `Path '${input.request.path}' is outside allowed ACP read roots and cannot cross FsGate.`,
          );
        }

        const readExit = yield* Effect.result(
          fsGate.readBytes(containedRoot, containedRelPath, { rejectHardlinks: true }),
        );
        if (readExit._tag === "Failure") {
          yield* reportOutcome("NOT_APPLIED");
          return yield* toInternalAcpError(
            `FsGate refused ACP read '${input.request.path}' [${readExit.failure.code}]`,
            readExit.failure,
          );
        }
        const response = yield* sliceUtf8Lines(
          readExit.success.bytes,
          input.request.path,
          input.request.line,
          input.request.limit,
        ).pipe(Effect.tapError(() => reportOutcome("NOT_APPLIED")));
        yield* reportOutcome("APPLIED", inputDigest);
        return response;
      });

      const mediateWriteTextFile: AcpCorePepServiceShape["mediateWriteTextFile"] = Effect.fn(
        "AcpCorePepLive.mediateWriteTextFile",
      )(function* (input) {
        const target = resolveWorktreeTarget(input.runtimePolicy.cwd, input.request.path);
        const callContainmentBypass =
          Option.getOrUndefined(yield* Effect.serviceOption(ProviderContainmentBypassService)) ??
          layerContainmentBypass;
        const mediatedReq = isRequestMediated(input.runtimePolicy);
        const containmentVerdict = evaluateProviderToolContainment({
          toolKind: "write",
          targetPaths: [target.exactTarget],
          workspaceRoot: input.runtimePolicy.cwd,
          dataRoot: coreBridge.dataRoot,
          mediated: true,
          hasOutOfWorktreeGrant: !mediatedReq,
          platform,
          bypass: callContainmentBypass,
        });
        if (!containmentVerdict.allowed) {
          return yield* EffectAcpErrors.AcpRequestError.internalError(containmentVerdict.detail);
        }
        if (!mediatedReq) {
          if (input.fallbackWrite === undefined) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              "ACP write fallback is unavailable.",
            );
          }
          return yield* input.fallbackWrite();
        }
        const contents = input.request.content;
        if (typeof contents !== "string") {
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            `Write to '${input.request.path}' requires UTF-8 text content.`,
          );
        }
        if (Buffer.byteLength(contents, "utf8") > ACP_FILE_MAX_BYTES) {
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            `Write to '${input.request.path}' exceeds ${ACP_FILE_MAX_BYTES} bytes.`,
          );
        }
        const projectId = projectIdForPolicy(input.runtimePolicy);
        const { missionId, principalId } = resolveAcpMissionAndPrincipal(input);
        const permissionMode = yield* syncConfiguredPolicyForAcp(projectId, input.runtimePolicy);
        const nonce = yield* randomUuidV4;
        const inputDigest = yield* sha256Hex(contents);

        let dispatchId: string | null = null;
        let grantId: string | undefined;
        let logicalOperationId: string | undefined;
        if (bypass.skipCorePropose !== true) {
          if (!(yield* coreBridge.isAvailable)) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              "Trusted Core is unavailable for ACP fs/write_text_file",
            );
          }
          logicalOperationId = `acp-s3-write:${missionId}:${target.exactTarget}:${nonce}`;
          const proposed = yield* coreBridge
            .proposeEffect({
              projectId,
              logicalOperationId,
              effectClass: "acp.fs.write",
              exactTarget: target.exactTarget,
              inputDigest,
              principalId,
              missionId,
              mediation: "MEDIATED",
              permissionMode,
              ...(target.outsideWorktree ? { scopes: ["out_of_worktree_write"] } : {}),
            })
            .pipe(
              Effect.mapError((err) => toInternalAcpError("Core propose ACP write failed", err)),
            );
          if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              `Trusted Core refused ACP fs/write_text_file (${proposed.decision}): ${proposed.policyReason ?? target.exactTarget}`,
            );
          }
          grantId = proposed.grantId;
          const dispatched = yield* coreBridge
            .dispatchEffect({
              projectId,
              grantId: proposed.grantId,
              executionIdentity: `acp-s3-write:${missionId}:${nonce}`,
            })
            .pipe(
              Effect.mapError((err) => toInternalAcpError("Core dispatch ACP write failed", err)),
            );
          dispatchId = dispatched.dispatchId;
        }

        const reportOutcome = (outcome: "APPLIED" | "NOT_APPLIED" | "UNKNOWN", digest?: string) =>
          dispatchId === null
            ? Effect.void
            : coreBridge
                .reportEffect({
                  projectId,
                  dispatchId,
                  outcome,
                  ...(digest === undefined ? {} : { postconditionDigest: digest }),
                })
                .pipe(Effect.ignore);

        const completeAppliedWrite = Effect.gen(function* () {
          if (dispatchId === null) return;
          const relMutationPath =
            target.relativePath !== null ? target.relativePath.replace(/\\/gu, "/") : null;
          const reported = yield* coreBridge
            .reportEffect({
              projectId,
              dispatchId,
              outcome: "APPLIED",
              postconditionDigest: inputDigest,
              contextId: principalId,
              ...(relMutationPath === null
                ? {}
                : {
                    treeMutations: [
                      {
                        relativePath: relMutationPath,
                        kind: "write",
                        mode: "100644",
                        contentSha256: inputDigest,
                      },
                    ],
                  }),
            })
            .pipe(
              Effect.mapError((err) => toInternalAcpError("Core report ACP write failed", err)),
            );
          if (Option.isSome(maybeEventStore)) {
            yield* maybeEventStore.value
              .appendRunReceiptLink({
                projectId,
                streamId: missionId,
                dispatchId,
                ...(grantId === undefined ? {} : { grantId }),
                ...(logicalOperationId === undefined ? {} : { logicalOperationId }),
                effectClass: "acp.fs.write",
                outcome: "APPLIED",
                ledgerSeq: reported.ledgerSeq,
                ledgerHash: reported.ledgerHash,
                status: "LINKED",
              })
              .pipe(Effect.ignore);
          }
        });

        if (bypass.skipFsGate === true) {
          if (input.fallbackWrite === undefined) {
            yield* reportOutcome("NOT_APPLIED");
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              "ACP write fallback missing under skipFsGate bypass.",
            );
          }
          const fallbackExit = yield* Effect.result(input.fallbackWrite());
          if (fallbackExit._tag === "Failure") {
            yield* reportOutcome("UNKNOWN");
            return yield* fallbackExit.failure;
          }
          yield* completeAppliedWrite;
          return fallbackExit.success;
        }

        if (
          target.outsideWorktree ||
          target.normalizedCwd === null ||
          target.relativePath === null
        ) {
          yield* reportOutcome("NOT_APPLIED");
          return yield* EffectAcpErrors.AcpRequestError.invalidParams(
            `Path '${input.request.path}' is outside the session worktree and cannot cross FsGate.`,
          );
        }

        const writeExit = yield* Effect.result(
          fsGate.writeAtomic(
            target.normalizedCwd,
            target.relativePath,
            Buffer.from(contents, "utf8"),
          ),
        );
        if (writeExit._tag === "Failure") {
          const outcome = PRE_MUTATION_FS_GATE_CODES.has(writeExit.failure.code)
            ? "NOT_APPLIED"
            : "UNKNOWN";
          yield* reportOutcome(outcome);
          return yield* toInternalAcpError(
            `FsGate rejected ACP write '${input.request.path}' [${writeExit.failure.code}]`,
            writeExit.failure,
          );
        }

        yield* completeAppliedWrite;
        return {};
      });

      const mediateTerminalCreate: AcpCorePepServiceShape["mediateTerminalCreate"] = Effect.fn(
        "AcpCorePepLive.mediateTerminalCreate",
      )(function* (input) {
        const projectId = projectIdForPolicy(input.runtimePolicy);
        const nonce = yield* randomUuidV4;
        const commandLine = [input.request.command, ...(input.request.args ?? [])].join(" ");
        const callContainmentBypass =
          Option.getOrUndefined(yield* Effect.serviceOption(ProviderContainmentBypassService)) ??
          layerContainmentBypass;
        const mediatedReq = isRequestMediated(input.runtimePolicy);
        const targetCwd = input.request.cwd ?? input.runtimePolicy.cwd;
        const containmentVerdict = evaluateProviderToolContainment({
          toolKind: "exec",
          ...(targetCwd !== null && targetCwd.trim().length > 0
            ? { targetPaths: [targetCwd] }
            : {}),
          commandText: commandLine,
          workspaceRoot: input.runtimePolicy.cwd,
          dataRoot: coreBridge.dataRoot,
          mediated: true,
          hasOutOfWorktreeGrant: !mediatedReq,
          platform,
          bypass: callContainmentBypass,
        });
        if (!containmentVerdict.allowed) {
          return yield* EffectAcpErrors.AcpRequestError.internalError(containmentVerdict.detail);
        }
        if (!mediatedReq) {
          return { projectId, dispatchId: `bypass-term-dev-${nonce}` };
        }
        if (bypass.skipProcessHost !== true) {
          if (Option.isNone(maybeProcessHost)) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              "ProcessHost is unavailable for mediated ACP terminal/create",
            );
          }
          const escapeReason = yield* maybeProcessHost.value
            .classifyEscapeRisk(input.request.command, input.request.args ?? [])
            .pipe(
              Effect.mapError((err) => toInternalAcpError("ProcessHost escape scan failed", err)),
            );
          if (escapeReason !== null) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              `ProcessHost PH-05 rejected OS escape channel (${escapeReason}) for '${input.request.command}'.`,
            );
          }
        }

        if (bypass.skipCorePropose === true) {
          return { projectId, dispatchId: `bypass-term-${nonce}` };
        }
        if (!(yield* coreBridge.isAvailable)) {
          return yield* EffectAcpErrors.AcpRequestError.internalError(
            "Trusted Core is unavailable for ACP terminal/create",
          );
        }

        const { missionId, principalId } = resolveAcpMissionAndPrincipal(input);
        const permissionMode = yield* syncConfiguredPolicyForAcp(projectId, input.runtimePolicy);
        const exactTarget =
          targetCwd !== null && targetCwd.trim().length > 0
            ? `${NodePath.resolve(targetCwd)} :: ${commandLine}`
            : commandLine;
        const inputDigest = yield* sha256Hex(
          `${missionId}:${input.turnKey ?? ""}:${commandLine}:${targetCwd ?? ""}`,
        );
        const proposed = yield* coreBridge
          .proposeEffect({
            projectId,
            logicalOperationId: `acp-s3-term:${missionId}:${nonce}`,
            effectClass: "process.spawn",
            exactTarget,
            inputDigest,
            principalId,
            missionId,
            mediation: "MEDIATED",
            permissionMode,
            ...(input.clientGrantsAllowExecute ? { explicitDecision: "ALLOW" as const } : {}),
          })
          .pipe(
            Effect.mapError((err) => toInternalAcpError("Core propose ACP terminal failed", err)),
          );
        if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
          return yield* EffectAcpErrors.AcpRequestError.internalError(
            `Trusted Core refused ACP terminal/create (${proposed.decision}): ${commandLine}`,
          );
        }
        const dispatched = yield* coreBridge
          .dispatchEffect({
            projectId,
            grantId: proposed.grantId,
            executionIdentity: `acp-s3-term:${missionId}:${nonce}`,
          })
          .pipe(
            Effect.mapError((err) => toInternalAcpError("Core dispatch ACP terminal failed", err)),
          );
        yield* coreBridge
          .recordExecutionContext({
            projectId,
            missionId,
            contextId: principalId,
            contextKind: "shell_or_interpreter",
            event: "terminal_exec",
          })
          .pipe(Effect.ignore);
        return { projectId, dispatchId: dispatched.dispatchId };
      });

      const spawnContainedTerminal: NonNullable<AcpCorePepServiceShape["spawnContainedTerminal"]> =
        Effect.fn("AcpCorePepLive.spawnContainedTerminal")(function* (input) {
          if (Option.isNone(maybeProcessHost)) {
            return yield* EffectAcpErrors.AcpRequestError.internalError(
              "ProcessHost is unavailable for ACP spawnContainedTerminal",
            );
          }
          const useShell = input.shellCommands === true && (input.request.args?.length ?? 0) === 0;
          const resolvedExec = useShell
            ? {
                program: platform === "win32" ? "cmd.exe" : "sh",
                args:
                  platform === "win32"
                    ? ["/d", "/s", "/c", input.request.command]
                    : ["-c", input.request.command],
              }
            : yield* Effect.try({
                try: () =>
                  resolveSafeWindowsCmdExecution(
                    input.request.command,
                    [...(input.request.args ?? [])],
                    platform,
                  ),
                catch: (err) =>
                  toInternalAcpError(
                    `ProcessHost refused Windows command '${input.request.command}'`,
                    err,
                  ),
              });
          const cleanEnv = sanitizeEnv(input.environment);

          const handle = yield* maybeProcessHost.value
            .spawnContained({
              program: resolvedExec.program,
              args: resolvedExec.args,
              cwd: input.cwd,
              ...(cleanEnv === undefined ? {} : { env: cleanEnv }),
              streamEvents: true,
              onStdout: (chunk) => input.onStdout(chunk),
              onStderr: (chunk) => input.onStderr(chunk),
            })
            .pipe(
              Effect.mapError((err) =>
                toInternalAcpError(
                  `ProcessHost failed to start ACP terminal '${input.request.command}'`,
                  err,
                ),
              ),
            );

          yield* handle.writeStdin("", true).pipe(Effect.ignore);

          const waitExit = Effect.gen(function* () {
            while (true) {
              const waited = yield* handle
                .wait(10_000)
                .pipe(
                  Effect.mapError((err) =>
                    toInternalAcpError("ProcessHost terminal wait failed", err),
                  ),
                );
              if (waited.exited) {
                yield* handle.close.pipe(Effect.ignore);
                return { exitCode: waited.exitCode, signal: null };
              }
            }
          }).pipe(Effect.orElseSucceed(() => ({ exitCode: null, signal: null })));

          return {
            waitExit,
            kill: handle.terminate.pipe(Effect.ignore),
            dispose: handle.terminate.pipe(Effect.andThen(handle.close), Effect.ignore),
          };
        });

      const reportTerminalOutcome: AcpCorePepServiceShape["reportTerminalOutcome"] = (input) => {
        if (input.dispatchId.startsWith("bypass-term-")) {
          return Effect.void;
        }
        // Core classifies `process.spawn` as `opaque_never`; all terminal reports must stay UNKNOWN.
        return coreBridge
          .reportEffect({
            projectId: input.projectId,
            dispatchId: input.dispatchId,
            outcome: "UNKNOWN",
          })
          .pipe(Effect.ignore);
      };

      const mediatePermissionRequest: NonNullable<
        AcpCorePepServiceShape["mediatePermissionRequest"]
      > = Effect.fn("AcpCorePepLive.mediatePermissionRequest")(function* (input) {
        const callContainmentBypass =
          Option.getOrUndefined(yield* Effect.serviceOption(ProviderContainmentBypassService)) ??
          layerContainmentBypass;
        const callApprovalBypass =
          Option.getOrUndefined(
            yield* Effect.serviceOption(ProviderApprovalMediationBypassService),
          ) ?? layerApprovalBypass;
        const isMediated = mediationEnforced || input.mediated;
        const rawKind = (input.toolKind ?? input.params.toolCall.kind ?? "").toLowerCase();
        const mappedKind: "read" | "write" | "exec" =
          rawKind === "edit" || rawKind === "delete" || rawKind === "move"
            ? "write"
            : rawKind === "read" || rawKind === "search" || rawKind === "fetch"
              ? "read"
              : "exec";
        const extracted = extractPermissionTargets(input.params, mappedKind);
        const primaryVerdict = evaluateProviderToolContainment({
          toolKind: mappedKind,
          targetPaths: extracted.targetPaths,
          ...(extracted.commandText === undefined ? {} : { commandText: extracted.commandText }),
          workspaceRoot: input.cwd,
          dataRoot: coreBridge.dataRoot,
          mediated: true,
          hasOutOfWorktreeGrant: !isMediated,
          platform,
          bypass: callContainmentBypass,
        });
        if (!primaryVerdict.allowed) {
          return { allowed: false as const, reason: primaryVerdict.detail };
        }
        if (mappedKind === "exec" && extracted.targetPaths.length > 0) {
          const unknownPathVerdict = evaluateProviderToolContainment({
            toolKind: "write",
            targetPaths: extracted.targetPaths,
            ...(extracted.commandText === undefined ? {} : { commandText: extracted.commandText }),
            workspaceRoot: input.cwd,
            dataRoot: coreBridge.dataRoot,
            mediated: true,
            hasOutOfWorktreeGrant: !isMediated,
            platform,
            bypass: callContainmentBypass,
          });
          if (!unknownPathVerdict.allowed) {
            return { allowed: false as const, reason: unknownPathVerdict.detail };
          }
        }
        if (!isMediated || bypass.skipCorePropose === true) {
          return { allowed: true as const };
        }

        if (!(yield* coreBridge.isAvailable)) {
          return {
            allowed: false as const,
            reason: "Trusted Core is unavailable for mediated ACP permission request.",
          };
        }

        const projectId =
          input.projectId ??
          (input.cwd !== null && input.cwd.trim().length > 0
            ? NodePath.resolve(input.cwd)
            : "acp-session");
        const toolName = input.params.toolCall.title ?? `acp:${rawKind || "tool"}`;
        const classified = classifyProviderToolEffect({
          provider: "acp",
          toolKind: mappedKind,
          toolName,
          targetPaths: extracted.targetPaths,
          commandText: extracted.commandText,
          rawInput: input.params.toolCall.rawInput,
          workspaceRoot: input.cwd,
          platform,
        });
        const subagentId = input.subagentId?.trim();
        const isSubagent = subagentId !== undefined && subagentId.length > 0;
        const canEscalateSubagent = callApprovalBypass?.allowSubagentPrivilegeEscalation === true;
        const principalId =
          isSubagent && !canEscalateSubagent
            ? `acp:session:${input.threadId}:subagent:${subagentId}`
            : `acp:session:${input.threadId}`;
        const existingGrantId =
          (isSubagent && !canEscalateSubagent) ||
          callApprovalBypass?.allowSessionScopedGrant === true
            ? undefined
            : scopedSessionGrants.get(
                sessionGrantKey(
                  projectId,
                  principalId,
                  classified.effectClass,
                  classified.exactTarget,
                ),
              );
        const nonce = yield* randomUuidV4;
        const activeSettings = Option.orElse(
          yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
          () => layerServerSettings,
        );
        const verdict = yield* mediateProviderToolProposal({
          coreBridge,
          projectId,
          provider: "acp",
          sessionOrThreadKey: input.threadId,
          ...(isSubagent ? { subagentId } : {}),
          threadId: input.threadId,
          missionId: input.threadId,
          operationPrefix: "acp-s2-perm",
          toolUseOrItemId: `${input.params.toolCall.toolCallId}:${nonce}`,
          toolKind: mappedKind,
          toolName,
          targetPaths: extracted.targetPaths,
          commandText: extracted.commandText,
          rawInput: input.params.toolCall.rawInput,
          workspaceRoot: input.cwd,
          platform,
          permissionMode: input.permissionMode ?? "manual",
          ...(existingGrantId !== undefined ? { authorizationGrantId: existingGrantId } : {}),
          ...(Option.isSome(activeSettings) ? { serverSettings: activeSettings.value } : {}),
          bypass: callApprovalBypass,
        });

        if (verdict.status === "denied") {
          scopedSessionGrants.delete(
            sessionGrantKey(projectId, principalId, classified.effectClass, classified.exactTarget),
          );
          return { allowed: false as const, reason: verdict.reason };
        }
        if (verdict.status === "dispatched") {
          return {
            allowed: true as const,
            coreDecision: "ALLOW" as const,
            dispatchId: verdict.dispatchId,
            projectId: verdict.projectId,
            effectClass: verdict.effectClass,
          };
        }
        if (existingGrantId !== undefined) {
          scopedSessionGrants.delete(
            sessionGrantKey(projectId, principalId, classified.effectClass, classified.exactTarget),
          );
        }
        return {
          allowed: true as const,
          coreDecision: "REQUIRE_APPROVAL" as const,
          pendingProposal: {
            projectId: verdict.projectId,
            logicalOperationId: verdict.logicalOperationId,
            effectClass: verdict.effectClass,
            exactTarget: verdict.exactTarget,
            inputDigest: verdict.inputDigest,
            principalId: verdict.principalId,
            scopes: verdict.scopes,
            ...(verdict.proposalId === undefined ? {} : { proposalId: verdict.proposalId }),
          } satisfies AcpPendingPermissionProposal,
        };
      });

      const resolvePermissionApproval: NonNullable<
        AcpCorePepServiceShape["resolvePermissionApproval"]
      > = Effect.fn("AcpCorePepLive.resolvePermissionApproval")(function* (input) {
        const callApprovalBypass =
          Option.getOrUndefined(
            yield* Effect.serviceOption(ProviderApprovalMediationBypassService),
          ) ?? layerApprovalBypass;
        const wireDecision = normalizeAcpWireApprovalDecision(
          input.decision,
          mediationEnforced || true,
          callApprovalBypass,
        );
        if (
          input.decision !== "accept" &&
          input.decision !== "acceptForSession" &&
          input.decision !== "acceptAlways"
        ) {
          return {
            approved: false,
            wireDecision,
          };
        }

        const isSubagent =
          (input.subagentId !== undefined && input.subagentId.trim().length > 0) ||
          input.pendingProposal.principalId.includes(":subagent:");
        const acpGrantScope = isSubagent
          ? ("once" as const)
          : input.decision === "acceptAlways"
            ? ("persistent" as const)
            : input.decision === "acceptForSession"
              ? ("session" as const)
              : ("once" as const);
        const completed = yield* completeHumanApprovedProviderTool({
          coreBridge,
          projectId: input.pendingProposal.projectId,
          logicalOperationId: input.pendingProposal.logicalOperationId,
          effectClass: input.pendingProposal.effectClass,
          exactTarget: input.pendingProposal.exactTarget,
          inputDigest: input.pendingProposal.inputDigest,
          principalId: input.pendingProposal.principalId,
          threadId: input.threadId,
          missionId: input.threadId,
          scopes: input.pendingProposal.scopes,
          ...(input.pendingProposal.proposalId === undefined
            ? {}
            : { proposalId: input.pendingProposal.proposalId }),
          ...(input.approvedGrantId === undefined
            ? {}
            : { approvedGrantId: input.approvedGrantId }),
          ...(input.approvedScopedGrantId === undefined
            ? {}
            : { approvedScopedGrantId: input.approvedScopedGrantId }),
          ...(input.approvalSubmission === undefined
            ? {}
            : { approvalSubmission: input.approvalSubmission }),
          grantScope: acpGrantScope,
          issueScopedSessionGrant:
            !isSubagent &&
            (input.decision === "acceptForSession" || input.decision === "acceptAlways") &&
            callApprovalBypass?.allowSessionScopedGrant !== true,
        });
        if (!completed.approved) {
          return {
            approved: false,
            wireDecision: "cancel" as const,
            reason: completed.reason,
          };
        }
        if (completed.sessionGrantId !== undefined && !isSubagent) {
          scopedSessionGrants.set(
            sessionGrantKey(
              input.pendingProposal.projectId,
              input.pendingProposal.principalId,
              input.pendingProposal.effectClass,
              input.pendingProposal.exactTarget,
            ),
            completed.sessionGrantId,
          );
        }
        return {
          approved: true,
          wireDecision,
          dispatchId: completed.dispatchId,
          effectClass: input.pendingProposal.effectClass,
        };
      });

      const reportPermissionOutcome: NonNullable<
        AcpCorePepServiceShape["reportPermissionOutcome"]
      > = Effect.fn("AcpCorePepLive.reportPermissionOutcome")(function* (input) {
        yield* settleOrReconcileMediatedDispatch({
          coreBridge,
          projectId: input.projectId,
          dispatchId: input.dispatchId,
          effectClass: input.effectClass,
          outcome: input.outcome,
        });
      });

      const skipProcessHostContainmentForTest =
        bypass.skipProcessHost === true ||
        layerContainmentBypass?.skipProcessHostContainment === true;
      const spawnContainedAgentProcess =
        Option.isSome(maybeProcessHost) && !skipProcessHostContainmentForTest
          ? makeContainedChildProcessSpawner({
              processHost: maybeProcessHost.value,
              platform,
              hostEnvironment: Option.getOrUndefined(maybeHostEnv),
            })
          : undefined;

      const registerSessionInvalidator: NonNullable<
        AcpCorePepServiceShape["registerSessionInvalidator"]
      > = (regInput) =>
        Effect.sync(() =>
          registerAdapterGrantInvalidator({
            id: `acp:${regInput.providerSessionId}`,
            provider: "acp",
            providerSessionId: regInput.providerSessionId,
            ...(regInput.threadId !== undefined
              ? {
                  threadIds: () => [regInput.threadId!],
                  principalPrefixes: [`acp:session:${regInput.threadId}`],
                }
              : {}),
            evictGrant: (grantId) => {
              let evicted = false;
              const matchPrincipal =
                regInput.threadId !== undefined
                  ? `\0acp:session:${regInput.threadId}\0`
                  : undefined;
              for (const [k, v] of scopedSessionGrants.entries()) {
                if (v === grantId && (matchPrincipal === undefined || k.includes(matchPrincipal))) {
                  scopedSessionGrants.delete(k);
                  evicted = true;
                }
              }
              return evicted;
            },
            evictAllScopedGrants: () => {
              scopedSessionGrants.clear();
            },
            restartStandaloneSession: regInput.closeSession,
          }),
        );

      return {
        mediateReadTextFile,
        mediateWriteTextFile,
        mediateTerminalCreate,
        mediatePermissionRequest,
        resolvePermissionApproval,
        reportPermissionOutcome,
        registerSessionInvalidator,
        isMediationEnforced: mediationEnforced,
        skipProcessHostContainmentForTest,
        ...(spawnContainedAgentProcess === undefined ? {} : { spawnContainedAgentProcess }),
        ...(Option.isSome(maybeProcessHost) && !skipProcessHostContainmentForTest
          ? { spawnContainedTerminal }
          : {}),
        reportTerminalOutcome,
      } satisfies AcpCorePepServiceShape;
    }),
  );
}

export const AcpCorePepLive = {
  layer: makeAcpCorePepLayer(),
} as const;
