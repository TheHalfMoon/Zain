// @effect-diagnostics nodeBuiltinImport:off - Manages isolated per-session provider homes, S2 Core mediation, and normalization.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ProviderApprovalDecision, WebAuthnAssertionInput } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { randomUuidV4 } from "@thehalfmoon/provider-core/server/randomUuid";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { syncProjectCorePolicyIfConfigured } from "./CorePolicyCompiler.ts";
import { sha256HexSync } from "./EffectMediationTagging.ts";
import { recordGrantUsage } from "./GrantLifecycle.ts";
import { canonicalizePathSync } from "./ProviderContainmentFloor.ts";

export const PINNED_CLAUDE_SDK_VERSION = "0.3.284";
export const PINNED_CODEX_RUNTIME_VERSION = "0.166.0";

/** Test-only bypass flags for `C-09` / `18` / `PROV-01` mutation controls; zero production callers. */
export interface ProviderApprovalMediationBypassFlags {
  readonly allowSessionScopedGrant?: boolean | undefined;
  readonly allowAmbientProviderConfig?: boolean | undefined;
  readonly allowUnmediatedPermissionMode?: boolean | undefined;
  readonly allowSkipPreToolDispatch?: boolean | undefined;
  readonly allowSubagentPrivilegeEscalation?: boolean | undefined;
  readonly allowSilentModelFallback?: boolean | undefined;
  readonly skipRevocationPropagation?: boolean | undefined;
  readonly skipEpochSessionRestart?: boolean | undefined;
  readonly allowLocalCacheWithoutCore?: boolean | undefined;
  readonly allowSessionApprovalCache?: boolean | undefined;
  readonly allowOpenCodeAlwaysReply?: boolean | undefined;
}

export class ProviderApprovalMediationBypassService extends Context.Service<
  ProviderApprovalMediationBypassService,
  ProviderApprovalMediationBypassFlags
>()("zain/security/ProviderApprovalMediation/ProviderApprovalMediationBypassService") {}

export class SilentModelFallbackBlockedError extends Schema.TaggedError<SilentModelFallbackBlockedError>()(
  "SilentModelFallbackBlockedError",
  {
    requestedModel: Schema.String,
    actualModel: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const isSilentModelFallbackBlockedError = Schema.is(SilentModelFallbackBlockedError);

export function shouldStripSessionScopedGrants(
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): boolean {
  return mediated && bypass?.allowSessionScopedGrant !== true;
}

/** `PEM-CLA-02`: mediated Claude never emits session-scoped permissions back to the SDK. */
export function normalizeClaudeApprovalDecisionForWire(
  decision: ProviderApprovalDecision,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): ProviderApprovalDecision {
  if (
    shouldStripSessionScopedGrants(mediated, bypass) &&
    (decision === "acceptForSession" || decision === "acceptAlways")
  ) {
    return "accept";
  }
  return decision;
}

/** `PEM-CDX-05`: normalize Codex v2 command/file approval decisions when mediated. */
export function normalizeCodexItemApprovalDecision(
  decision: ProviderApprovalDecision,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): "accept" | "acceptForSession" | "decline" | "cancel" {
  if (decision === "accept") return "accept";
  if (decision === "acceptForSession" || decision === "acceptAlways") {
    return shouldStripSessionScopedGrants(mediated, bypass) ? "accept" : "acceptForSession";
  }
  return decision;
}

/** `PEM-OPC-02`: mediated OpenCode never emits `"always"` on the permission reply wire. */
export function normalizeOpenCodePermissionReplyForWire(
  decision: ProviderApprovalDecision,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): "once" | "always" | "reject" {
  if (decision === "decline" || decision === "cancel") {
    return "reject";
  }
  if (
    !mediated ||
    bypass?.allowOpenCodeAlwaysReply === true ||
    bypass?.allowSessionScopedGrant === true
  ) {
    return decision === "acceptForSession" || decision === "acceptAlways" ? "always" : "once";
  }
  return "once";
}

/** `PEM-CDX-05`: normalize legacy Codex `Approved` / `ApprovedForSession` review decisions. */
export function normalizeCodexLegacyReviewDecision(
  decision: ProviderApprovalDecision,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
):
  | "approved"
  | "approved_for_session"
  | { readonly denied: { readonly rejection: string } }
  | "abort" {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
    case "acceptAlways":
      return shouldStripSessionScopedGrants(mediated, bypass) ? "approved" : "approved_for_session";
    case "decline":
      return { denied: { rejection: "User declined the request." } };
    case "cancel":
      return "abort";
  }
}

/** `PEM-CDX-05`: mediated `item/permissions/requestApproval` always clamps `scope` to `"turn"`. */
export function normalizeCodexPermissionsScope(
  decision: ProviderApprovalDecision,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): "turn" | "session" {
  if (shouldStripSessionScopedGrants(mediated, bypass)) {
    return "turn";
  }
  return decision === "acceptForSession" || decision === "acceptAlways" ? "session" : "turn";
}

/** `PEM-ACP-03`: ACP child always receives `allow_once` on the wire when mediated. */
export function normalizeAcpWireApprovalDecision(
  decision: ProviderApprovalDecision,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): ProviderApprovalDecision {
  if (
    shouldStripSessionScopedGrants(mediated, bypass) &&
    (decision === "acceptForSession" || decision === "acceptAlways")
  ) {
    return "accept";
  }
  return decision;
}

function sanitizeIsolationSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "session";
}

