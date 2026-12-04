import {
  BUILTIN_PERMISSION_TOOLS,
  type CoreGrantSummary,
  type CorePermissionMode,
  isCorePermissionModeAbove,
  managedRuntimeModeCeilingMessage,
  type ManagedPolicySummary,
  type PermissionToolId,
  type PermissionToolRule,
  type PermissionToolRuleEffect,
  type RuntimeMode,
  type SelectableRuntimeMode,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@thehalfmoon/contracts";

export type BuiltinPermissionToolId = Exclude<PermissionToolId, "custom">;
export type PermissionRuleSelection = "default" | PermissionToolRuleEffect;

export interface CorePermissionModeOption {
  readonly mode: CorePermissionMode;
  readonly label: string;
  readonly description: string;
}

export const CORE_PERMISSION_MODE_OPTIONS: ReadonlyArray<CorePermissionModeOption> = [
  {
    mode: "manual",
    label: "Manual (Supervised)",
    description: "Prompts before file edits, shell commands, and external actions.",
  },
  {
    mode: "auto",
    label: "Auto (Workspace edits)",
    description:
      "Auto-allows workspace reads and file edits; prompts for shell commands and external actions.",
  },
  {
    mode: "skip",
    label: "Skip routine prompts (Core-mediated)",
    description:
      "Skips routine tool prompts while enforcing Blocked rules, Needs approval overrides, and mandatory critical-action gates.",
  },
];

export const PERMISSION_RULE_EFFECT_LABELS: Record<PermissionRuleSelection, string> = {
  default: "Mode default",
  allow: "Allow",
  ask: "Needs approval",
  blocked: "Blocked",
};

const BUILTIN_TOOL_MAP = new Map(BUILTIN_PERMISSION_TOOLS.map((spec) => [spec.toolId, spec]));

export function builtinRuleId(toolId: BuiltinPermissionToolId): string {
  return `builtin:${toolId}`;
}

export function resolveEffectiveCorePermissionMode(
  settings: Pick<ServerSettings, "corePermissionMode" | "defaultRuntimeMode">,
): CorePermissionMode {
  if (settings.defaultRuntimeMode === "approval-required") {
    return "manual";
  }
  if (settings.defaultRuntimeMode === "auto-accept-edits") {
    return settings.corePermissionMode === "manual" ? "manual" : "auto";
  }
  return settings.corePermissionMode === "skip" ? "skip" : "auto";
}

const CEILING_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

export function resolveStrictestMaxRuntimeMode(
  policies: ReadonlyArray<ManagedPolicySummary | undefined>,
): RuntimeMode | undefined {
  let strictest: RuntimeMode | undefined;
  for (const policy of policies) {
    const candidate = policy?.limits?.maxRuntimeMode;
    if (candidate === undefined) continue;
    if (strictest === undefined || CEILING_RANK[candidate] < CEILING_RANK[strictest]) {
      strictest = candidate;
    }
  }
  return strictest;
}

export function buildCorePermissionModePatch(
  mode: CorePermissionMode,
  maxRuntimeMode?: RuntimeMode,
): Pick<ServerSettingsPatch, "corePermissionMode" | "defaultRuntimeMode"> {
  let defaultRuntimeMode: SelectableRuntimeMode;
  switch (mode) {
    case "manual":
      defaultRuntimeMode = "approval-required";
      break;
    case "auto":
      defaultRuntimeMode = maxRuntimeMode === "auto-accept-edits" ? "auto-accept-edits" : "auto";
      break;
    case "skip":
      defaultRuntimeMode = "auto";
      break;
  }
  return {
    corePermissionMode: mode,
    defaultRuntimeMode,
  };
}

export function managedCorePermissionModeDenial(
  summary: ManagedPolicySummary | undefined,
  mode: CorePermissionMode,
): string | undefined {
  const ceiling = summary?.limits?.maxRuntimeMode;
  if (summary === undefined || ceiling === undefined) {
    return undefined;
  }
  return isCorePermissionModeAbove(mode, ceiling)
    ? managedRuntimeModeCeilingMessage(summary.organization, ceiling)
    : undefined;
}

export function getBuiltinToolRuleEffect(
  rules: ReadonlyArray<PermissionToolRule>,
  toolId: BuiltinPermissionToolId,
): PermissionRuleSelection {
  const id = builtinRuleId(toolId);
  const existing = rules.find((rule) => rule.id === id);
  return existing?.effect ?? "default";
}

export function setBuiltinToolRuleEffect(
  rules: ReadonlyArray<PermissionToolRule>,
  toolId: BuiltinPermissionToolId,
  selection: PermissionRuleSelection,
): Array<PermissionToolRule> {
  const id = builtinRuleId(toolId);
  const filtered = rules.filter((rule) => rule.id !== id);
  if (selection === "default") {
    return filtered;
  }
  const spec = BUILTIN_TOOL_MAP.get(toolId);
  const primaryPrefix = spec?.patterns[0]?.effectClassPrefix ?? toolId;
  const primaryPattern = spec?.patterns[0];
  const nextRule: PermissionToolRule = {
    id,
    toolId,
    effectClassPrefix: primaryPrefix,
    ...(primaryPattern?.targetContains !== undefined
      ? { targetContains: primaryPattern.targetContains }
      : {}),
    ...(primaryPattern?.scope !== undefined ? { scope: primaryPattern.scope } : {}),
    effect: selection,
  };
  return [...filtered, nextRule];
}

export function listCustomPermissionRules(
  rules: ReadonlyArray<PermissionToolRule>,
): Array<PermissionToolRule> {
  return rules.filter((rule) => rule.toolId === "custom" || !rule.id.startsWith("builtin:"));
}

export interface CustomPermissionRuleDraft {
  readonly effectClassPrefix: string;
  readonly targetContains?: string | undefined;
  readonly scope?: string | undefined;
  readonly effect: PermissionToolRuleEffect;
}

export function addCustomPermissionRule(
  rules: ReadonlyArray<PermissionToolRule>,
  draft: CustomPermissionRuleDraft,
):
  | {
      readonly ok: true;
      readonly rules: Array<PermissionToolRule>;
      readonly added: PermissionToolRule;
    }
  | { readonly ok: false; readonly error: string } {
  const prefix = draft.effectClassPrefix.trim();
  if (prefix.length === 0) {
    return {
      ok: false,
      error: "Effect class prefix is required (e.g. `process.spawn` or `mcp.`).",
    };
  }
  const targetContains = draft.targetContains?.trim();
  const scope = draft.scope?.trim();
  const slug =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "rule";
  const existingIds = new Set(rules.map((rule) => rule.id));
  let counter = 1;
  let candidateId = `custom:${slug}:${counter}`;
  while (existingIds.has(candidateId)) {
    counter += 1;
    candidateId = `custom:${slug}:${counter}`;
  }

  const added: PermissionToolRule = {
    id: candidateId,
    toolId: "custom",
    effectClassPrefix: prefix,
    ...(targetContains && targetContains.length > 0 ? { targetContains } : {}),
    ...(scope && scope.length > 0 ? { scope } : {}),
    effect: draft.effect,
  };
  return {
    ok: true,
    rules: [...rules, added],
    added,
  };
}

export function removePermissionRule(
  rules: ReadonlyArray<PermissionToolRule>,
  ruleId: string,
): Array<PermissionToolRule> {
  return rules.filter((rule) => rule.id !== ruleId);
}

export function formatPersistentGrantDetails(
  grant: CoreGrantSummary,
  nowMs = Date.now(),
): {
  readonly title: string;
  readonly subtitle: string;
} {
  const effectLabel = grant.effectClass.startsWith("provider.grant.")
    ? grant.effectClass.slice("provider.grant.".length)
    : grant.effectClass;
  const expiryText =
    grant.expiresAtMs === undefined
      ? "No expiry"
      : grant.expiresAtMs <= nowMs
        ? "Expired"
        : `Expires ${new Date(grant.expiresAtMs).toISOString()}`;
  const parts = [
    `Level ${grant.approvalLevel ?? "A2"}`,
    grant.principalId,
    expiryText,
    `Uses ${grant.dispatchedCount + grant.consumedChildCount}`,
  ];
  return {
    title: `${effectLabel}: ${grant.exactTarget}`,
    subtitle: parts.join(" · "),
  };
}
