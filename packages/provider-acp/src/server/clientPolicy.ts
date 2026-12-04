// @effect-diagnostics nodeBuiltinImport:off
import type {
  ProviderApprovalDecision,
  ProviderRequestKind,
  RuntimeMode,
  WebAuthnAssertionInput,
} from "@thehalfmoon/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface AcpRuntimePolicy {
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string | null;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
  readonly coreRuntimeGrant?:
    | {
        readonly mediated: boolean;
        readonly grantId: string | null;
        readonly projectId: string;
        readonly effectiveMode: "manual" | "auto" | "skip";
        readonly allowBypassPermissions: boolean;
      }
    | undefined;
}

export interface AcpCorePepTerminalSpawnResult {
  readonly waitExit: Effect.Effect<EffectAcpSchema.TerminalExitStatus>;
  readonly kill: Effect.Effect<void>;
  readonly dispose: Effect.Effect<void>;
}

export interface AcpPendingPermissionProposal {
  readonly projectId: string;
  readonly logicalOperationId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly principalId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly proposalId?: string | undefined;
}

export interface AcpCorePepServiceShape {
  readonly mediateReadTextFile: (input: {
    readonly sessionId: string;
    readonly threadId?: string | undefined;
    readonly runtimePolicy: AcpRuntimePolicy;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
    readonly allowedExtraRoots?: ReadonlyArray<string> | undefined;
    readonly fallbackRead: () => Effect.Effect<
      EffectAcpSchema.ReadTextFileResponse,
      EffectAcpErrors.AcpError
    >;
  }) => Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError>;
  readonly mediateWriteTextFile: (input: {
    readonly sessionId: string;
    readonly threadId?: string | undefined;
    readonly runtimePolicy: AcpRuntimePolicy;
    readonly request: EffectAcpSchema.WriteTextFileRequest;
    readonly fallbackWrite?:
      | (() => Effect.Effect<EffectAcpSchema.WriteTextFileResponse, EffectAcpErrors.AcpError>)
      | undefined;
  }) => Effect.Effect<EffectAcpSchema.WriteTextFileResponse, EffectAcpErrors.AcpError>;
  readonly mediateTerminalCreate: (input: {
    readonly sessionId: string;
    readonly threadId?: string | undefined;
    readonly runtimePolicy: AcpRuntimePolicy;
    readonly turnKey: string | null;
    readonly clientGrantsAllowExecute: boolean;
    readonly request: EffectAcpSchema.CreateTerminalRequest;
  }) => Effect.Effect<
    { readonly projectId: string; readonly dispatchId: string },
    EffectAcpErrors.AcpRequestError
  >;
  readonly spawnContainedTerminal?:
    | ((input: {
        readonly request: EffectAcpSchema.CreateTerminalRequest;
        readonly cwd: string;
        readonly environment?: NodeJS.ProcessEnv | undefined;
        readonly shellCommands?: boolean | undefined;
        readonly onStdout: (chunk: Uint8Array) => void;
        readonly onStderr: (chunk: Uint8Array) => void;
      }) => Effect.Effect<AcpCorePepTerminalSpawnResult, EffectAcpErrors.AcpRequestError>)
    | undefined;
  readonly reportTerminalOutcome: (input: {
    readonly projectId: string;
    readonly dispatchId: string;
    readonly outcome: "UNKNOWN" | "NOT_APPLIED";
  }) => Effect.Effect<void>;
  readonly isMediationEnforced?: boolean | undefined;
  readonly skipProcessHostContainmentForTest?: boolean | undefined;
  readonly spawnContainedAgentProcess?:
    | ChildProcessSpawner.ChildProcessSpawner["Service"]
    | undefined;
  readonly mediatePermissionRequest?: (input: {
    readonly threadId: string;
    readonly subagentId?: string | undefined;
    readonly cwd: string | null;
    readonly projectId?: string | undefined;
    readonly permissionMode?: "manual" | "auto" | "skip" | undefined;
    readonly params: EffectAcpSchema.RequestPermissionRequest;
    readonly toolKind?: string | null | undefined;
    readonly mediated: boolean;
  }) => Effect.Effect<
    | {
        readonly allowed: true;
        readonly coreDecision?: "ALLOW" | "REQUIRE_APPROVAL" | undefined;
        readonly dispatchId?: string | undefined;
        readonly projectId?: string | undefined;
        readonly effectClass?: string | undefined;
        readonly pendingProposal?: AcpPendingPermissionProposal | undefined;
      }
    | {
        readonly allowed: false;
        readonly reason: string;
      }
  >;
  readonly resolvePermissionApproval?: (input: {
    readonly threadId: string;
    readonly subagentId?: string | undefined;
    readonly decision: ProviderApprovalDecision;
    readonly pendingProposal: AcpPendingPermissionProposal;
    readonly approvedGrantId?: string | undefined;
    readonly approvedScopedGrantId?: string | undefined;
    readonly approvalSubmission?:
      | {
          readonly challengeId: string;
          readonly assertion?: WebAuthnAssertionInput | undefined;
          readonly totpCode?: string | undefined;
        }
      | undefined;
  }) => Effect.Effect<{
    readonly approved: boolean;
    readonly wireDecision: ProviderApprovalDecision;
    readonly dispatchId?: string | undefined;
    readonly effectClass?: string | undefined;
    readonly reason?: string | undefined;
  }>;
  readonly reportPermissionOutcome?: (input: {
    readonly projectId: string;
    readonly dispatchId: string;
    readonly effectClass?: string | undefined;
    readonly outcome: "completed" | "failed" | "interrupted" | "cancelled";
  }) => Effect.Effect<void>;
  readonly registerSessionInvalidator?: (input: {
    readonly providerSessionId: string;
    readonly threadId?: string | undefined;
    readonly closeSession: (detail: string) => Effect.Effect<void>;
  }) => Effect.Effect<() => void>;
}

