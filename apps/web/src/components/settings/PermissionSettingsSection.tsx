import {
  BUILTIN_PERMISSION_TOOLS,
  type CoreGrantSummary,
  type CorePermissionMode,
  DEFAULT_CORE_PERMISSION_MODE,
  isManagedSettingPath,
  type PermissionToolRuleEffect,
} from "@thehalfmoon/contracts";
import { LockIcon, PenLineIcon, PlusIcon, SparklesIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { firstManagedDenial } from "../../state/managedPolicy";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { revokePersistentCoreGrant, usePersistentCoreGrants } from "./coreGrantsClient";
import {
  addCustomPermissionRule,
  CORE_PERMISSION_MODE_OPTIONS,
  formatPersistentGrantDetails,
  getBuiltinToolRuleEffect,
  listCustomPermissionRules,
  managedCorePermissionModeDenial,
  PERMISSION_RULE_EFFECT_LABELS,
  removePermissionRule,
  resolveEffectiveCorePermissionMode,
  resolveStrictestMaxRuntimeMode,
  setBuiltinToolRuleEffect,
  buildCorePermissionModePatch,
  type PermissionRuleSelection,
} from "./PermissionSettingsSection.logic";
import { searchableSetting } from "./settingsSearch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const MODE_ICON = {
  manual: LockIcon,
  auto: PenLineIcon,
  skip: SparklesIcon,
} as const;

const RULE_SELECTION_OPTIONS: ReadonlyArray<PermissionRuleSelection> = [
  "default",
  "allow",
  "ask",
  "blocked",
];

const CUSTOM_RULE_EFFECT_OPTIONS: ReadonlyArray<PermissionToolRuleEffect> = [
  "allow",
  "ask",
  "blocked",
];

function isCorePermissionMode(value: string | null): value is CorePermissionMode {
  return value === "manual" || value === "auto" || value === "skip";
}

function isRuleSelection(value: string | null): value is PermissionRuleSelection {
  return value === "default" || value === "allow" || value === "ask" || value === "blocked";
}

function isCustomRuleEffect(value: string | null): value is PermissionToolRuleEffect {
  return value === "allow" || value === "ask" || value === "blocked";
}