export interface IsolatedClaudeConfigHandle {
  readonly configDir: string;
  readonly envOverlay: { readonly CLAUDE_CONFIG_DIR: string };
  readonly cleanupSync: () => void;
}

/**
 * `18 §4` / `PEM-CLA-04`: allocate an empty isolated per-session `CLAUDE_CONFIG_DIR`
 * so ambient `~/.claude/settings.json` rules, hooks, or MCP servers cannot affect a mediated run.
 */
export function allocateIsolatedClaudeConfigDirSync(input: {
  readonly baseRoot: string;
  readonly sessionKey: string;
  readonly bypass?: ProviderApprovalMediationBypassFlags | undefined;
}): IsolatedClaudeConfigHandle | undefined {
  if (input.bypass?.allowAmbientProviderConfig === true) {
    return undefined;
  }
  const configDir = NodePath.join(
    input.baseRoot,
    "provider-isolation",
    "claude",
    sanitizeIsolationSegment(input.sessionKey),
  );
  NodeFS.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const settingsPath = NodePath.join(configDir, "settings.json");
  if (!NodeFS.existsSync(settingsPath)) {
    NodeFS.writeFileSync(settingsPath, "{}\n", { encoding: "utf8", mode: 0o600 });
  }
  return {
    configDir,
    envOverlay: { CLAUDE_CONFIG_DIR: configDir },
    cleanupSync: () => {
      try {
        NodeFS.rmSync(configDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      } catch {
        // Best-effort cleanup on session disposal.
      }
    },
  };
}

export interface IsolatedCodexHomeHandle {
  readonly codexHome: string;
  readonly envOverlay: { readonly CODEX_HOME: string };
  readonly cleanupSync: () => void;
}

/**
 * `18 §4` / `PEM-CDX-06`: allocate an isolated per-session `CODEX_HOME` containing only
 * minimal Zain-controlled `config.toml` and (if regular file) `auth.json`, stripping ambient MCP servers/rules.
 */
export function allocateIsolatedCodexHomeSync(input: {
  readonly baseRoot: string;
  readonly sourceCodexHome?: string | undefined;
  readonly sessionKey: string;
  readonly bypass?: ProviderApprovalMediationBypassFlags | undefined;
}): IsolatedCodexHomeHandle | undefined {
  if (input.bypass?.allowAmbientProviderConfig === true) {
    return undefined;
  }
  const codexHome = NodePath.join(
    input.baseRoot,
    "provider-isolation",
    "codex",
    sanitizeIsolationSegment(input.sessionKey),
  );
  NodeFS.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(codexHome, "config.toml"),
    'approval_policy = "untrusted"\nsandbox_mode = "workspace-write"\n',
    { encoding: "utf8", mode: 0o600 },
  );
  if (input.sourceCodexHome && input.sourceCodexHome.trim().length > 0) {
    const srcAuth = NodePath.join(input.sourceCodexHome.trim(), "auth.json");
    const dstAuth = NodePath.join(codexHome, "auth.json");
    try {
      const stat = NodeFS.lstatSync(srcAuth);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        NodeFS.copyFileSync(srcAuth, dstAuth);
      }
    } catch {
      // No ambient auth.json or unreadable; run without copying.
    }
  }
  return {
    codexHome,
    envOverlay: { CODEX_HOME: codexHome },
    cleanupSync: () => {
      try {
        NodeFS.rmSync(codexHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      } catch {
        // Best-effort cleanup on session disposal.
      }
    },
  };
}