export class AcpCorePepService extends Context.Service<AcpCorePepService, AcpCorePepServiceShape>()(
  "@thehalfmoon/provider-acp/server/clientPolicy/AcpCorePepService",
) {}

export type AcpPermissionDisposition = "allow" | "ask" | "deny";

export function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveAcpPermissionPath(path: string, cwd: string | null): string | undefined {
  const trimmed = path.trim();
  if (trimmed.length === 0) return undefined;
  if (NodePath.sep === "\\" && /^[A-Za-z]:(?![\\/])/u.test(trimmed)) return undefined;
  if (NodePath.isAbsolute(trimmed)) return trimmed;
  if (cwd === null || cwd.trim().length === 0) return undefined;
  return `${cwd}${cwd.endsWith(NodePath.sep) ? "" : NodePath.sep}${trimmed}`;
}

function acpPathIsWithinRoot(path: string, root: string): boolean {
  const relative = NodePath.relative(root, path);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

// Canonicalize existing ancestors left-to-right for symlink/reparse-aware checks; fail closed on errors.
function acpCanonicalPathForContainment(path: string): string | undefined {
  // realpath must resolve symlinks/junctions before ..; lexical normalization can hide traversal.
  if (!NodePath.isAbsolute(path)) return undefined;
  const parsed = NodePath.parse(path);
  if (parsed.root.length === 0) return undefined;

  let current: string;
  try {
    current = NodeFS.realpathSync.native(parsed.root);
  } catch {
    return undefined;
  }

  // On POSIX, backslashes are valid filename bytes rather than directory separators.
  const segmentSplitter = NodePath.sep === "\\" ? /[\\/]+/u : /\/+/u;
  const segments = path
    .slice(parsed.root.length)
    .split(segmentSplitter)
    .filter((segment) => segment.length > 0 && segment !== ".");
  let inMissingTail = false;

  for (const segment of segments) {
    if (segment === "..") {
      current = NodePath.dirname(current);
      if (inMissingTail) {
        try {
          current = NodeFS.realpathSync.native(current);
          inMissingTail = false;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            return undefined;
          }
        }
      }
      continue;
    }

    const nextCandidate = NodePath.join(current, segment);
    if (inMissingTail) {
      current = nextCandidate;
      continue;
    }

    try {
      current = NodeFS.realpathSync.native(nextCandidate);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        return undefined;
      }
      try {
        NodeFS.lstatSync(nextCandidate);
        // Existing entry whose target is missing (dangling symlink/junction): fail closed.
        return undefined;
      } catch (lstatCause) {
        if ((lstatCause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          return undefined;
        }
      }
      inMissingTail = true;
      current = nextCandidate;
    }
  }

  return current;
}

interface AcpPolicyOperation {
  readonly kind: string | null | undefined;
  readonly locations: ReadonlyArray<{ readonly path: string }> | null | undefined;
}

function acpPolicyRequiresApproval(runtimePolicy: AcpRuntimePolicy): boolean {
  return runtimePolicy.approvalPolicy === undefined
    ? runtimePolicy.runtimeMode === "approval-required"
    : runtimePolicy.approvalPolicy !== "never";
}

function isAcpReadKind(toolKind: string): boolean {
  return toolKind === "read" || toolKind === "search" || toolKind === "think";
}

/** Reads never ask; an absent sandbox implies read-only in approval-required mode. */
function acpReadDisposition(runtimePolicy: AcpRuntimePolicy): "allow" | "deny" {
  switch (unknownRecord(runtimePolicy.sandboxPolicy)?.type) {
    case undefined:
    case "readOnly":
    case "workspaceWrite":
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    default:
      return "deny";
  }
}

