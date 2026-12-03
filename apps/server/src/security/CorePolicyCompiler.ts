import {
  compilePermissionToolRulesToCoreWire,
  type CorePermissionMode,
  type CorePolicyRuleWireItem,
  ProjectId,
  type ServerSettings,
} from "@thehalfmoon/contracts";
import { resolveProjectSettings } from "@thehalfmoon/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import type { CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";

/** Test-only bypass switch for C-15 mutation control; zero production callers. */
export interface CorePolicyCompilerBypassFlags {
  readonly skipCorePolicySync?: boolean | undefined;
}

export class CorePolicyCompilerBypassService extends Context.Service<
  CorePolicyCompilerBypassService,
  CorePolicyCompilerBypassFlags
>()("zain/security/CorePolicyCompiler/CorePolicyCompilerBypassService") {}

export interface CompiledProjectCorePolicy {
  readonly isConfigured: boolean;
  readonly mode: CorePermissionMode;
  readonly rules: ReadonlyArray<CorePolicyRuleWireItem>;
  readonly digest: string;
}

export function compileProjectCorePolicy(
  settings: ServerSettings,
  projectId: string,
): CompiledProjectCorePolicy {
  const resolved = resolveProjectSettings(settings, ProjectId.make(projectId), null);
  const hasExplicitCoreMode =
    resolved.sources.corePermissionMode !== "environment" ||
    settings.corePermissionMode !== "manual";
  const hasExplicitRules =
    resolved.sources.permissionToolRules !== "environment" ||
    resolved.settings.permissionToolRules.length > 0;
  const hasExplicitRuntimeMode =
    resolved.sources.defaultRuntimeMode !== "environment" ||
    settings.defaultRuntimeMode !== "approval-required";
  const isConfigured = hasExplicitCoreMode || hasExplicitRules || hasExplicitRuntimeMode;

  let mode: CorePermissionMode = "manual";
  if (resolved.sources.corePermissionMode === "project") {
    mode = resolved.settings.corePermissionMode;
  } else if (resolved.sources.defaultRuntimeMode === "project") {
    if (resolved.settings.defaultRuntimeMode === "approval-required") {
      mode = "manual";
    } else if (
      settings.corePermissionMode === "skip" &&
      resolved.settings.defaultRuntimeMode === "auto"
    ) {
      mode = "skip";
    } else {
      mode = "auto";
    }
  } else if (hasExplicitCoreMode) {
    mode = resolved.settings.corePermissionMode;
  } else if (
    resolved.settings.defaultRuntimeMode === "auto" ||
    resolved.settings.defaultRuntimeMode === "auto-accept-edits"
  ) {
    mode = "auto";
  }

  // `defaultRuntimeMode` acts as an upper bound at the active scope so choosing `Supervised` (`approval-required`)
  // or `auto-accept-edits` never leaves a stale `skip` policy active in Core (`P1 #2`).
  if (resolved.settings.defaultRuntimeMode === "approval-required") {
    mode = "manual";
  } else if (resolved.settings.defaultRuntimeMode === "auto-accept-edits" && mode === "skip") {
    mode = "auto";
  }

  const rules = compilePermissionToolRulesToCoreWire(resolved.settings.permissionToolRules);
  const digest = `${mode}|${rules
    .map(
      (r) =>
        `${r.id}\u001f${r.effect_class_prefix}\u001f${r.target_contains ?? ""}\u001f${r.scope ?? ""}\u001f${r.effect}`,
    )
    .join("\u001e")}`;
  return { isConfigured, mode, rules, digest };
}

const syncedDigestByBridge = new WeakMap<CoreBridgeServiceShape, Map<string, string>>();

export const syncProjectCorePolicyIfConfigured = Effect.fn(
  "CorePolicyCompiler.syncProjectCorePolicyIfConfigured",
)(function* (input: {
  readonly bridge: CoreBridgeServiceShape;
  readonly settings: ServerSettings;
  readonly projectId: string;
}): Effect.fn.Return<
  { readonly isConfigured: boolean; readonly mode: CorePermissionMode },
  CoreBridgeError
> {
  const maybeBypass = yield* Effect.serviceOption(CorePolicyCompilerBypassService);
  if (Option.isSome(maybeBypass) && maybeBypass.value.skipCorePolicySync === true) {
    return { isConfigured: false, mode: "manual" };
  }

  const compiled = compileProjectCorePolicy(input.settings, input.projectId);
  if (!(yield* input.bridge.isAvailable)) {
    return { isConfigured: compiled.isConfigured, mode: compiled.mode };
  }

  let perProject = syncedDigestByBridge.get(input.bridge);
  if (perProject === undefined) {
    perProject = new Map();
    syncedDigestByBridge.set(input.bridge, perProject);
  }

  const previouslySyncedDigest = perProject.get(input.projectId);
  if (
    (compiled.isConfigured || previouslySyncedDigest !== undefined) &&
    previouslySyncedDigest !== compiled.digest
  ) {
    yield* input.bridge.setProjectPolicy({
      projectId: input.projectId,
      mode: compiled.mode,
      rules: compiled.rules,
    });
    perProject.set(input.projectId, compiled.digest);
  }

  return { isConfigured: compiled.isConfigured, mode: compiled.mode };
});
