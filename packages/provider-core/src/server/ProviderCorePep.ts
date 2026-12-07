import type { CoreApprovalSubmission, ProviderApprovalDecision } from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export type ProviderCorePepProvider = "opencode" | "pi";

export interface PendingProviderCoreProposal {
  readonly projectId: string;
  readonly logicalOperationId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly principalId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly proposalId?: string | undefined;
}

export interface ProviderCorePepToolRequestInput {
  readonly provider: ProviderCorePepProvider;
  readonly sessionOrThreadKey: string;
  readonly providerSessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly subagentId?: string | undefined;
  readonly cwd: string | null;
  readonly projectId?: string | undefined;
  readonly permissionMode?: "manual" | "auto" | "skip" | undefined;
  readonly toolUseOrItemId: string;
  readonly toolKind: "read" | "write" | "exec" | "permissions";
  readonly toolName: string;
  readonly targetPaths: ReadonlyArray<string>;
  readonly commandText?: string | undefined;
  readonly rawInput?: unknown;
  readonly mediated: boolean;
}

export type ProviderCorePepToolRequestResult =
  | {
      readonly allowed: true;
      readonly coreDecision: "ALLOW" | "REQUIRE_APPROVAL";
      readonly dispatchId?: string | undefined;
      readonly projectId: string;
      readonly effectClass: string;
      readonly pendingProposal?: PendingProviderCoreProposal | undefined;
    }
  | {
      readonly allowed: false;
      readonly reason: string;
    };

export interface ProviderCorePepResolveApprovalInput {
  readonly provider: ProviderCorePepProvider;
  readonly sessionOrThreadKey: string;
  readonly providerSessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly subagentId?: string | undefined;
  readonly decision: ProviderApprovalDecision;
  readonly pendingProposal: PendingProviderCoreProposal;
  readonly approvedGrantId?: string | undefined;
  readonly approvedScopedGrantId?: string | undefined;
  readonly approvalSubmission?: CoreApprovalSubmission | undefined;
}

export interface ProviderCorePepResolveApprovalResult {
  readonly approved: boolean;
  readonly wireDecision: ProviderApprovalDecision;
  readonly dispatchId?: string | undefined;
  readonly effectClass?: string | undefined;
  readonly reason?: string | undefined;
}

export interface ProviderCorePepSessionInvalidatorInput {
  readonly provider: ProviderCorePepProvider;
  readonly providerSessionId: string;
  readonly threadId?: string | undefined;
  readonly principalPrefixes?: ReadonlyArray<string> | (() => ReadonlyArray<string>) | undefined;
  readonly closeSession: (detail: string) => Effect.Effect<void>;
}

export interface IsolatedProviderDirHandle {
  readonly dir: string;
  readonly cleanupSync: () => void;
}

export interface ProviderCorePepServiceShape {
  readonly isMediationEnforced: boolean;
  readonly mediateToolRequest: (
    input: ProviderCorePepToolRequestInput,
  ) => Effect.Effect<ProviderCorePepToolRequestResult>;
  readonly resolveToolApproval: (
    input: ProviderCorePepResolveApprovalInput,
  ) => Effect.Effect<ProviderCorePepResolveApprovalResult>;
  readonly registerSessionInvalidator: (
    input: ProviderCorePepSessionInvalidatorInput,
  ) => Effect.Effect<() => void>;
  readonly allocateIsolatedProviderDirSync?:
    | ((input: {
        readonly provider: ProviderCorePepProvider;
        readonly sessionKey: string;
      }) => IsolatedProviderDirHandle | undefined)
    | undefined;
}

export class ProviderCorePepService extends Context.Service<
  ProviderCorePepService,
  ProviderCorePepServiceShape
>()("@thehalfmoon/provider-core/server/ProviderCorePep/ProviderCorePepService") {}

export function isEnvironmentCoreMediationEnforced(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || env.ZAIN_PACKAGED_RELEASE === "1";
}
