import {
  BUILTIN_PERMISSION_TOOLS,
  clampCorePermissionModeToCeiling,
  compilePermissionToolRulesToCoreWire,
  DEFAULT_SERVER_SETTINGS,
  isCorePermissionModeAbove,
  type ManagedPolicySummary,
} from "@thehalfmoon/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addCustomPermissionRule,
  buildCorePermissionModePatch,
  CORE_PERMISSION_MODE_OPTIONS,
  formatPersistentGrantDetails,
  getBuiltinToolRuleEffect,
  listCustomPermissionRules,
  managedCorePermissionModeDenial,
  removePermissionRule,
  resolveEffectiveCorePermissionMode,
  resolveStrictestMaxRuntimeMode,
  setBuiltinToolRuleEffect,
} from "./PermissionSettingsSection.logic";

describe("PermissionSettingsSection logic", () => {
  it("exposes only manual, auto, and skip modes (never full-access)", () => {
    expect(CORE_PERMISSION_MODE_OPTIONS.map((option) => option.mode)).toEqual([
      "manual",
      "auto",
      "skip",
    ]);
    expect(buildCorePermissionModePatch("manual")).toEqual({
      corePermissionMode: "manual",
      defaultRuntimeMode: "approval-required",
    });
    expect(buildCorePermissionModePatch("auto")).toEqual({
      corePermissionMode: "auto",
      defaultRuntimeMode: "auto",
    });
    expect(buildCorePermissionModePatch("auto", "auto-accept-edits")).toEqual({
      corePermissionMode: "auto",
      defaultRuntimeMode: "auto-accept-edits",
    });
    expect(buildCorePermissionModePatch("skip")).toEqual({
      corePermissionMode: "skip",
      defaultRuntimeMode: "auto",
    });
  });

  it("derives effective Core permission mode cleanly across legacy and Core settings", () => {
    expect(resolveEffectiveCorePermissionMode(DEFAULT_SERVER_SETTINGS)).toBe("manual");
    expect(
      resolveEffectiveCorePermissionMode({
        corePermissionMode: "manual",
        defaultRuntimeMode: "auto",
      }),
    ).toBe("auto");
    expect(
      resolveEffectiveCorePermissionMode({
        corePermissionMode: "skip",
        defaultRuntimeMode: "auto",
      }),
    ).toBe("skip");
    expect(
      resolveEffectiveCorePermissionMode({
        corePermissionMode: "skip",
        defaultRuntimeMode: "approval-required",
      }),
    ).toBe("manual");
    expect(
      resolveEffectiveCorePermissionMode({
        corePermissionMode: "skip",
        defaultRuntimeMode: "auto-accept-edits",
      }),
    ).toBe("auto");
  });

  it("transitions all 8 built-in tool rules cleanly and expands multi-surface Core wire rules", () => {
    expect(BUILTIN_PERMISSION_TOOLS).toHaveLength(8);
    let rules = DEFAULT_SERVER_SETTINGS.permissionToolRules;

    for (const spec of BUILTIN_PERMISSION_TOOLS) {
      expect(getBuiltinToolRuleEffect(rules, spec.toolId)).toBe("default");
      rules = setBuiltinToolRuleEffect(rules, spec.toolId, "blocked");
      expect(getBuiltinToolRuleEffect(rules, spec.toolId)).toBe("blocked");
      rules = setBuiltinToolRuleEffect(rules, spec.toolId, "ask");
      expect(getBuiltinToolRuleEffect(rules, spec.toolId)).toBe("ask");
      rules = setBuiltinToolRuleEffect(rules, spec.toolId, "allow");
      expect(getBuiltinToolRuleEffect(rules, spec.toolId)).toBe("allow");
      rules = setBuiltinToolRuleEffect(rules, spec.toolId, "default");
      expect(getBuiltinToolRuleEffect(rules, spec.toolId)).toBe("default");
    }

    const withGitPushAsk = setBuiltinToolRuleEffect([], "git_push", "ask");
    const wireRules = compilePermissionToolRulesToCoreWire(withGitPushAsk);
    expect(wireRules).toEqual([
      { id: "builtin:git_push:0", effect_class_prefix: "git.push", effect: "ask" },
      {
        id: "builtin:git_push:1",
        effect_class_prefix: "process.spawn",
        target_contains: "git push",
        effect: "ask",
      },
      {
        id: "builtin:git_push:2",
        effect_class_prefix: "acp.terminal.",
        target_contains: "git push",
        effect: "ask",
      },
    ]);

    const expandedToolsWire = compilePermissionToolRulesToCoreWire([
      ...setBuiltinToolRuleEffect([], "pull_request", "blocked"),
      ...setBuiltinToolRuleEffect([], "file_write", "ask"),
      ...setBuiltinToolRuleEffect([], "git_destructive", "blocked"),
    ]);
    expect(expandedToolsWire).toEqual(
      expect.arrayContaining([
        { id: "builtin:pull_request:0", effect_class_prefix: "git.pr.", effect: "blocked" },
        { id: "builtin:pull_request:1", effect_class_prefix: "github.", effect: "blocked" },
        { id: "builtin:pull_request:2", effect_class_prefix: "vcs.pr.", effect: "blocked" },
        {
          id: "builtin:pull_request:3",
          effect_class_prefix: "process.spawn",
          target_contains: "gh pr ",
          effect: "blocked",
        },
        {
          id: "builtin:pull_request:4",
          effect_class_prefix: "acp.terminal.",
          target_contains: "gh pr ",
          effect: "blocked",
        },
        { id: "builtin:file_write:2", effect_class_prefix: "fs.delete", effect: "ask" },
        { id: "builtin:git_destructive:0", effect_class_prefix: "git.reset", effect: "blocked" },
        { id: "builtin:git_destructive:1", effect_class_prefix: "git.clean", effect: "blocked" },
        {
          id: "builtin:git_destructive:2",
          effect_class_prefix: "git.ref.delete",
          effect: "blocked",
        },
        {
          id: "builtin:git_destructive:3",
          effect_class_prefix: "git.branch.force_update",
          effect: "blocked",
        },
        {
          id: "builtin:git_destructive:4",
          effect_class_prefix: "git.branch.delete",
          effect: "blocked",
        },
        {
          id: "builtin:git_destructive:5",
          effect_class_prefix: "git.worktree.remove",
          effect: "blocked",
        },
        {
          id: "builtin:git_destructive:6",
          effect_class_prefix: "git.pr.revert",
          effect: "blocked",
        },
        {
          id: "builtin:git_destructive:12",
          effect_class_prefix: "acp.terminal.",
          target_contains: "git reset --hard",
          effect: "blocked",
        },
      ]),
    );
  });

  it("validates, creates unique IDs, lists, and removes custom rules", () => {
    const invalid = addCustomPermissionRule([], {
      effectClassPrefix: "   ",
      effect: "blocked",
    });
    expect(invalid.ok).toBe(false);

    const first = addCustomPermissionRule([], {
      effectClassPrefix: "process.spawn",
      targetContains: "rm -rf",
      effect: "blocked",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = addCustomPermissionRule(first.rules, {
      effectClassPrefix: "process.spawn",
      targetContains: "curl ",
      scope: "network_egress",
      effect: "ask",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(first.added.id).not.toBe(second.added.id);
    expect(listCustomPermissionRules(second.rules)).toHaveLength(2);
    expect(compilePermissionToolRulesToCoreWire(second.rules)).toEqual([
      {
        id: first.added.id,
        effect_class_prefix: "process.spawn",
        target_contains: "rm -rf",
        effect: "blocked",
      },
      {
        id: second.added.id,
        effect_class_prefix: "process.spawn",
        target_contains: "curl",
        scope: "network_egress",
        effect: "ask",
      },
    ]);

    const remaining = removePermissionRule(second.rules, first.added.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe(second.added.id);
  });

  it("enforces managed maxRuntimeMode ceilings without blocking mediated skip under auto", () => {
    expect(isCorePermissionModeAbove("skip", "auto")).toBe(false);
    expect(isCorePermissionModeAbove("skip", "auto-accept-edits")).toBe(true);
    expect(clampCorePermissionModeToCeiling("skip", "auto-accept-edits")).toBe("auto");
    expect(clampCorePermissionModeToCeiling("auto", "approval-required")).toBe("manual");

    const autoAcceptCeilingPolicy: ManagedPolicySummary = {
      organization: "Halfmoon",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto-accept-edits" },
    };
    expect(managedCorePermissionModeDenial(autoAcceptCeilingPolicy, "manual")).toBeUndefined();
    expect(managedCorePermissionModeDenial(autoAcceptCeilingPolicy, "auto")).toBeUndefined();
    expect(managedCorePermissionModeDenial(autoAcceptCeilingPolicy, "skip")).toContain("Halfmoon");

    const autoCeilingPolicy: ManagedPolicySummary = {
      organization: "Halfmoon",
      lockedSettings: [],
      limits: { maxRuntimeMode: "auto" },
    };
    expect(managedCorePermissionModeDenial(autoCeilingPolicy, "skip")).toBeUndefined();

    expect(
      resolveStrictestMaxRuntimeMode([undefined, autoCeilingPolicy, autoAcceptCeilingPolicy]),
    ).toBe("auto-accept-edits");
    expect(resolveStrictestMaxRuntimeMode([undefined, autoCeilingPolicy])).toBe("auto");
  });

  it("formats standing persistent grant summaries cleanly", () => {
    const formatted = formatPersistentGrantDetails(
      {
        grantId: "grant-pers-1",
        logicalOperationId: "op-pers-1",
        projectId: "proj-1",
        effectClass: "provider.grant.shell.exec",
        exactTarget: "cargo test",
        principalId: "claude:session:s1",
        missionId: "m1",
        scope: "persistent",
        approvalLevel: "A2",
        fencingEpoch: 2,
        expiresAtMs: 2_000_000,
        dispatchedCount: 1,
        consumedChildCount: 2,
        revoked: false,
        createdSeq: 12,
      },
      1_000_000,
    );
    expect(formatted.title).toBe("shell.exec: cargo test");
    expect(formatted.subtitle).toContain("Level A2");
    expect(formatted.subtitle).toContain("claude:session:s1");
    expect(formatted.subtitle).toContain("Uses 3");
    expect(formatted.subtitle).not.toContain("—");
  });
});
