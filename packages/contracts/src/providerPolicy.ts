import {
  ChatImageAttachment,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;

export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;

export const SelectableRuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
]);
export type SelectableRuntimeMode = typeof SelectableRuntimeMode.Type;

export const DEFAULT_RUNTIME_MODE: SelectableRuntimeMode = "approval-required";

export const clampSelectableRuntimeMode = (mode: RuntimeMode): SelectableRuntimeMode =>
  mode === "full-access" ? DEFAULT_RUNTIME_MODE : mode;

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** Whether `mode` grants the agent more than `ceiling`; no ceiling allows every mode. */
export const isRuntimeModeAbove = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): boolean =>
  ceiling !== undefined && RUNTIME_MODE_RANK[mode] > RUNTIME_MODE_RANK[ceiling];

export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";

export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;

export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;

// Why an approval reached the user although the thread runs with full access:
// the user's own ask rule, or a check the provider enforces even when bypassed.
export const ProviderApprovalFullAccessOverride = Schema.Literals(["ask_rule", "provider_check"]);
export type ProviderApprovalFullAccessOverride = typeof ProviderApprovalFullAccessOverride.Type;

export const ProviderApprovalOption = Schema.Struct({
  decision: ProviderApprovalDecision,
  label: TrimmedNonEmptyString,
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderApprovalOption = typeof ProviderApprovalOption.Type;

export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

export const UserInputAttachments = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Union([ChatImageAttachment, ChatFileAttachment])).pipe(
    Schema.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
);
export type UserInputAttachments = typeof UserInputAttachments.Type;

export const UserInputAttachmentAnswerPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  questionTextById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: UserInputAttachments,
});
export type UserInputAttachmentAnswerPayload = typeof UserInputAttachmentAnswerPayload.Type;

export const CorePermissionMode = Schema.Literals(["manual", "auto", "skip"]);
export type CorePermissionMode = typeof CorePermissionMode.Type;
export const DEFAULT_CORE_PERMISSION_MODE: CorePermissionMode = "manual";

export const corePermissionModeFloorRuntimeMode = (
  mode: CorePermissionMode,
): SelectableRuntimeMode => {
  switch (mode) {
    case "manual":
      return "approval-required";
    case "auto":
      return "auto-accept-edits";
    case "skip":
      return "auto";
  }
};

export const isCorePermissionModeAbove = (
  mode: CorePermissionMode,
  ceiling: RuntimeMode | undefined,
): boolean => {
  if (ceiling === undefined || ceiling === "full-access" || ceiling === "auto") {
    return false;
  }
  if (ceiling === "auto-accept-edits") {
    return mode === "skip";
  }
  return mode !== "manual";
};

export const clampCorePermissionModeToCeiling = (
  mode: CorePermissionMode,
  ceiling: RuntimeMode | undefined,
): CorePermissionMode => {
  if (!isCorePermissionModeAbove(mode, ceiling)) {
    return mode;
  }
  return ceiling === "auto-accept-edits" ? "auto" : "manual";
};

export const PermissionToolRuleEffect = Schema.Literals(["allow", "ask", "blocked"]);
export type PermissionToolRuleEffect = typeof PermissionToolRuleEffect.Type;

export const PermissionToolId = Schema.Literals([
  "file_read",
  "file_write",
  "shell_command",
  "git_push",
  "git_destructive",
  "pull_request",
  "mcp_tool",
  "web_fetch",
  "custom",
]);
export type PermissionToolId = typeof PermissionToolId.Type;

export const PermissionToolRule = Schema.Struct({
  id: TrimmedNonEmptyString,
  toolId: PermissionToolId,
  effectClassPrefix: TrimmedNonEmptyString,
  targetContains: Schema.optionalKey(TrimmedNonEmptyString),
  scope: Schema.optionalKey(TrimmedNonEmptyString),
  effect: PermissionToolRuleEffect,
});
export type PermissionToolRule = typeof PermissionToolRule.Type;

export interface CorePolicyRuleWireItem {
  readonly id: string;
  readonly effect_class_prefix: string;
  readonly target_contains?: string;
  readonly scope?: string;
  readonly effect: PermissionToolRuleEffect;
}

export interface BuiltinPermissionToolPattern {
  readonly effectClassPrefix: string;
  readonly targetContains?: string | undefined;
  readonly scope?: string | undefined;
}

export interface BuiltinPermissionToolSpec {
  readonly toolId: Exclude<PermissionToolId, "custom">;
  readonly label: string;
  readonly description: string;
  readonly patterns: ReadonlyArray<BuiltinPermissionToolPattern>;
}

