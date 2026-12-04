// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  ProjectId,
  type CodeReviewDisposeInput,
  type CodeReviewDisposeResult,
  type CodeReviewGetResult,
  type CodeReviewListResult,
  type CodeReviewStartInput,
  type CodeReviewStartResult,
} from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../coreBridge/CoreBridgeService.ts";
import type { LocalListeningProcessResolver } from "../modelGateway/LocalEndpointBinding.ts";
import * as ModelRouteGate from "../modelGateway/ModelRouteGate.ts";
import {
  enforceReviewerBuilderIndependence,
  isPol03ViolationError,
  RoleRoutePinningBypassService,
} from "../modelGateway/RoleRoutePinning.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { CodeReviewStore } from "../persistence/CodeReviewStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot, KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { CodeReviewBypassService } from "./CodeReviewBypassService.ts";
import { DelegatedReviewer } from "./DelegatedReviewer.ts";
import { LoopbackReviewProxy, type ReviewProxyHandle } from "./LoopbackReviewProxy.ts";
import { ReviewReadBroker } from "./ReviewReadBroker.ts";
import { ReviewSnapshotBuilder } from "./ReviewSnapshotBuilder.ts";
import { toCodeReviewSarifLog, type CodeReviewSarifLog } from "./engine/sarif.ts";