export function PermissionSettingsSection() {
  const { scope, connectedEnvironments } = useSettingsScope();
  const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedMode = useScopedSettingsMixed(["corePermissionMode", "defaultRuntimeMode"]);
  const mixedRules = useScopedSettingsMixed(["permissionToolRules"]);

  const [effectClassPrefix, setEffectClassPrefix] = useState("");
  const [targetContains, setTargetContains] = useState("");
  const [scopeFilter, setScopeFilter] = useState("");
  const [customEffect, setCustomEffect] = useState<PermissionToolRuleEffect>("ask");
  const [customError, setCustomError] = useState<string | null>(null);
  const { grants: persistentGrants, loadError } = usePersistentCoreGrants();
  const [revokingGrantId, setRevokingGrantId] = useState<string | null>(null);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  const displayedError = grantsError ?? loadError;

  const effectiveMode = resolveEffectiveCorePermissionMode(settings);
  const currentModeOption =
    CORE_PERMISSION_MODE_OPTIONS.find((option) => option.mode === effectiveMode) ??
    CORE_PERMISSION_MODE_OPTIONS[0]!;
  const ModeIcon = MODE_ICON[effectiveMode];
  const customRules = listCustomPermissionRules(settings.permissionToolRules);

  const managedPolicies = connectedEnvironments.map(
    (environment) => environment.serverConfig?.managedPolicy,
  );
  const activeMaxCeiling = resolveStrictestMaxRuntimeMode(managedPolicies);
  const isRulesLocked = managedPolicies.some((policy) =>
    isManagedSettingPath(policy, "permissionToolRules"),
  );

  const handleAddCustomRule = () => {
    const result = addCustomPermissionRule(settings.permissionToolRules, {
      effectClassPrefix,
      targetContains,
      scope: scopeFilter,
      effect: customEffect,
    });
    if (!result.ok) {
      setCustomError(result.error);
      return;
    }
    setCustomError(null);
    updateSettings({ permissionToolRules: result.rules });
    setEffectClassPrefix("");
    setTargetContains("");
    setScopeFilter("");
  };

  const handleRevokePersistentGrant = async (grant: CoreGrantSummary) => {
    setRevokingGrantId(grant.grantId);
    setGrantsError(null);
    try {
      await revokePersistentCoreGrant({
        projectId: grant.projectId,
        grantId: grant.grantId,
        reason: "settings_revoke",
      });
    } catch (error) {
      setGrantsError(error instanceof Error ? error.message : "Failed to revoke persistent grant.");
    } finally {
      setRevokingGrantId(null);
    }
  };

  return (
    <SettingsSection id="permission-policy" title="Permission policy">
      <SettingsRow
        serverScoped
        settingKeys={["corePermissionMode", "defaultRuntimeMode"]}
        mixed={mixedMode}
        {...searchableSetting("permission-policy")}
        description={
          isProjectScope
            ? "Trusted Core permission mode for this project. Unattended full-access bypass stays disabled; Blocked rules and mandatory critical gates always apply."
            : "Default Trusted Core permission mode across projects. Blocked rules, Needs approval overrides, and mandatory critical gates remain enforced even in Skip mode."
        }
        resetAction={
          effectiveMode !== DEFAULT_CORE_PERMISSION_MODE ? (
            <SettingResetButton
              label="permission mode"
              onClick={() => updateSettings(buildCorePermissionModePatch("manual"))}
            />
          ) : null
        }
        control={
          <Select
            value={mixedMode ? null : effectiveMode}
            onValueChange={(value) => {
              if (isCorePermissionMode(value)) {
                updateSettings(buildCorePermissionModePatch(value, activeMaxCeiling));
              }
            }}
          >
            <SelectTrigger size="sm" aria-label="Core permission mode">
              {!mixedMode && <ModeIcon className="size-3.5 shrink-0 text-muted-foreground" />}
              <SelectValue>{mixedMode ? "Mixed" : currentModeOption.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {CORE_PERMISSION_MODE_OPTIONS.map((option) => {
                const Icon = MODE_ICON[option.mode];
                const managedReason = firstManagedDenial(managedPolicies, (policy) =>
                  managedCorePermissionModeDenial(policy, option.mode),
                );
                return (
                  <SelectItem
                    key={option.mode}
                    value={option.mode}
                    disabled={managedReason !== undefined}
                    className="min-w-72"
                  >
                    <div className="grid gap-0.5">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                        {option.label}
                      </span>
                      <span className="text-xs leading-4 text-muted-foreground">
                        {managedReason ?? option.description}
                      </span>
                    </div>
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        }
      />

      {BUILTIN_PERMISSION_TOOLS.map((spec) => {
        const selection = getBuiltinToolRuleEffect(settings.permissionToolRules, spec.toolId);
        return (
          <SettingsRow
            key={spec.toolId}
            serverScoped
            settingKeys={["permissionToolRules"]}
            mixed={mixedRules}
            title={spec.label}
            description={spec.description}
            resetAction={
              selection !== "default" ? (
                <SettingResetButton
                  label={`${spec.label} rule`}
                  onClick={() =>
                    updateSettings({
                      permissionToolRules: setBuiltinToolRuleEffect(
                        settings.permissionToolRules,
                        spec.toolId,
                        "default",
                      ),
                    })
                  }
                />
              ) : null
            }
            control={
              <Select
                value={mixedRules ? null : selection}
                onValueChange={(value) => {
                  if (isRuleSelection(value)) {
                    updateSettings({
                      permissionToolRules: setBuiltinToolRuleEffect(
                        settings.permissionToolRules,
                        spec.toolId,
                        value,
                      ),
                    });
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={`${spec.label} permission`}>
                  <SelectValue>
                    {mixedRules ? "Mixed" : PERMISSION_RULE_EFFECT_LABELS[selection]}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {RULE_SELECTION_OPTIONS.map((effect) => (
                    <SelectItem key={effect} value={effect}>
                      {PERMISSION_RULE_EFFECT_LABELS[effect]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        );
      })}

      <SettingsRow
        serverScoped
        settingKeys={["permissionToolRules"]}
        mixed={mixedRules}
        title="Custom rules"
        description="Precedence: Blocked rules deny first, then mandatory critical-scope gates, Needs approval overrides, Allow rules, and mode defaults."
        resetAction={
          customRules.length > 0 ? (
            <SettingResetButton
              label="custom permission rules"
              onClick={() => {
                const customIds = new Set(customRules.map((rule) => rule.id));
                updateSettings({
                  permissionToolRules: settings.permissionToolRules.filter(
                    (rule) => !customIds.has(rule.id),
                  ),
                });
              }}
            />
          ) : null
        }
      >
        <div className="space-y-3 pt-1">
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.9fr)_auto_auto]">
            <Input
              size="sm"
              aria-label="Custom rule effect prefix"
              placeholder="Effect prefix (e.g. process.spawn)"
              disabled={isRulesLocked}
              value={effectClassPrefix}
              onChange={(event) => {
                setEffectClassPrefix(event.currentTarget.value);
                if (customError) setCustomError(null);
              }}
            />
            <Input
              size="sm"
              aria-label="Custom rule target filter"
              placeholder="Target contains (optional)"
              disabled={isRulesLocked}
              value={targetContains}
              onChange={(event) => setTargetContains(event.currentTarget.value)}
            />
            <Input
              size="sm"
              aria-label="Custom rule scope filter"
              placeholder="Scope (optional)"
              disabled={isRulesLocked}
              value={scopeFilter}
              onChange={(event) => setScopeFilter(event.currentTarget.value)}
            />
            <Select
              value={customEffect}
              disabled={isRulesLocked}
              onValueChange={(value) => {
                if (isCustomRuleEffect(value)) setCustomEffect(value);
              }}
            >
              <SelectTrigger size="sm" aria-label="Custom rule decision">
                <SelectValue>{PERMISSION_RULE_EFFECT_LABELS[customEffect]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {CUSTOM_RULE_EFFECT_OPTIONS.map((effect) => (
                  <SelectItem key={effect} value={effect}>
                    {PERMISSION_RULE_EFFECT_LABELS[effect]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isRulesLocked}
              onClick={handleAddCustomRule}
              aria-label="Add permission rule"
            >
              <PlusIcon className="size-3.5" />
              Add rule
            </Button>
          </div>
          {customError ? <p className="text-xs text-destructive">{customError}</p> : null}
          {customRules.length > 0 ? (
            <ul className="divide-y divide-border/60 rounded-md border border-border/70">
              {customRules.map((rule) => (
                <li
                  key={rule.id}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-foreground">
                      <span>{rule.effectClassPrefix}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 font-sans text-2xs font-medium">
                        {PERMISSION_RULE_EFFECT_LABELS[rule.effect]}
                      </span>
                    </div>
                    {rule.targetContains || rule.scope ? (
                      <p className="truncate text-muted-foreground">
                        {rule.targetContains ? `target contains "${rule.targetContains}"` : ""}
                        {rule.targetContains && rule.scope ? " · " : ""}
                        {rule.scope ? `scope "${rule.scope}"` : ""}
                      </p>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={isRulesLocked}
                    aria-label={`Remove rule ${rule.id}`}
                    onClick={() =>
                      updateSettings({
                        permissionToolRules: removePermissionRule(
                          settings.permissionToolRules,
                          rule.id,
                        ),
                      })
                    }
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </SettingsRow>

      <SettingsRow
        title="Standing & persistent grants"
        description="Hardware-verified persistent approvals (A1 or A2). Revoking immediately ends cached provider reuse and restarts active sessions on the next turn."
      >
        <div className="space-y-2">
          {displayedError ? (
            <p role="alert" className="text-xs text-destructive">
              {displayedError}
            </p>
          ) : null}
          {displayedError === null && persistentGrants.length === 0 ? (
            <p className="text-xs text-muted-foreground">No active persistent grants.</p>
          ) : persistentGrants.length === 0 ? null : (
            <ul className="divide-y divide-border/60 rounded-md border border-border/70">
              {persistentGrants.map((grant) => {
                const formatted = formatPersistentGrantDetails(grant);
                return (
                  <li
                    key={grant.grantId}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="truncate font-mono text-foreground">{formatted.title}</p>
                      <p className="truncate text-muted-foreground">{formatted.subtitle}</p>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={revokingGrantId === grant.grantId}
                      aria-label={`Revoke persistent grant ${grant.grantId}`}
                      onClick={() => void handleRevokePersistentGrant(grant)}
                    >
                      Revoke
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