export const BUILTIN_PERMISSION_TOOLS: ReadonlyArray<BuiltinPermissionToolSpec> = [
  {
    toolId: "file_read",
    label: "File reads",
    description: "Workspace file reads, globbing, and search queries.",
    patterns: [
      { effectClassPrefix: "read." },
      { effectClassPrefix: "fs.read" },
      { effectClassPrefix: "acp.fs.read" },
    ],
  },
  {
    toolId: "file_write",
    label: "File edits & writes",
    description: "Creating, editing, or deleting files in the workspace.",
    patterns: [
      { effectClassPrefix: "fs.write" },
      { effectClassPrefix: "fs.edit" },
      { effectClassPrefix: "fs.delete" },
      { effectClassPrefix: "acp.fs.write" },
    ],
  },
  {
    toolId: "shell_command",
    label: "Shell commands",
    description: "Executing commands via Bash, Codex commandExecution, or ACP terminals.",
    patterns: [
      { effectClassPrefix: "process.spawn" },
      { effectClassPrefix: "terminal." },
      { effectClassPrefix: "acp.terminal." },
    ],
  },
  {
    toolId: "git_push",
    label: "Git push",
    description: "Pushing commits to remote repositories across Git VCS and shell commands.",
    patterns: [
      { effectClassPrefix: "git.push" },
      { effectClassPrefix: "process.spawn", targetContains: "git push" },
      { effectClassPrefix: "acp.terminal.", targetContains: "git push" },
    ],
  },
  {
    toolId: "git_destructive",
    label: "Destructive Git actions",
    description: "History rewrites, hard resets, and force-push operations.",
    patterns: [
      { effectClassPrefix: "git.reset" },
      { effectClassPrefix: "git.clean" },
      { effectClassPrefix: "git.ref.delete" },
      { effectClassPrefix: "git.branch.force_update" },
      { effectClassPrefix: "git.branch.delete" },
      { effectClassPrefix: "git.worktree.remove" },
      { effectClassPrefix: "git.pr.revert" },
      { effectClassPrefix: "git.", scope: "git_history_rewrite" },
      { effectClassPrefix: "process.spawn", targetContains: "git reset --hard" },
      { effectClassPrefix: "process.spawn", targetContains: "git clean -f" },
      { effectClassPrefix: "process.spawn", targetContains: "git push --force" },
      { effectClassPrefix: "process.spawn", targetContains: "git push -f" },
      { effectClassPrefix: "acp.terminal.", targetContains: "git reset --hard" },
      { effectClassPrefix: "acp.terminal.", targetContains: "git clean -f" },
      { effectClassPrefix: "acp.terminal.", targetContains: "git push --force" },
      { effectClassPrefix: "acp.terminal.", targetContains: "git push -f" },
    ],
  },
  {
    toolId: "pull_request",
    label: "Pull requests & external publishing",
    description: "Creating, merging, or updating pull requests.",
    patterns: [
      { effectClassPrefix: "git.pr." },
      { effectClassPrefix: "github." },
      { effectClassPrefix: "vcs.pr." },
      { effectClassPrefix: "process.spawn", targetContains: "gh pr " },
      { effectClassPrefix: "acp.terminal.", targetContains: "gh pr " },
    ],
  },
  {
    toolId: "mcp_tool",
    label: "MCP tools",
    description: "Invoking Model Context Protocol tools exposed by servers or plugins.",
    patterns: [{ effectClassPrefix: "mcp." }],
  },
  {
    toolId: "web_fetch",
    label: "Web fetch & search",
    description: "Fetching external web pages or running provider web search tools.",
    patterns: [{ effectClassPrefix: "net." }, { effectClassPrefix: "web." }],
  },
];

const BUILTIN_PERMISSION_TOOL_BY_ID = new Map(
  BUILTIN_PERMISSION_TOOLS.map((spec) => [spec.toolId, spec]),
);

export function compilePermissionToolRulesToCoreWire(
  rules: ReadonlyArray<PermissionToolRule>,
): Array<CorePolicyRuleWireItem> {
  const compiled: Array<CorePolicyRuleWireItem> = [];
  for (const rule of rules) {
    if (rule.toolId !== "custom" && rule.id === `builtin:${rule.toolId}`) {
      const spec = BUILTIN_PERMISSION_TOOL_BY_ID.get(rule.toolId);
      if (spec) {
        for (const [index, pattern] of spec.patterns.entries()) {
          compiled.push({
            id: `builtin:${rule.toolId}:${index}`,
            effect_class_prefix: pattern.effectClassPrefix,
            ...(pattern.targetContains !== undefined
              ? { target_contains: pattern.targetContains }
              : {}),
            ...(pattern.scope !== undefined ? { scope: pattern.scope } : {}),
            effect: rule.effect,
          });
        }
        continue;
      }
    }
    compiled.push({
      id: rule.id,
      effect_class_prefix: rule.effectClassPrefix,
      ...(rule.targetContains !== undefined ? { target_contains: rule.targetContains } : {}),
      ...(rule.scope !== undefined ? { scope: rule.scope } : {}),
      effect: rule.effect,
    });
  }
  return compiled;
}