export class CodeReviewError extends Schema.TaggedError<CodeReviewError>()("CodeReviewError", {
  code: Schema.String,
  detail: Schema.String,
  httpStatus: Schema.optionalKey(Schema.Number),
  proposalId: Schema.optionalKey(Schema.String),
  logicalOperationId: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

const LOCAL_DRIVER_KINDS = new Set(["local", "ollama", "lmstudio"]);
const UNQUALIFIED_CONFIDENTIAL_DRIVERS = new Set(["codex", "acp", "kiro", "opencode", "pi"]);

function sha256Hex(raw: string): string {
  return NodeCrypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

const resolveUpstreamOriginOrFail = Effect.fn("CodeReviewService.resolveUpstreamOriginOrFail")(
  function* (driverKind: string, endpointUrl?: string | undefined) {
    const lowerDriver = driverKind.trim().toLowerCase();
    const trimmedEndpoint = endpointUrl?.trim();
    if (trimmedEndpoint !== undefined && trimmedEndpoint.length > 0) {
      const parsed = yield* Effect.try({
        try: () => new URL(trimmedEndpoint),
        catch: (cause) =>
          new CodeReviewError({
            code: "INVALID_ENDPOINT_URL",
            detail: `Invalid review endpoint URL '${trimmedEndpoint}'`,
            httpStatus: 400,
            cause,
          }),
      });
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return yield* new CodeReviewError({
          code: "INVALID_ENDPOINT_URL",
          detail: `Unsupported review endpoint protocol '${parsed.protocol}'`,
          httpStatus: 400,
        });
      }
      const isLoopback = isLoopbackHostname(parsed.hostname);
      if (!isLoopback && parsed.protocol !== "https:") {
        return yield* new CodeReviewError({
          code: "INSECURE_CLOUD_UPSTREAM",
          detail: `Non-loopback review upstream must use https:, got '${parsed.origin}'`,
          httpStatus: 403,
        });
      }
      return {
        origin: parsed.origin,
        isLoopback,
      };
    }

    if (LOCAL_DRIVER_KINDS.has(lowerDriver)) {
      return { origin: "http://127.0.0.1:11434", isLoopback: true };
    }
    if (lowerDriver === "claudeagent" || lowerDriver === "claude") {
      return { origin: "https://api.anthropic.com", isLoopback: false };
    }
    return { origin: "https://api.openai.com", isLoopback: false };
  },
);

export interface CodeReviewServiceRuntimeOptions {
  readonly captureRequestBodiesForTest?: boolean | undefined;
  readonly localSessionToken?: string | null | undefined;
  readonly resolveLocalListeningProcess?: LocalListeningProcessResolver | undefined;
  readonly upstreamAuthHeader?: string | undefined;
  readonly upstreamAuthHeaderName?: "authorization" | "x-api-key" | undefined;
}

export class CodeReviewService extends Context.Service<
  CodeReviewService,
  {
    readonly startReview: (
      input: CodeReviewStartInput,
      runtimeOptions?: CodeReviewServiceRuntimeOptions,
    ) => Effect.Effect<CodeReviewStartResult, CodeReviewError>;
    readonly getReview: (runId: string) => Effect.Effect<CodeReviewGetResult, CodeReviewError>;
    readonly listReviews: (
      projectId?: string | undefined,
      limit?: number | undefined,
    ) => Effect.Effect<CodeReviewListResult, CodeReviewError>;
    readonly disposeFinding: (
      findingId: string,
      input: CodeReviewDisposeInput,
    ) => Effect.Effect<CodeReviewDisposeResult, CodeReviewError>;
    readonly exportSarif: (runId: string) => Effect.Effect<CodeReviewSarifLog, CodeReviewError>;
  }
>()("zain/review/CodeReviewService") {}

export const make = Effect.gen(function* () {
  const store = yield* CodeReviewStore;
  const snapshotBuilder = yield* ReviewSnapshotBuilder;
  const readBroker = yield* ReviewReadBroker;
  const proxyService = yield* LoopbackReviewProxy;
  const delegatedReviewer = yield* DelegatedReviewer;
  const modelRouteGate = yield* ModelRouteGate.ModelRouteGate;
  const capturedCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
  const capturedBypass = yield* Effect.serviceOption(CodeReviewBypassService);
  const capturedFileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const capturedPath = yield* Effect.serviceOption(Path.Path);
  const capturedServerConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const capturedKnownWorkspaces = yield* Effect.serviceOption(KnownWorkspaces);
  const capturedProjectStore = yield* Effect.serviceOption(ProjectStoreV2);
  const capturedGit = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const capturedHostEnv = yield* HostProcess.Environment;

  const resolveCoreMediationStatus = Effect.fn("CodeReviewService.resolveCoreMediationStatus")(
    function* () {
      const effectiveCoreBridge = Option.orElse(
        yield* Effect.serviceOption(CoreBridgeService),
        () => capturedCoreBridge,
      );
      const coreAvailable = Option.isSome(effectiveCoreBridge)
        ? yield* effectiveCoreBridge.value.isAvailable
        : false;
      const callHostEnv = yield* HostProcess.Environment;
      const effectiveEnv =
        callHostEnv !== HostProcess.Environment.defaultValue() ? callHostEnv : capturedHostEnv;
      const envMediationEnforced =
        effectiveEnv.ZAIN_REQUIRE_CORE_MEDIATION === "1" ||
        effectiveEnv.ZAIN_PACKAGED_RELEASE === "1";
      const bridgeMediationEnforced = Option.isSome(effectiveCoreBridge)
        ? yield* isCoreBridgeMediationEnforced(effectiveCoreBridge.value)
        : false;
      return {
        effectiveCoreBridge,
        coreAvailable,
        mediationEnforced: envMediationEnforced || bridgeMediationEnforced,
      };
    },
  );

  const assertWorkspaceAndProjectBound = Effect.fn(
    "CodeReviewService.assertWorkspaceAndProjectBound",
  )(function* (projectId: string, workspaceRoot: string, mediationEnforced: boolean) {
    const fileSystemOpt = Option.orElse(
      yield* Effect.serviceOption(FileSystem.FileSystem),
      () => capturedFileSystem,
    );
    const pathOpt = Option.orElse(yield* Effect.serviceOption(Path.Path), () => capturedPath);
    const serverConfigOpt = Option.orElse(
      yield* Effect.serviceOption(ServerConfig.ServerConfig),
      () => capturedServerConfig,
    );
    const knownWorkspacesOpt = Option.orElse(
      yield* Effect.serviceOption(KnownWorkspaces),
      () => capturedKnownWorkspaces,
    );
    const projectStoreOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectStoreV2),
      () => capturedProjectStore,
    );
    const gitOpt = Option.orElse(
      yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver),
      () => capturedGit,
    );

    if (Option.isNone(fileSystemOpt) || Option.isNone(pathOpt)) {
      if (mediationEnforced) {
        return yield* new CodeReviewError({
          code: "WORKSPACE_CONFINEMENT_UNAVAILABLE",
          detail: "FileSystem/Path services unavailable to validate review workspace confinement.",
          httpStatus: 503,
        });
      }
      return;
    }

    const fileSystem = fileSystemOpt.value;
    const pathApi = pathOpt.value;
    const canonicalWorkspace = yield* fileSystem.realPath(pathApi.resolve(workspaceRoot)).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "INVALID_WORKSPACE_ROOT",
            detail: `Could not resolve workspaceRoot '${workspaceRoot}'`,
            httpStatus: 400,
            cause,
          }),
      ),
    );

    const resolveRealDir = (candidatePath: string) =>
      fileSystem
        .realPath(pathApi.resolve(candidatePath))
        .pipe(Effect.asSome, Effect.orElseSucceed(Option.none));

    type WorkspaceOwnership = {
      readonly owns: boolean;
      readonly isDirectRoot: boolean;
      readonly matchedRootLength: number;
    };

    const isStrongerOwner = (
      candidate: { readonly isDirectRoot: boolean; readonly matchedRootLength: number },
      incumbent: { readonly isDirectRoot: boolean; readonly matchedRootLength: number },
    ): boolean => {
      if (candidate.matchedRootLength !== incumbent.matchedRootLength) {
        return candidate.matchedRootLength > incumbent.matchedRootLength;
      }
      return candidate.isDirectRoot && !incumbent.isDirectRoot;
    };

    const projectOwnsCanonicalWorkspace = Effect.fnUntraced(function* (
      projectWorkspaceRoot: string,
    ): Effect.fn.Return<WorkspaceOwnership> {
      const realRootOpt = yield* resolveRealDir(projectWorkspaceRoot);
      if (
        Option.isSome(realRootOpt) &&
        isWithinRoot(pathApi, canonicalWorkspace, realRootOpt.value)
      ) {
        return { owns: true, isDirectRoot: true, matchedRootLength: realRootOpt.value.length };
      }
      if (Option.isSome(gitOpt) && Option.isSome(realRootOpt)) {
        const topLevelRes = yield* gitOpt.value
          .execute({
            operation: "CodeReviewService.resolveTopLevel",
            cwd: projectWorkspaceRoot,
            args: ["rev-parse", "--show-toplevel"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        const topLevelRaw =
          topLevelRes !== null && topLevelRes.exitCode === 0 ? topLevelRes.stdout.trim() : "";
        const realTopLevelOpt =
          topLevelRaw.length > 0 ? yield* resolveRealDir(topLevelRaw) : Option.none();
        const isGitRootProject =
          Option.isSome(realTopLevelOpt) &&
          isWithinRoot(pathApi, realTopLevelOpt.value, realRootOpt.value) &&
          isWithinRoot(pathApi, realRootOpt.value, realTopLevelOpt.value);

        if (isGitRootProject) {
          const listedWorktrees = yield* gitOpt.value
            .listWorktreePaths(projectWorkspaceRoot)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          let longestWorktreeMatch = -1;
          for (const wtPath of listedWorktrees) {
            const realWtOpt = yield* resolveRealDir(wtPath);
            if (
              Option.isSome(realWtOpt) &&
              isWithinRoot(pathApi, canonicalWorkspace, realWtOpt.value) &&
              realWtOpt.value.length > longestWorktreeMatch
            ) {
              longestWorktreeMatch = realWtOpt.value.length;
            }
          }
          if (longestWorktreeMatch >= 0) {
            return { owns: true, isDirectRoot: false, matchedRootLength: longestWorktreeMatch };
          }
        }
      }
      return { owns: false, isDirectRoot: false, matchedRootLength: -1 };
    });

    let matchedRegisteredProject = false;
    if (Option.isSome(projectStoreOpt)) {
      const activeShells = yield* projectStoreOpt.value.listShells().pipe(
        Effect.mapError(
          (cause) =>
            new CodeReviewError({
              code: "PROJECT_STORE_ERROR",
              detail: cause.message,
              httpStatus: 500,
              cause,
            }),
        ),
      );
      let bestOwner: {
        readonly id: string;
        readonly isDirectRoot: boolean;
        readonly matchedRootLength: number;
      } | null = null;
      for (const shell of activeShells) {
        const ownership = yield* projectOwnsCanonicalWorkspace(shell.workspaceRoot);
        if (ownership.owns && (bestOwner === null || isStrongerOwner(ownership, bestOwner))) {
          bestOwner = {
            id: shell.id,
            isDirectRoot: ownership.isDirectRoot,
            matchedRootLength: ownership.matchedRootLength,
          };
        }
      }

      const byIdOpt = yield* projectStoreOpt.value.get(ProjectId.make(projectId)).pipe(
        Effect.mapError(
          (cause) =>
            new CodeReviewError({
              code: "PROJECT_STORE_ERROR",
              detail: cause.message,
              httpStatus: 500,
              cause,
            }),
        ),
      );
      if (Option.isSome(byIdOpt)) {
        const claimedOwnership = yield* projectOwnsCanonicalWorkspace(byIdOpt.value.workspaceRoot);
        if (!claimedOwnership.owns) {
          return yield* new CodeReviewError({
            code: "WORKSPACE_PROJECT_MISMATCH",
            detail: `workspaceRoot is outside the root and linked worktrees bound to project '${projectId}'.`,
            httpStatus: 403,
          });
        }
        if (
          bestOwner !== null &&
          bestOwner.id !== projectId &&
          isStrongerOwner(bestOwner, claimedOwnership)
        ) {
          return yield* new CodeReviewError({
            code: "PROJECT_ID_MISMATCH",
            detail: `Workspace root belongs to registered project '${bestOwner.id}', refused mismatched projectId '${projectId}'.`,
            httpStatus: 403,
          });
        }
        matchedRegisteredProject = true;
      } else if (bestOwner !== null && bestOwner.id !== projectId) {
        return yield* new CodeReviewError({
          code: "PROJECT_ID_MISMATCH",
          detail: `Workspace root belongs to registered project '${bestOwner.id}', refused mismatched projectId '${projectId}'.`,
          httpStatus: 403,
        });
      }
    }

    const inServerCwd = Option.isSome(serverConfigOpt)
      ? yield* fileSystem.realPath(pathApi.resolve(serverConfigOpt.value.cwd)).pipe(
          Effect.map((realCwd) => isWithinRoot(pathApi, canonicalWorkspace, realCwd)),
          Effect.orElseSucceed(() => false),
        )
      : false;
    const inKnownWorkspaces = Option.isSome(knownWorkspacesOpt)
      ? yield* knownWorkspacesOpt.value.contains(canonicalWorkspace)
      : false;

    const hasBoundaryService =
      Option.isSome(serverConfigOpt) ||
      Option.isSome(knownWorkspacesOpt) ||
      Option.isSome(projectStoreOpt);

    if (hasBoundaryService) {
      if (!inServerCwd && !inKnownWorkspaces && !matchedRegisteredProject) {
        return yield* new CodeReviewError({
          code: "WORKSPACE_OUTSIDE_BOUNDARY",
          detail: `workspaceRoot '${workspaceRoot}' is not within an active project, known workspace, or server workspace root.`,
          httpStatus: 403,
        });
      }
    } else if (mediationEnforced) {
      return yield* new CodeReviewError({
        code: "WORKSPACE_CONFINEMENT_UNAVAILABLE",
        detail: "No workspace boundary service is active to validate review workspaceRoot.",
        httpStatus: 503,
      });
    }
  });

  const startReview: CodeReviewService["Service"]["startReview"] = Effect.fn(
    "CodeReviewService.startReview",
  )(function* (input, runtimeOptions) {
    const bypass = Option.getOrUndefined(
      Option.orElse(yield* Effect.serviceOption(CodeReviewBypassService), () => capturedBypass),
    );
    const {
      effectiveCoreBridge: coreBridge,
      coreAvailable,
      mediationEnforced,
    } = yield* resolveCoreMediationStatus();

    // 0a. [P1]-1: Fail closed when Core mediation is required or caller attempts unmediated approval bypass.
    if (mediationEnforced && !coreAvailable) {
      return yield* new CodeReviewError({
        code: "CORE_MEDIATION_REQUIRED",
        detail:
          "Core mediation is required (`ZAIN_REQUIRE_CORE_MEDIATION=1` / packaged release) and CoreBridge is unavailable.",
        httpStatus: 503,
      });
    }
    if (
      !coreAvailable &&
      (input.cloudEgressApproved === true || input.secretScreenApproved === true)
    ) {
      return yield* new CodeReviewError({
        code: "CORE_APPROVAL_REQUIRED",
        detail:
          "cloudEgressApproved and secretScreenApproved require Core mediation with an attested authorization grant.",
        httpStatus: 403,
      });
    }

    // 0b. [P1]-2: Validate workspace confinement and canonical projectId binding before Git/network access.
    yield* assertWorkspaceAndProjectBound(input.projectId, input.workspaceRoot, mediationEnforced);

    // 0c. [P0]-1: Derive upstream origin & loopback route classification strictly from parsed URL + local driver check.
    const resolvedUpstream = yield* resolveUpstreamOriginOrFail(
      input.driverKind,
      input.endpointUrl,
    );
    const lowerDriver = input.driverKind.trim().toLowerCase();
    const isLocalRoute = LOCAL_DRIVER_KINDS.has(lowerDriver) && resolvedUpstream.isLoopback;
    const upstreamOrigin = resolvedUpstream.origin;
    const routeId = input.routeId ?? (isLocalRoute ? "local:review" : `hosted:${input.driverKind}`);
    const providerFamily = input.driverKind;
    const confidential = input.confidential !== false;

    // 1. V-01 / ZCR-T04 / [P0]-1 / [P0]-2 / [P2]-1: Enforce route, endpoint binding & POL-03 BEFORE network.
    const skipPol03 = bypass?.skipReviewerRouteCheckForTest === true;
    yield* modelRouteGate
      .authorizeBeforeNetwork({
        driverKind: input.driverKind,
        providerInstanceId: input.providerInstanceId ?? routeId,
        routeIdOverride: routeId,
        ...(input.endpointUrl !== undefined
          ? { providerConfig: { baseUrl: input.endpointUrl } }
          : {}),
        ...(runtimeOptions?.localSessionToken !== undefined
          ? { localSessionToken: runtimeOptions.localSessionToken }
          : {}),
        ...(runtimeOptions?.resolveLocalListeningProcess !== undefined
          ? { resolveLocalListeningProcess: runtimeOptions.resolveLocalListeningProcess }
          : {}),
        ...(skipPol03 ? {} : { role: "reviewer" as const }),
        projectId: input.projectId,
        modelId: input.modelId,
        ...(input.accountRef !== undefined ? { accountRef: input.accountRef } : {}),
        ...(input.builderCandidate !== undefined
          ? { builderCandidate: input.builderCandidate }
          : {}),
      })
      .pipe(
        Effect.provideService(RoleRoutePinningBypassService, {
          skipPol03CheckForTest: skipPol03,
        }),
        Effect.mapError((err) => {
          const isPol03 = err.reason.startsWith("POL03_");
          return new CodeReviewError({
            code: isPol03 ? "REVIEWER_ROUTE_CONFLICT" : "ROUTE_UNAUTHORIZED",
            detail: err.reason,
            httpStatus: 403,
            cause: err,
          });
        }),
      );

    // Explicitly compare against Core builder pin (stored pins cannot be shadowed by inline candidate).
    if (!skipPol03) {
      if (coreAvailable && Option.isSome(coreBridge)) {
        const pinList = yield* coreBridge.value.listRolePins({ projectId: input.projectId }).pipe(
          Effect.mapError(
            (err) =>
              new CodeReviewError({
                code: "CORE_ROLE_PIN_ERROR",
                detail: err.message,
                httpStatus: 503,
                cause: err,
              }),
          ),
        );
        if (
          input.builderCandidate !== undefined ||
          pinList.pins.some((p) => p.role === "builder")
        ) {
          yield* enforceReviewerBuilderIndependence({
            projectId: input.projectId,
            ...(input.builderCandidate !== undefined ? { builder: input.builderCandidate } : {}),
            reviewer: {
              routeId,
              providerFamily,
              modelId: input.modelId,
              ...(input.endpointUrl !== undefined ? { endpointUrl: input.endpointUrl } : {}),
              ...(input.accountRef !== undefined ? { accountRef: input.accountRef } : {}),
            },
          }).pipe(
            Effect.provideService(CoreBridgeService, coreBridge.value),
            Effect.provideService(RoleRoutePinningBypassService, { skipPol03CheckForTest: false }),
            Effect.mapError(
              (err) =>
                new CodeReviewError({
                  code: isPol03ViolationError(err)
                    ? "REVIEWER_ROUTE_CONFLICT"
                    : "CORE_ROLE_PIN_ERROR",
                  detail: err.message,
                  httpStatus: 403,
                  cause: err,
                }),
            ),
          );
        }
      }
    }

    // 2. 19 §2 R1 read-boundary qualification: Codex/ACP are NOT qualified for confidential review in R1.
    if (confidential && UNQUALIFIED_CONFIDENTIAL_DRIVERS.has(lowerDriver)) {
      return yield* new CodeReviewError({
        code: "UNQUALIFIED_CONFIDENTIAL_REVIEWER_ROUTE",
        detail: `Driver '${input.driverKind}' is not qualified for confidential review in R1 (19 §2): built-in/internal file reads cannot be fully suppressed.`,
        httpStatus: 403,
      });
    }

    // 3. ZCR-T33 / [P0]-1: Delegated review routes MUST egress through LoopbackReviewProxy unless test mutant disables check.
    if (
      input.useLoopbackProxy === false &&
      bypass?.allowDirectCloudReviewWithoutProxyForTest !== true
    ) {
      return yield* new CodeReviewError({
        code: "DIRECT_CLOUD_EGRESS_FORBIDDEN",
        detail:
          "Direct upstream egress refused: R1 delegated reviews must egress via LoopbackReviewProxy (ZCR-T33).",
        httpStatus: 403,
      });
    }

    const runId = `rev-${NodeCrypto.randomUUID()}`;
    const snapshotId = `snap-${NodeCrypto.randomUUID()}`;

    // 4. Materialize immutable Git-object snapshot & rule groups.
    const snapshot = yield* snapshotBuilder
      .buildSnapshot({
        snapshotId,
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
        headRef: input.headRef,
        baseRef: input.baseRef,
        secretScreenApproved: input.secretScreenApproved,
        maxDisclosureBytes: input.maxDisclosureBytes,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new CodeReviewError({
              code: "SNAPSHOT_BUILD_FAILED",
              detail: cause.message,
              httpStatus: 400,
              cause,
            }),
        ),
      );

    // 5. Core review.run propose + dispatch lifecycle (fail closed on DENY or REQUIRE_APPROVAL).
    let coreGrantId: string | null = null;
    let coreDispatchId: string | null = null;
    if (Option.isSome(coreBridge) && coreAvailable) {
      const targetStr = `${input.projectId}@${snapshot.manifest.baseOid ?? "root"}..${snapshot.manifest.headOid}`;
      const logicalOperationId = `review-run:${runId}`;
      const scopes = [
        isLocalRoute && resolvedUpstream.isLoopback ? "local_review_route" : "cloud_review_egress",
        ...(snapshot.manifest.secretHits.length > 0 ? ["review_secret_screen_hit"] : []),
      ];
      const proposed = yield* coreBridge.value
        .proposeEffect({
          projectId: input.projectId,
          logicalOperationId,
          effectClass: "review.run",
          exactTarget: targetStr,
          inputDigest: snapshot.manifest.manifestSha256,
          principalId: "desktop_host",
          scopes,
          ...(input.authorizationGrantId !== undefined
            ? { authorizationGrantId: input.authorizationGrantId }
            : {}),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CodeReviewError({
                code: "CORE_PROPOSE_FAILED",
                detail: cause.message,
                httpStatus: 403,
                cause,
              }),
          ),
        );
      if (proposed.decision !== "ALLOW") {
        const resolvedProposalId =
          proposed.proposalId ?? (proposed.grantId.length > 0 ? proposed.grantId : undefined);
        return yield* new CodeReviewError({
          code:
            proposed.decision === "REQUIRE_APPROVAL"
              ? "REVIEW_RUN_APPROVAL_REQUIRED"
              : "REVIEW_RUN_DENIED",
          detail: `Core refused review.run (${proposed.decision}): ${proposed.policyReason ?? ""}`,
          httpStatus: 403,
          ...(resolvedProposalId !== undefined ? { proposalId: resolvedProposalId } : {}),
          logicalOperationId,
        });
      }
      coreGrantId = proposed.grantId;
      const dispatched = yield* coreBridge.value
        .dispatchEffect({
          grantId: proposed.grantId,
          executionIdentity: runId,
          projectId: input.projectId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CodeReviewError({
                code: "CORE_DISPATCH_FAILED",
                detail: cause.message,
                httpStatus: 403,
                cause,
              }),
          ),
        );
      coreDispatchId = dispatched.dispatchId;
    }

    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const initialRun = {
      runId,
      projectId: input.projectId,
      mode: input.mode ?? ("delegated" as const),
      status: "running" as const,
      baseOid: snapshot.manifest.baseOid,
      headOid: snapshot.manifest.headOid,
      routeId,
      providerFamily,
      modelId: input.modelId,
      isLocalRoute,
      manifest: snapshot.manifest,
      coverage: {
        selected: snapshot.manifest.groups.length,
        completed: 0,
        failed: 0,
        waived: 0,
        completedGroupIds: [],
        failedGroupIds: [],
      },
      warnings: [],
      coreGrantId,
      coreDispatchId,
      findingsDigest: sha256Hex(""),
      startedAt,
      endedAt: null,
    };
    yield* store.recordRun(initialRun).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "STORE_RECORD_RUN_FAILED",
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );

    const runToken = yield* readBroker.openSession({
      runId,
      projectId: input.projectId,
      workspaceRoot: input.workspaceRoot,
      mode: initialRun.mode,
      routeId,
      modelId: input.modelId,
      snapshot,
    });

    const proxyBox: { handle: ReviewProxyHandle | null } = { handle: null };
    const sessionExit = yield* Effect.exit(
      Effect.gen(function* () {
        if (input.useLoopbackProxy !== false) {
          proxyBox.handle = yield* proxyService
            .openProxyRoute({
              upstreamOrigin,
              isLocalUpstream: isLocalRoute && resolvedUpstream.isLoopback,
              cloudEgressApproved: input.cloudEgressApproved === true,
              ...(runtimeOptions?.upstreamAuthHeader !== undefined
                ? { upstreamAuthHeader: runtimeOptions.upstreamAuthHeader }
                : {}),
              ...(runtimeOptions?.upstreamAuthHeaderName !== undefined
                ? { upstreamAuthHeaderName: runtimeOptions.upstreamAuthHeaderName }
                : {}),
              captureRequestBodiesForTest: runtimeOptions?.captureRequestBodiesForTest,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new CodeReviewError({
                    code: cause.code,
                    detail: cause.message,
                    httpStatus: 403,
                    cause,
                  }),
              ),
            );
        }

        const proxyBaseUrl = proxyBox.handle?.proxyBaseUrl ?? upstreamOrigin;
        return yield* delegatedReviewer
          .runDelegatedSession({
            runId,
            projectId: input.projectId,
            modelId: input.modelId,
            runToken,
            proxyBaseUrl,
            manifest: snapshot.manifest,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new CodeReviewError({
                  code: "DELEGATED_REVIEW_FAILED",
                  detail: cause instanceof Error ? cause.message : String(cause),
                  httpStatus: 500,
                  cause,
                }),
            ),
          );
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            proxyBox.handle ? Effect.asVoid(proxyBox.handle.close()) : Effect.void,
          ),
        ),
      ),
    );

    const requestAudit = proxyBox.handle ? yield* proxyBox.handle.close() : [];
    const brokerSummary = yield* readBroker.closeSession(runToken).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: cause.code,
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );

    const finalStatus =
      sessionExit._tag === "Failure"
        ? ("failed" as const)
        : brokerSummary.coverage.failed > 0
          ? ("partial" as const)
          : ("complete" as const);
    const endedAt = DateTime.formatIso(yield* DateTime.now);
    const completedRun = {
      ...initialRun,
      status: finalStatus,
      coverage: brokerSummary.coverage,
      warnings: brokerSummary.warnings,
      findingsDigest: brokerSummary.findingsDigest,
      endedAt,
    };

    yield* store.updateRun(completedRun).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "STORE_UPDATE_RUN_FAILED",
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );

    if (coreDispatchId !== null && Option.isSome(coreBridge) && coreAvailable) {
      const postconditionDigest = sha256Hex(
        `${snapshot.manifest.manifestSha256}:${brokerSummary.findingsDigest}:${finalStatus}`,
      );
      yield* coreBridge.value
        .reportEffect({
          dispatchId: coreDispatchId,
          projectId: input.projectId,
          outcome: sessionExit._tag === "Success" ? "APPLIED" : "NOT_APPLIED",
          postconditionDigest,
          contentObservation: "CONTENT_EQUIVALENT",
        })
        .pipe(Effect.ignore);
    }

    if (sessionExit._tag === "Failure") {
      return yield* Effect.failCause(sessionExit.cause);
    }

    return {
      run: completedRun,
      findings: brokerSummary.findings,
      requestLogCount: requestAudit.length,
      ...(runtimeOptions?.captureRequestBodiesForTest === true
        ? {
            requestBodyAudit: requestAudit.map((r) => ({
              requestIndex: r.requestIndex,
              upstreamOrigin: r.upstreamOrigin,
              requestBodySha256: r.requestBodySha256,
              requestBytes: r.requestBytes,
              statusCode: r.statusCode,
            })),
          }
        : {}),
    };
  });

  const getReview: CodeReviewService["Service"]["getReview"] = Effect.fn(
    "CodeReviewService.getReview",
  )(function* (runId) {
    const runOpt = yield* store.getRun(runId).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "STORE_READ_FAILED",
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );
    if (Option.isNone(runOpt)) {
      return yield* new CodeReviewError({
        code: "REVIEW_RUN_NOT_FOUND",
        detail: `Unknown review run '${runId}'`,
        httpStatus: 404,
      });
    }
    const findings = yield* store.listFindingsForRun(runId).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "STORE_READ_FAILED",
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );
    const dispositions = yield* store.listDispositionsForRun(runId).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "STORE_READ_FAILED",
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );
    return {
      run: runOpt.value,
      findings,
      dispositions,
    };
  });

  const listReviews: CodeReviewService["Service"]["listReviews"] = Effect.fn(
    "CodeReviewService.listReviews",
  )(function* (projectId, limit) {
    const runs = yield* store.listRuns(projectId, limit).pipe(
      Effect.mapError(
        (cause) =>
          new CodeReviewError({
            code: "STORE_READ_FAILED",
            detail: cause.message,
            httpStatus: 500,
            cause,
          }),
      ),
    );
    return { runs };
  });

  const disposeFinding: CodeReviewService["Service"]["disposeFinding"] = Effect.fn(
    "CodeReviewService.disposeFinding",
  )(function* (findingId, input) {
    const {
      effectiveCoreBridge: coreBridge,
      coreAvailable,
      mediationEnforced,
    } = yield* resolveCoreMediationStatus();
    if (mediationEnforced && !coreAvailable) {
      return yield* new CodeReviewError({
        code: "CORE_MEDIATION_REQUIRED",
        detail:
          "Core mediation is required (`ZAIN_REQUIRE_CORE_MEDIATION=1` / packaged release) and CoreBridge is unavailable.",
        httpStatus: 503,
      });
    }

    let dispositionDispatchId: string | null = null;
    let dispositionProjectId: string | null = null;
    if (Option.isSome(coreBridge) && coreAvailable) {
      const existingFindingOpt = yield* store.getFinding(findingId).pipe(
        Effect.mapError(
          (cause) =>
            new CodeReviewError({
              code: "STORE_READ_FAILED",
              detail: cause.message,
              httpStatus: 500,
              cause,
            }),
        ),
      );
      if (Option.isNone(existingFindingOpt)) {
        return yield* new CodeReviewError({
          code: "FINDING_NOT_FOUND",
          detail: `Unknown finding '${findingId}'`,
          httpStatus: 404,
        });
      }
      dispositionProjectId = existingFindingOpt.value.projectId;
      const dispOpId = `review-disp:${findingId}:${NodeCrypto.randomUUID()}`;
      const proposed = yield* coreBridge.value
        .proposeEffect({
          projectId: dispositionProjectId,
          logicalOperationId: dispOpId,
          effectClass: "review.disposition",
          exactTarget: findingId,
          inputDigest: sha256Hex(`${findingId}:${input.state}:${input.reason ?? ""}`),
          principalId: "desktop_host",
          scopes: [],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CodeReviewError({
                code: "CORE_PROPOSE_FAILED",
                detail: cause.message,
                httpStatus: 403,
                cause,
              }),
          ),
        );
      if (proposed.decision !== "ALLOW") {
        const resolvedProposalId =
          proposed.proposalId ?? (proposed.grantId.length > 0 ? proposed.grantId : undefined);
        return yield* new CodeReviewError({
          code: "REVIEW_DISPOSITION_DENIED",
          detail: `Core refused review.disposition (${proposed.decision}): ${proposed.policyReason ?? ""}`,
          httpStatus: 403,
          ...(resolvedProposalId !== undefined ? { proposalId: resolvedProposalId } : {}),
          logicalOperationId: dispOpId,
        });
      }
      const dispatched = yield* coreBridge.value
        .dispatchEffect({
          grantId: proposed.grantId,
          executionIdentity: dispOpId,
          projectId: dispositionProjectId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CodeReviewError({
                code: "CORE_DISPATCH_FAILED",
                detail: cause.message,
                httpStatus: 403,
                cause,
              }),
          ),
        );
      dispositionDispatchId = dispatched.dispatchId;
    }

    const storeExit = yield* Effect.exit(
      store
        .disposeFinding({
          findingId,
          requestedState: input.state,
          reason: input.reason,
          note: input.note,
          // Enforce user provenance on service/HTTP API (agent proposals use ReviewReadBroker).
          actor: { kind: "user" },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CodeReviewError({
                code: "STORE_WRITE_FAILED",
                detail: cause.message,
                httpStatus: 500,
                cause,
              }),
          ),
        ),
    );
    if (Exit.isFailure(storeExit)) {
      if (
        dispositionDispatchId !== null &&
        dispositionProjectId !== null &&
        Option.isSome(coreBridge) &&
        coreAvailable
      ) {
        yield* coreBridge.value
          .reportEffect({
            dispatchId: dispositionDispatchId,
            projectId: dispositionProjectId,
            outcome: "NOT_APPLIED",
            postconditionDigest: sha256Hex(`${findingId}:store_error`),
            contentObservation: "CONTENT_EQUIVALENT",
          })
          .pipe(Effect.ignore);
      }
      return yield* Exit.failCause(storeExit.cause);
    }
    const res = storeExit.value;
    if (
      dispositionDispatchId !== null &&
      dispositionProjectId !== null &&
      Option.isSome(coreBridge) &&
      coreAvailable
    ) {
      yield* coreBridge.value
        .reportEffect({
          dispatchId: dispositionDispatchId,
          projectId: dispositionProjectId,
          outcome: Option.isSome(res) ? "APPLIED" : "NOT_APPLIED",
          postconditionDigest: sha256Hex(
            `${findingId}:${Option.isSome(res) ? res.value.disposition.dispositionId : "missing"}`,
          ),
          contentObservation: "CONTENT_EQUIVALENT",
        })
        .pipe(Effect.ignore);
    }
    if (Option.isNone(res)) {
      return yield* new CodeReviewError({
        code: "FINDING_NOT_FOUND",
        detail: `Unknown finding '${findingId}'`,
        httpStatus: 404,
      });
    }
    return res.value;
  });

  const exportSarif: CodeReviewService["Service"]["exportSarif"] = Effect.fn(
    "CodeReviewService.exportSarif",
  )(function* (runId) {
    const details = yield* getReview(runId);
    return toCodeReviewSarifLog(details.run, details.findings);
  });

  return CodeReviewService.of({
    startReview,
    getReview,
    listReviews,
    disposeFinding,
    exportSarif,
  });
});

export const layer = Layer.effect(CodeReviewService, make);