const UNSAFE_CODEX_VALUE_FLAGS = new Set(["-a", "--ask-for-approval", "-s", "--sandbox"]);
const UNSAFE_CODEX_BARE_FLAGS = new Set([
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "--full-auto",
]);
const UNSAFE_CODEX_CONFIG_KEY_RE =
  /^(?:approval_policy|sandbox_mode|sandbox_workspace_write|mcp_servers|exec_policy|profiles|model_provider|fallback)/iu;

function isUnsafeCodexConfigOverride(assignment: string): boolean {
  const key = (assignment.split("=", 1)[0] ?? "").trim();
  return (
    UNSAFE_CODEX_CONFIG_KEY_RE.test(key) ||
    /(?:mcp_servers|approval_policy|sandbox_mode)/iu.test(key)
  );
}

/** `PEM-CDX-01`/`PEM-CDX-06`/`PROV-01`: strip unsafe CLI approval/sandbox/MCP/model flags in mediated mode. */
export function sanitizeCodexAppServerArgs(
  args: ReadonlyArray<string>,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): ReadonlyArray<string> {
  if (!mediated || bypass?.allowAmbientProviderConfig === true) {
    return [...args];
  }
  const sanitized: Array<string> = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    const lower = arg.toLowerCase();
    if (UNSAFE_CODEX_BARE_FLAGS.has(lower)) {
      continue;
    }
    if (UNSAFE_CODEX_VALUE_FLAGS.has(lower)) {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        index++;
      }
      continue;
    }
    if (
      lower.startsWith("-a=") ||
      lower.startsWith("--ask-for-approval=") ||
      lower.startsWith("-s=") ||
      lower.startsWith("--sandbox=")
    ) {
      continue;
    }
    if (arg === "-c" || arg === "--config") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (isUnsafeCodexConfigOverride(next)) {
          index++;
          continue;
        }
        sanitized.push(arg, next);
        index++;
        continue;
      }
      continue;
    }
    if (arg.startsWith("-c=") || arg.startsWith("--config=")) {
      const assignment = arg.slice(arg.indexOf("=") + 1);
      if (isUnsafeCodexConfigOverride(assignment)) {
        continue;
      }
    }
    sanitized.push(arg);
  }
  return sanitized;
}

/** `PROV-01`: strip silent model fallback flags when Core mediation is active. */
export function stripSilentFallbackCliFlags(
  extraArgs: Record<string, string | null>,
  mediated: boolean,
  bypass?: ProviderApprovalMediationBypassFlags | undefined,
): void {
  if (!mediated || bypass?.allowSilentModelFallback === true) {
    return;
  }
  delete extraArgs["fallback-model"];
  delete extraArgs.fallbackModel;
}

