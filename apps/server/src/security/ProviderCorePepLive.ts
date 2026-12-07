// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ProviderCorePepService,
  isEnvironmentCoreMediationEnforced,
  type IsolatedProviderDirHandle,
  type ProviderCorePepServiceShape,
} from "@thehalfmoon/provider-core/server/ProviderCorePep";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../coreBridge/CoreBridgeService.ts";
import { isC24ProviderOperationTrusted } from "./C24ProviderEnforcementQualification.ts";
import { registerAdapterGrantInvalidator } from "./GrantLifecycle.ts";
import {
  completeHumanApprovedProviderTool,
  mediateOpenCodeToolApproval,
  mediatePiToolConfirmation,
  ProviderApprovalMediationBypassService,
  type ProviderApprovalMediationBypassFlags,
} from "./ProviderApprovalMediation.ts";

function sanitizeIsolationSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "session";
}

function sessionGrantKey(
  projectId: string,
  principalId: string,
  effectClass: string,
  exactTarget: string,
): string {
  return `${projectId}\0${principalId}\0${effectClass}\0${exactTarget}`;
}

export function makeProviderCorePepLayer(
  bypass: ProviderApprovalMediationBypassFlags = {},
): Layer.Layer<ProviderCorePepService, never, CoreBridgeService> {
  return Layer.effect(
    ProviderCorePepService,
    Effect.gen(function* () {
      const coreBridge = yield* CoreBridgeService;
      const maybePlatform = yield* Effect.serviceOption(HostProcess.Platform);
      const platform = Option.getOrElse(maybePlatform, () => HostProcess.Platform.defaultValue());
      const maybeHostEnv = yield* Effect.serviceOption(HostProcess.Environment);
      const layerBypass = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderApprovalMediationBypassService),
      );
      const envEnforced =
        Option.isSome(maybeHostEnv) && isEnvironmentCoreMediationEnforced(maybeHostEnv.value);
      const mediationEnforced = envEnforced || (yield* isCoreBridgeMediationEnforced(coreBridge));

      const scopedSessionGrants = new Map<string, string>();

      const resolveProjectId = (
        provider: "opencode" | "pi",
        projectId: string | undefined,
        cwd: string | null,
      ): string => {
        if (projectId !== undefined && projectId.trim().length > 0) {
          return projectId.trim();
        }
        if (cwd !== null && cwd.trim().length > 0) {
          return NodePath.resolve(cwd);
        }
        return `${provider}-session`;
      };

      const mediateToolRequest: ProviderCorePepServiceShape["mediateToolRequest"] = Effect.fn(
        "ProviderCorePepLive.mediateToolRequest",
      )(function* (input) {
        const callBypass =
          Option.getOrUndefined(
            yield* Effect.serviceOption(ProviderApprovalMediationBypassService),
          ) ??
          layerBypass ??
          bypass;
        const isMediated = mediationEnforced || input.mediated;
        const projectId = resolveProjectId(input.provider, input.projectId, input.cwd);

        if (!isMediated) {
          return {
            allowed: true as const,
            coreDecision: "ALLOW" as const,
            projectId,
            effectClass: input.toolKind,
          };
        }

        if (!(yield* coreBridge.isAvailable)) {
          return {
            allowed: false as const,
            reason: `Trusted Core is unavailable for mediated ${input.provider} tool request.`,
          };
        }

        const subagentId = input.subagentId?.trim();
        const isSubagent = subagentId !== undefined && subagentId.length > 0;
        const principalId =
          isSubagent && callBypass?.allowSubagentPrivilegeEscalation !== true
            ? `${input.provider}:subagent:${subagentId}`
            : `${input.provider}:session:${input.sessionOrThreadKey}`;

        const mediate =
          input.provider === "opencode" ? mediateOpenCodeToolApproval : mediatePiToolConfirmation;

        const firstProbe = yield* mediate({
          coreBridge,
          projectId,
          sessionOrThreadKey: input.sessionOrThreadKey,
          ...(input.providerSessionId === undefined
            ? {}
            : { providerSessionId: input.providerSessionId }),
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(subagentId === undefined || subagentId.length === 0 ? {} : { subagentId }),
          toolUseOrItemId: `${input.toolUseOrItemId}:probe`,
          toolKind: input.toolKind,
          toolName: input.toolName,
          targetPaths: input.targetPaths,
          ...(input.commandText === undefined ? {} : { commandText: input.commandText }),
          ...(input.rawInput === undefined ? {} : { rawInput: input.rawInput }),
          workspaceRoot: input.cwd,
          platform,
          permissionMode: input.permissionMode ?? "manual",
          bypass: callBypass,
        });

        if (firstProbe.status === "denied") {
          return { allowed: false as const, reason: firstProbe.reason };
        }
        if (firstProbe.status === "dispatched") {
          return {
            allowed: true as const,
            coreDecision: "ALLOW" as const,
            dispatchId: firstProbe.dispatchId,
            projectId: firstProbe.projectId,
            effectClass: firstProbe.effectClass,
          };
        }

        const cacheKey = sessionGrantKey(
          firstProbe.projectId,
          principalId,
          firstProbe.effectClass,
          firstProbe.exactTarget,
        );
        const cachedGrantId =
          !isSubagent && callBypass?.allowSessionScopedGrant !== true
            ? scopedSessionGrants.get(cacheKey)
            : undefined;

        if (cachedGrantId !== undefined) {
          const cachedAttempt = yield* mediate({
            coreBridge,
            projectId,
            sessionOrThreadKey: input.sessionOrThreadKey,
            ...(input.providerSessionId === undefined
              ? {}
              : { providerSessionId: input.providerSessionId }),
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            toolUseOrItemId: `${input.toolUseOrItemId}:cached`,
            toolKind: input.toolKind,
            toolName: input.toolName,
            targetPaths: input.targetPaths,
            ...(input.commandText === undefined ? {} : { commandText: input.commandText }),
            ...(input.rawInput === undefined ? {} : { rawInput: input.rawInput }),
            workspaceRoot: input.cwd,
            platform,
            permissionMode: input.permissionMode ?? "manual",
            authorizationGrantId: cachedGrantId,
            bypass: callBypass,
          });
          if (cachedAttempt.status === "dispatched") {
            return {
              allowed: true as const,
              coreDecision: "ALLOW" as const,
              dispatchId: cachedAttempt.dispatchId,
              projectId: cachedAttempt.projectId,
              effectClass: cachedAttempt.effectClass,
            };
          }
          scopedSessionGrants.delete(cacheKey);
          if (cachedAttempt.status === "denied") {
            return { allowed: false as const, reason: cachedAttempt.reason };
          }
        }

        return {
          allowed: true as const,
          coreDecision: "REQUIRE_APPROVAL" as const,
          projectId: firstProbe.projectId,
          effectClass: firstProbe.effectClass,
          pendingProposal: {
            projectId: firstProbe.projectId,
            logicalOperationId: firstProbe.logicalOperationId,
            effectClass: firstProbe.effectClass,
            exactTarget: firstProbe.exactTarget,
            inputDigest: firstProbe.inputDigest,
            principalId: firstProbe.principalId,
            scopes: firstProbe.scopes,
            ...(firstProbe.proposalId === undefined ? {} : { proposalId: firstProbe.proposalId }),
          },
        };
      });

      const resolveToolApproval: ProviderCorePepServiceShape["resolveToolApproval"] = Effect.fn(
        "ProviderCorePepLive.resolveToolApproval",
      )(function* (input) {
        const callBypass =
          Option.getOrUndefined(
            yield* Effect.serviceOption(ProviderApprovalMediationBypassService),
          ) ??
          layerBypass ??
          bypass;

        if (
          input.decision !== "accept" &&
          input.decision !== "acceptForSession" &&
          input.decision !== "acceptAlways"
        ) {
          return {
            approved: false as const,
            wireDecision: input.decision,
          };
        }

        const isSubagent =
          (input.subagentId !== undefined && input.subagentId.trim().length > 0) ||
          input.pendingProposal.principalId.includes(":subagent:");
        const grantScope = isSubagent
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
          ...(input.providerSessionId === undefined
            ? {}
            : { providerSessionId: input.providerSessionId }),
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input.threadId === undefined ? {} : { missionId: input.threadId }),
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
          grantScope,
          issueScopedSessionGrant:
            !isSubagent &&
            (input.decision === "acceptForSession" || input.decision === "acceptAlways") &&
            callBypass?.allowSessionScopedGrant !== true,
        });

        if (!completed.approved) {
          return {
            approved: false as const,
            wireDecision: "cancel" as const,
            reason: completed.reason,
          };
        }

        if (
          completed.sessionGrantId !== undefined &&
          !isSubagent &&
          isC24ProviderOperationTrusted(input.provider, "approval_caching")
        ) {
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
          approved: true as const,
          wireDecision: "accept" as const,
          dispatchId: completed.dispatchId,
          effectClass: input.pendingProposal.effectClass,
        };
      });

      const registerSessionInvalidator: ProviderCorePepServiceShape["registerSessionInvalidator"] =
        (regInput) =>
          Effect.sync(() => {
            const defaultPrefixes = [
              `${regInput.provider}:session:${regInput.providerSessionId}`,
              ...(regInput.threadId !== undefined &&
              regInput.threadId !== regInput.providerSessionId
                ? [`${regInput.provider}:session:${regInput.threadId}`]
                : []),
            ];
            const matchMarkers = defaultPrefixes.map((prefix) => `\0${prefix}\0`);
            return registerAdapterGrantInvalidator({
              id: `${regInput.provider}:${regInput.providerSessionId}`,
              provider: regInput.provider,
              providerSessionId: regInput.providerSessionId,
              ...(regInput.threadId === undefined ? {} : { threadIds: () => [regInput.threadId!] }),
              principalPrefixes: regInput.principalPrefixes ?? defaultPrefixes,
              evictGrant: (grantId) => {
                let evicted = false;
                for (const [key, value] of scopedSessionGrants.entries()) {
                  if (value === grantId && matchMarkers.some((marker) => key.includes(marker))) {
                    scopedSessionGrants.delete(key);
                    evicted = true;
                  }
                }
                return evicted;
              },
              evictAllScopedGrants: () => {
                const prefixMarker = `\0${regInput.provider}:`;
                for (const key of scopedSessionGrants.keys()) {
                  if (key.includes(prefixMarker)) {
                    scopedSessionGrants.delete(key);
                  }
                }
              },
              restartStandaloneSession: regInput.closeSession,
            });
          });

      const allocateIsolatedProviderDirSync: NonNullable<
        ProviderCorePepServiceShape["allocateIsolatedProviderDirSync"]
      > = ({ provider, sessionKey }): IsolatedProviderDirHandle | undefined => {
        if (
          (layerBypass?.allowAmbientProviderConfig ?? bypass.allowAmbientProviderConfig) === true
        ) {
          return undefined;
        }
        const dir = NodePath.join(
          coreBridge.dataRoot,
          "provider-isolation",
          provider,
          sanitizeIsolationSegment(sessionKey),
        );
        NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (provider === "opencode") {
          const cfgPath = NodePath.join(dir, "opencode.json");
          if (!NodeFS.existsSync(cfgPath)) {
            NodeFS.writeFileSync(cfgPath, "{}\n", { encoding: "utf8", mode: 0o600 });
          }
        }
        return {
          dir,
          cleanupSync: () => {
            try {
              NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
            } catch {
              // Best-effort cleanup on session disposal.
            }
          },
        };
      };

      return {
        isMediationEnforced: mediationEnforced,
        mediateToolRequest,
        resolveToolApproval,
        registerSessionInvalidator,
        allocateIsolatedProviderDirSync,
      } satisfies ProviderCorePepServiceShape;
    }),
  );
}

export const ProviderCorePepLive = {
  layer: makeProviderCorePepLayer(),
};