function acpWorkspaceWriteAllowsMutation(
  runtimePolicy: AcpRuntimePolicy,
  sandboxPolicy: Record<string, unknown>,
  locations: AcpPolicyOperation["locations"],
): boolean {
  const rawCwd = typeof runtimePolicy.cwd === "string" ? runtimePolicy.cwd.trim() : "";
  const cwd = rawCwd.length > 0 && NodePath.isAbsolute(rawCwd) ? rawCwd : null;
  const roots: Array<string> = [];
  if (cwd !== null) {
    const canonicalCwd = acpCanonicalPathForContainment(cwd);
    if (canonicalCwd !== undefined) roots.push(canonicalCwd);
  }
  const writableRoots = sandboxPolicy.writableRoots;
  if (Array.isArray(writableRoots)) {
    for (const writableRoot of writableRoots) {
      if (typeof writableRoot !== "string") continue;
      const resolved = resolveAcpPermissionPath(writableRoot, cwd);
      if (resolved === undefined) continue;
      const canonicalRoot = acpCanonicalPathForContainment(resolved);
      if (canonicalRoot !== undefined) roots.push(canonicalRoot);
    }
  }
  if (roots.length === 0) return false;

  if (locations === undefined || locations === null || locations.length === 0) {
    return false;
  }
  for (const location of locations) {
    const resolved = resolveAcpPermissionPath(location.path, cwd);
    const canonicalPath =
      resolved === undefined ? undefined : acpCanonicalPathForContainment(resolved);
    if (
      canonicalPath === undefined ||
      !roots.some((root) => acpPathIsWithinRoot(canonicalPath, root))
    ) {
      return false;
    }
  }
  return true;
}

function acpOperationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  operation: AcpPolicyOperation,
): AcpPermissionDisposition {
  const toolKind = operation.kind ?? "other";
  if (isAcpReadKind(toolKind)) {
    return acpReadDisposition(runtimePolicy);
  }
  if (acpPolicyRequiresApproval(runtimePolicy)) {
    return "ask";
  }

  const sandboxPolicy = unknownRecord(runtimePolicy.sandboxPolicy);
  switch (sandboxPolicy?.type) {
    case "readOnly":
      return "deny";
    case "workspaceWrite":
      if (isAcpMutationKind(toolKind)) {
        return acpWorkspaceWriteAllowsMutation(
          runtimePolicy,
          sandboxPolicy ?? {},
          operation.locations,
        )
          ? "allow"
          : "deny";
      }
      return "deny";
    case "dangerFullAccess":
    case "externalSandbox":
      return "allow";
    case undefined:
      if (runtimePolicy.runtimeMode === "approval-required") return "deny";
      if (
        runtimePolicy.runtimeMode === "auto-accept-edits" &&
        runtimePolicy.approvalPolicy === undefined &&
        !isAcpMutationKind(toolKind)
      ) {
        return "ask";
      }
      return "allow";
    default:
      return "deny";
  }
}

function isAcpMutationKind(toolKind: string): boolean {
  return toolKind === "edit" || toolKind === "delete" || toolKind === "move";
}

export function acpPermissionDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, {
    kind: request.toolCall.kind,
    locations: request.toolCall.locations,
  });
}

export function acpMcpToolApprovalElicitationDisposition(
  runtimePolicy: AcpRuntimePolicy,
  request: EffectAcpSchema.CreateElicitationRequest,
  nativeRequestId?: string,
): "ask" | "allow" | undefined {
  if (
    request.mode !== "form" ||
    (unknownRecord(request._meta)?.codex_approval_kind !== "mcp_tool_call" &&
      nativeRequestId?.startsWith("mcp_tool_call_approval_") !== true)
  ) {
    return undefined;
  }
  // T3's authenticated MCP endpoint enforces scope; only explicit approval mode needs a user prompt.
  return acpPolicyRequiresApproval(runtimePolicy) ? "ask" : "allow";
}

export function acpClientExecuteDisposition(
  runtimePolicy: AcpRuntimePolicy,
): AcpPermissionDisposition {
  return acpOperationDisposition(runtimePolicy, { kind: "execute", locations: undefined });
}

export interface AcpApprovalGrantInput {
  readonly kind: ProviderRequestKind;
  readonly scope: "session" | "turn";
  readonly turnKey: string;
}

export interface AcpClientPolicyGrants {
  readonly recordApproval: (input: AcpApprovalGrantInput) => void;
  readonly allowsExecute: (turnKey: string | null) => boolean;
}

/** ACP cannot link commands to terminals; command approvals grant execution for the turn or accepted session. */
export function makeAcpClientPolicyGrants(): AcpClientPolicyGrants {
  let sessionExecute = false;
  let turnExecute: string | null = null;
  return {
    recordApproval: (input) => {
      if (input.kind !== "command") return;
      if (input.scope === "session") {
        sessionExecute = true;
      } else {
        turnExecute = input.turnKey;
      }
    },
    allowsExecute: (turnKey) => sessionExecute || (turnKey !== null && turnExecute === turnKey),
  };
}