/** `PROV-01`: refuse unrequested model/route fallback (especially on 529 / 401 / auth failures). */
export function verifyNoSilentModelOrRouteFallback(input: {
  readonly requestedModel: string;
  readonly actualModel: string;
  readonly requestedRouteId?: string | undefined;
  readonly actualRouteId?: string | undefined;
  readonly errorCode?: string | number | undefined;
  readonly mediated: boolean;
  readonly bypass?: ProviderApprovalMediationBypassFlags | undefined;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly error: SilentModelFallbackBlockedError } {
  if (!input.mediated || input.bypass?.allowSilentModelFallback === true) {
    return { ok: true };
  }
  const reqModel = input.requestedModel.trim().toLowerCase();
  const actModel = input.actualModel.trim().toLowerCase();
  const routeChanged =
    input.requestedRouteId !== undefined &&
    input.actualRouteId !== undefined &&
    input.requestedRouteId !== input.actualRouteId;
  const reqHasDatePin = /-\d{8}$/u.test(reqModel);
  const actWithoutDate = actModel.replace(/-\d{8}$/u, "");
  const sameUnpinnedSnapshot = !reqHasDatePin && reqModel === actWithoutDate;
  const modelChanged =
    reqModel.length > 0 && actModel.length > 0 && reqModel !== actModel && !sameUnpinnedSnapshot;

  if (!modelChanged && !routeChanged) {
    return { ok: true };
  }

  const errorTag = input.errorCode === undefined ? "" : ` (after error ${String(input.errorCode)})`;
  return {
    ok: false,
    error: new SilentModelFallbackBlockedError({
      requestedModel: input.requestedModel,
      actualModel: input.actualModel,
      reason: `PROV-01 refused silent model/route fallback${errorTag}: requested '${input.requestedModel}'${input.requestedRouteId ? ` route '${input.requestedRouteId}'` : ""}, got '${input.actualModel}'${input.actualRouteId ? ` route '${input.actualRouteId}'` : ""}.`,
    }),
  };
}

function redactExactTargetText(raw: string): string {
  return raw
    .replace(
      /\b(?:sk-ant-|sk-proj-|ghp_|gho_|ghu_|github_pat_|xoxb-|xoxp-)[^\s"']+/giu,
      "[REDACTED]",
    )
    .replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/([a-z]+:\/\/[^:\s/]+):[^@\s]+@/giu, "$1:[REDACTED]@")
    .slice(0, 512);
}

export interface ClassifiedProviderToolEffect {
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly writeTargetPaths: ReadonlyArray<string>;
}

export type MediatedProviderKind = "claude" | "codex" | "acp" | "opencode" | "pi";

export function classifyProviderToolEffect(input: {
  readonly provider: MediatedProviderKind;
  readonly toolKind: "read" | "write" | "exec" | "permissions";
  readonly toolName: string;
  readonly targetPaths: ReadonlyArray<string>;
  readonly commandText?: string | undefined;
  readonly rawInput?: unknown;
  readonly workspaceRoot: string | null;
  readonly platform?: NodeJS.Platform | undefined;
}): ClassifiedProviderToolEffect {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  const canonicalTargets = input.targetPaths
    .map((p) => canonicalizePathSync(p, platform))
    .filter((p) => p.length > 0);

  let effectClass: string;
  const normalizedToolName = input.toolName.trim().toLowerCase();
  if (input.toolName.startsWith("mcp__") || input.toolName.startsWith("mcp:")) {
    effectClass = "mcp.tool.call";
  } else if (input.provider === "acp") {
    effectClass =
      input.toolKind === "write"
        ? "acp.fs.write"
        : input.toolKind === "read"
          ? "acp.fs.read_text_file"
          : "acp.terminal.create";
  } else if (
    normalizedToolName === "webfetch" ||
    normalizedToolName === "websearch" ||
    normalizedToolName === "codesearch" ||
    normalizedToolName === "web_fetch" ||
    normalizedToolName === "web_search"
  ) {
    effectClass = "net.web_fetch";
  } else if (input.toolKind === "permissions") {
    effectClass = "provider.permission";
  } else if (input.toolKind === "write") {
    effectClass = "fs.write";
  } else if (input.toolKind === "read") {
    effectClass = "fs.read";
  } else {
    effectClass = "process.spawn";
  }

  const joinedCanonicalTargets =
    canonicalTargets.length > 1 ? canonicalTargets.join(" | ") : canonicalTargets[0];
  const rawTarget =
    joinedCanonicalTargets ??
    (input.commandText && input.commandText.trim().length > 0
      ? `cmd:${input.commandText.trim()}`
      : `${input.workspaceRoot ?? "."}:${input.toolName}`);
  const exactTarget = redactExactTargetText(rawTarget);
  const inputDigest = sha256HexSync(
    JSON.stringify({
      provider: input.provider,
      toolKind: input.toolKind,
      toolName: input.toolName,
      canonicalTargets,
      commandText: input.commandText ?? null,
      rawInput: input.rawInput ?? null,
    }),
  );

  return {
    effectClass,
    exactTarget,
    inputDigest,
    writeTargetPaths: input.toolKind === "write" ? canonicalTargets : [],
  };
}

export function mapPermissionModeToCore(
  runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
): "manual" | "auto" | "skip" {
  switch (runtimeMode) {
    case "approval-required":
      return "manual";
    case "full-access":
      return "skip";
    case "auto-accept-edits":
    case "auto":
      return "auto";
  }
}

export function resolveCorePermissionModeForRuntimePolicy(runtimePolicy: {
  readonly runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly coreRuntimeGrant?: { readonly effectiveMode: "manual" | "auto" | "skip" } | undefined;
}): "manual" | "auto" | "skip" {
  if (
    runtimePolicy.runtimeMode === "approval-required" ||
    runtimePolicy.coreRuntimeGrant?.effectiveMode === "manual"
  ) {
    return "manual";
  }
  if (runtimePolicy.coreRuntimeGrant?.effectiveMode === "skip") {
    return "skip";
  }
  return mapPermissionModeToCore(runtimePolicy.runtimeMode);
}

export type MediateProviderToolResult =
  | {
      readonly status: "dispatched";
      readonly projectId: string;
      readonly logicalOperationId: string;
      readonly grantId: string;
      readonly dispatchId: string;
      readonly effectClass: string;
      readonly exactTarget: string;
      readonly inputDigest: string;
      readonly principalId: string;
      readonly writeTargetPaths: ReadonlyArray<string>;
    }
  | {
      readonly status: "require_approval";
      readonly projectId: string;
      readonly logicalOperationId: string;
      readonly effectClass: string;
      readonly exactTarget: string;
      readonly inputDigest: string;
      readonly principalId: string;
      readonly scopes: ReadonlyArray<string>;
      readonly reason: string;
      readonly writeTargetPaths: ReadonlyArray<string>;
      readonly proposalId?: string | undefined;
    }
  | {
      readonly status: "denied";
      readonly projectId: string;
      readonly logicalOperationId: string;
      readonly reason: string;
    };

function resolveAgentPrincipalId(input: {
  readonly provider: MediatedProviderKind;
  readonly sessionOrThreadKey: string;
  readonly subagentId?: string | undefined;
  readonly bypass?: ProviderApprovalMediationBypassFlags | undefined;
}): string {
  if (input.subagentId && input.bypass?.allowSubagentPrivilegeEscalation !== true) {
    return `${input.provider}:subagent:${input.subagentId}`;
  }
  return `${input.provider}:session:${input.sessionOrThreadKey}`;
}

export interface MediateProviderToolProposalInput {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly provider: MediatedProviderKind;
  readonly sessionOrThreadKey: string;
  readonly missionId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly subagentId?: string | undefined;
  readonly operationPrefix: string;
  readonly toolUseOrItemId: string;
  readonly toolKind: "read" | "write" | "exec" | "permissions";
  readonly toolName: string;
  readonly targetPaths: ReadonlyArray<string>;
  readonly commandText?: string | undefined;
  readonly rawInput?: unknown;
  readonly workspaceRoot: string | null;
  readonly platform?: NodeJS.Platform | undefined;
  readonly permissionMode?: "manual" | "auto" | "skip" | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly authorizationGrantId?: string | undefined;
  readonly providerSessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly serverSettings?: ServerSettings.ServerSettingsService["Service"] | undefined;
  readonly bypass?: ProviderApprovalMediationBypassFlags | undefined;
}

export const mediateProviderToolProposal = Effect.fn(
  "ProviderApprovalMediation.mediateProviderToolProposal",
)(function* (input: MediateProviderToolProposalInput): Effect.fn.Return<MediateProviderToolResult> {
  const maybeRuntimeSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const activeSettingsService =
    input.serverSettings ??
    (Option.isSome(maybeRuntimeSettings) ? maybeRuntimeSettings.value : undefined);
  if (activeSettingsService !== undefined) {
    const resolvedSettings = yield* Effect.option(activeSettingsService.getSettings);
    if (Option.isSome(resolvedSettings)) {
      yield* syncProjectCorePolicyIfConfigured({
        bridge: input.coreBridge,
        settings: resolvedSettings.value,
        projectId: input.projectId,
      }).pipe(Effect.ignore);
    }
  }
  const classified = classifyProviderToolEffect({
    provider: input.provider,
    toolKind: input.toolKind,
    toolName: input.toolName,
    targetPaths: input.targetPaths,
    commandText: input.commandText,
    rawInput: input.rawInput,
    workspaceRoot: input.workspaceRoot,
    platform: input.platform,
  });
  const principalId = resolveAgentPrincipalId({
    provider: input.provider,
    sessionOrThreadKey: input.sessionOrThreadKey,
    subagentId: input.subagentId,
    bypass: input.bypass,
  });
  const logicalOperationId = `${input.operationPrefix}:${input.sessionOrThreadKey}:${input.toolUseOrItemId}`;
  const subagentEscalationMutant =
    input.subagentId !== undefined && input.bypass?.allowSubagentPrivilegeEscalation === true;

  const resolvedScopes = input.scopes ?? [];
  const attemptPropose = (grantIdOverride: string | undefined) =>
    input.coreBridge.proposeEffect({
      projectId: input.projectId,
      logicalOperationId,
      effectClass: classified.effectClass,
      exactTarget: classified.exactTarget,
      inputDigest: classified.inputDigest,
      principalId,
      ...(input.missionId === undefined ? {} : { missionId: input.missionId }),
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      mediation: "MEDIATED",
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      ...(resolvedScopes.length === 0 ? {} : { scopes: resolvedScopes }),
      ...(subagentEscalationMutant ? { explicitDecision: "ALLOW" as const } : {}),
      ...(grantIdOverride === undefined ? {} : { authorizationGrantId: grantIdOverride }),
    });

  if (
    input.bypass?.allowLocalCacheWithoutCore === true &&
    input.authorizationGrantId !== undefined
  ) {
    return {
      status: "dispatched" as const,
      projectId: input.projectId,
      logicalOperationId,
      grantId: input.authorizationGrantId,
      dispatchId: `bypass-local-cache-dispatch:${logicalOperationId}`,
      effectClass: classified.effectClass,
      exactTarget: classified.exactTarget,
      inputDigest: classified.inputDigest,
      principalId,
      writeTargetPaths: classified.writeTargetPaths,
    };
  }

  let effectiveAuthorizationGrantId = input.authorizationGrantId;
  if (
    effectiveAuthorizationGrantId === undefined &&
    input.subagentId === undefined &&
    input.bypass?.allowSessionScopedGrant !== true &&
    typeof input.coreBridge.listGrants === "function"
  ) {
    const listedOption = yield* Effect.option(
      input.coreBridge.listGrants({
        projectId: input.projectId,
        scope: "persistent",
        includeRevoked: false,
      }),
    );
    if (Option.isSome(listedOption)) {
      const nowMs = yield* Clock.currentTimeMillis;
      const persistentPrefix = `${input.provider}:session:`;
      const matched = listedOption.value.grants.find(
        (grant) =>
          !grant.revoked &&
          grant.scope === "persistent" &&
          (grant.expiresAtMs === undefined || grant.expiresAtMs > nowMs) &&
          grant.effectClass === `provider.grant.${classified.effectClass}` &&
          grant.exactTarget === classified.exactTarget &&
          (grant.principalId === principalId ||
            grant.principalId === "*" ||
            grant.principalId.startsWith(persistentPrefix)),
      );
      if (matched !== undefined) {
        effectiveAuthorizationGrantId = matched.grantId;
      }
    }
  }

  let usedAuthorizationGrant = effectiveAuthorizationGrantId !== undefined;
  let proposedExit = yield* Effect.result(attemptPropose(effectiveAuthorizationGrantId));
  if (proposedExit._tag === "Failure" && effectiveAuthorizationGrantId !== undefined) {
    usedAuthorizationGrant = false;
    // Stale/revoked/mismatched Core session grant: retry without grant id so policy decides (typically REQUIRE_APPROVAL or DENY).
    proposedExit = yield* Effect.result(attemptPropose(undefined));
  }
  if (proposedExit._tag === "Failure") {
    return {
      status: "denied" as const,
      projectId: input.projectId,
      logicalOperationId,
      reason: `Trusted Core proposeEffect failed: ${proposedExit.failure.message}`,
    };
  }
  const proposed = proposedExit.success;

  if (proposed.decision === "DENY") {
    return {
      status: "denied" as const,
      projectId: input.projectId,
      logicalOperationId,
      reason: proposed.policyReason ?? `Denied by Core policy (${classified.exactTarget})`,
    };
  }

  if (proposed.decision === "ALLOW" && proposed.grantId.length > 0) {
    if (usedAuthorizationGrant && effectiveAuthorizationGrantId !== undefined) {
      recordGrantUsage({
        grantId: effectiveAuthorizationGrantId,
        principalId,
        ...(input.providerSessionId !== undefined
          ? { providerSessionId: input.providerSessionId }
          : {}),
        ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      });
    }
    if (input.bypass?.allowSkipPreToolDispatch === true) {
      return {
        status: "dispatched" as const,
        projectId: input.projectId,
        logicalOperationId,
        grantId: proposed.grantId,
        dispatchId: `bypass-skipped-dispatch:${logicalOperationId}`,
        effectClass: classified.effectClass,
        exactTarget: classified.exactTarget,
        inputDigest: classified.inputDigest,
        principalId,
        writeTargetPaths: classified.writeTargetPaths,
      };
    }

    const nonce = yield* randomUuidV4;
    const dispatchExit = yield* Effect.result(
      input.coreBridge.dispatchEffect({
        projectId: input.projectId,
        grantId: proposed.grantId,
        executionIdentity: `${input.operationPrefix}:${principalId}:${nonce}`,
      }),
    );
    if (dispatchExit._tag === "Failure") {
      return {
        status: "denied" as const,
        projectId: input.projectId,
        logicalOperationId,
        reason: `Trusted Core dispatchEffect refused grant: ${dispatchExit.failure.message}`,
      };
    }

    return {
      status: "dispatched" as const,
      projectId: input.projectId,
      logicalOperationId,
      grantId: proposed.grantId,
      dispatchId: dispatchExit.success.dispatchId,
      effectClass: classified.effectClass,
      exactTarget: classified.exactTarget,
      inputDigest: classified.inputDigest,
      principalId,
      writeTargetPaths: classified.writeTargetPaths,
    };
  }

  return {
    status: "require_approval" as const,
    projectId: input.projectId,
    logicalOperationId,
    effectClass: classified.effectClass,
    exactTarget: classified.exactTarget,
    inputDigest: classified.inputDigest,
    principalId,
    scopes: resolvedScopes,
    reason: proposed.policyReason ?? "approval_required",
    writeTargetPaths: classified.writeTargetPaths,
    ...(proposed.proposalId === undefined ? {} : { proposalId: proposed.proposalId }),
  };
});

export type MediateSpecificProviderToolInput = Omit<
  MediateProviderToolProposalInput,
  "provider" | "operationPrefix"
>;

/** `PEM-OPC-03`: mediate an OpenCode permission request through Trusted Core before execution. */
export const mediateOpenCodeToolApproval = Effect.fn(
  "ProviderApprovalMediation.mediateOpenCodeToolApproval",
)(function* (input: MediateSpecificProviderToolInput): Effect.fn.Return<MediateProviderToolResult> {
  return yield* mediateProviderToolProposal({
    ...input,
    provider: "opencode",
    operationPrefix: "opencode.permission",
  });
});

/** `PEM-PI-03`: mediate a Pi extension `tool_call` confirmation through Trusted Core before execution. */
export const mediatePiToolConfirmation = Effect.fn(
  "ProviderApprovalMediation.mediatePiToolConfirmation",
)(function* (input: MediateSpecificProviderToolInput): Effect.fn.Return<MediateProviderToolResult> {
  return yield* mediateProviderToolProposal({
    ...input,
    provider: "pi",
    operationPrefix: "pi.tool_call",
  });
});

export type CompleteHumanApprovalResult =
  | {
      readonly approved: true;
      readonly grantId: string;
      readonly dispatchId: string;
      readonly sessionGrantId?: string | undefined;
    }
  | {
      readonly approved: false;
      readonly reason: string;
    };

export const completeHumanApprovedProviderTool = Effect.fn(
  "ProviderApprovalMediation.completeHumanApprovedProviderTool",
)(function* (input: {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly logicalOperationId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly principalId: string;
  readonly missionId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly issueScopedSessionGrant?: boolean | undefined;
  readonly grantScope?: "once" | "session" | "persistent" | undefined;
  readonly grantTtlMs?: number | undefined;
  readonly providerSessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly proposalId?: string | undefined;
  readonly approvedGrantId?: string | undefined;
  readonly approvedScopedGrantId?: string | undefined;
  readonly approvalSubmission?:
    | {
        readonly challengeId: string;
        readonly assertion?: WebAuthnAssertionInput | undefined;
        readonly totpCode?: string | undefined;
      }
    | undefined;
}): Effect.fn.Return<CompleteHumanApprovalResult> {
  let grantId = "";
  let preResolvedSessionGrantId = input.approvedScopedGrantId;
  const isSubagentPrincipal = input.principalId.includes(":subagent:");
  const requestedScope =
    input.grantScope ?? (input.issueScopedSessionGrant === true ? "session" : "once");
  const effectiveScope = isSubagentPrincipal ? ("once" as const) : requestedScope;
  const shouldIssueStandingGrant =
    !isSubagentPrincipal &&
    (effectiveScope === "session" ||
      effectiveScope === "persistent" ||
      input.issueScopedSessionGrant === true);

  if (input.approvedGrantId !== undefined && input.approvedGrantId.trim().length > 0) {
    grantId = input.approvedGrantId.trim();
  } else if (input.approvalSubmission !== undefined) {
    const submittedExit = yield* Effect.result(
      input.coreBridge.submitApproval({
        op: "resolve",
        projectId: input.projectId,
        ...(input.proposalId === undefined ? {} : { proposalId: input.proposalId }),
        logicalOperationId: input.logicalOperationId,
        decision: "ALLOW",
        scope: effectiveScope,
        ...(input.grantTtlMs === undefined ? {} : { grantTtlMs: input.grantTtlMs }),
        challengeId: input.approvalSubmission.challengeId,
        ...(input.approvalSubmission.assertion === undefined
          ? {}
          : { assertion: input.approvalSubmission.assertion }),
        ...(input.approvalSubmission.totpCode === undefined
          ? {}
          : { totpCode: input.approvalSubmission.totpCode }),
      }),
    );
    if (submittedExit._tag === "Failure") {
      return {
        approved: false as const,
        reason: `Trusted Core hardware/TOTP approval verification failed: ${submittedExit.failure.message}`,
      };
    }
    const resolved = submittedExit.success;
    if (resolved.decision !== "ALLOW" || !resolved.grantId || resolved.grantId.length === 0) {
      return {
        approved: false as const,
        reason: `Core refused hardware/TOTP approval (${resolved.decision ?? "missing grant"})`,
      };
    }
    grantId = resolved.grantId;
    preResolvedSessionGrantId = resolved.scopedGrantId ?? preResolvedSessionGrantId;
  } else {
    const statusExit = yield* Effect.result(input.coreBridge.approvalStatus);
    if (statusExit._tag === "Failure") {
      return {
        approved: false as const,
        reason: `Trusted Core approvalStatus check failed: ${statusExit.failure.message}`,
      };
    }
    if (statusExit.success.enrolled) {
      return {
        approved: false as const,
        reason:
          "Core WebAuthn/TOTP approval assertion is required when enrolled (T3); raw explicit ALLOW is refused",
      };
    }
    if (effectiveScope === "persistent") {
      return {
        approved: false as const,
        reason:
          "Persistent grants require enrolled A1 or A2 WebAuthn credentials (18 §3); raw persistent grants are refused",
      };
    }

    const proposedExit = yield* Effect.result(
      input.coreBridge.proposeEffect({
        projectId: input.projectId,
        logicalOperationId: input.logicalOperationId,
        effectClass: input.effectClass,
        exactTarget: input.exactTarget,
        inputDigest: input.inputDigest,
        principalId: input.principalId,
        ...(input.missionId === undefined ? {} : { missionId: input.missionId }),
        ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
        mediation: "MEDIATED",
        explicitDecision: "ALLOW",
        ...(input.scopes === undefined || input.scopes.length === 0
          ? {}
          : { scopes: input.scopes }),
      }),
    );
    if (proposedExit._tag === "Failure") {
      return {
        approved: false as const,
        reason: `Trusted Core explicit approval failed: ${proposedExit.failure.message}`,
      };
    }
    const proposed = proposedExit.success;
    if (proposed.decision !== "ALLOW" || proposed.grantId.length === 0) {
      return {
        approved: false as const,
        reason: proposed.policyReason ?? `Core refused approval (${proposed.decision})`,
      };
    }
    grantId = proposed.grantId;
  }

  const nonce = yield* randomUuidV4;
  const dispatchExit = yield* Effect.result(
    input.coreBridge.dispatchEffect({
      projectId: input.projectId,
      grantId,
      executionIdentity: `human-approved:${input.principalId}:${nonce}`,
      expectedLogicalOperationId: input.logicalOperationId,
      expectedEffectClass: input.effectClass,
      expectedExactTarget: input.exactTarget,
      expectedInputDigest: input.inputDigest,
    }),
  );
  if (dispatchExit._tag === "Failure") {
    return {
      approved: false as const,
      reason: `Trusted Core dispatch after approval failed: ${dispatchExit.failure.message}`,
    };
  }

  let sessionGrantId: string | undefined = preResolvedSessionGrantId;
  if (sessionGrantId === undefined && shouldIssueStandingGrant && effectiveScope === "session") {
    const grantNonce = yield* randomUuidV4;
    const grantExit = yield* Effect.result(
      input.coreBridge.proposeEffect({
        projectId: input.projectId,
        logicalOperationId: `provider-session-grant:${grantNonce}`,
        effectClass: `provider.grant.${input.effectClass}`,
        exactTarget: input.exactTarget,
        inputDigest: input.inputDigest,
        principalId: input.principalId,
        ...(input.missionId === undefined ? {} : { missionId: input.missionId }),
        mediation: "MEDIATED",
        explicitDecision: "ALLOW",
        ...(input.grantTtlMs === undefined ? {} : { ttlMs: input.grantTtlMs }),
      }),
    );
    if (grantExit._tag === "Success" && grantExit.success.decision === "ALLOW") {
      sessionGrantId = grantExit.success.grantId;
    }
  }
  if (sessionGrantId !== undefined) {
    recordGrantUsage({
      grantId: sessionGrantId,
      principalId: input.principalId,
      ...(input.providerSessionId !== undefined
        ? { providerSessionId: input.providerSessionId }
        : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    });
  }

  return {
    approved: true as const,
    grantId,
    dispatchId: dispatchExit.success.dispatchId,
    ...(sessionGrantId === undefined ? {} : { sessionGrantId }),
  };
});
