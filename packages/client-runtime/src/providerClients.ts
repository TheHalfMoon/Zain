import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  isProviderDriverKind,
  ProviderDriverKind,
} from "@thehalfmoon/contracts";
import { acpRegistryClient } from "@thehalfmoon/provider-acp-registry/client";
import { makeProviderClientRegistry } from "@thehalfmoon/provider-core/client";
import { modelShortName } from "@thehalfmoon/provider-core/modelShortName";
import { cursorClient } from "@thehalfmoon/provider-cursor/client";
import { fxClient } from "@thehalfmoon/provider-fx/client";
import { grokClient } from "@thehalfmoon/provider-grok/client";
import { kiroClient } from "@thehalfmoon/provider-kiro/client";
import { museClient } from "@thehalfmoon/provider-muse/client";
import { openCodeClient } from "@thehalfmoon/provider-opencode/client";
import { piClient } from "@thehalfmoon/provider-pi/client";

export const providerClients = makeProviderClientRegistry([
  {
    driverKind: ProviderDriverKind.make("codex"),
    label: "Codex",
    modelFamilies: ["GPT-", "GPT "],
    acpRegistryAgentIds: ["codex-acp"],
    settingsSchema: CodexSettings,
  },
  {
    driverKind: ProviderDriverKind.make("claudeAgent"),
    label: "Claude",
    modelFamilies: ["Claude "],
    acpRegistryAgentIds: ["claude-acp"],
    settingsSchema: ClaudeSettings,
  },
  cursorClient,
  grokClient,
  fxClient,
  openCodeClient,
  {
    driverKind: ProviderDriverKind.make("antigravity"),
    label: "Antigravity",
    modelFamilies: ["Gemini "],
    acpRegistryAgentIds: ["antigravity-acp"],
    settingsSchema: AntigravitySettings,
  },
  kiroClient,
  museClient,
  piClient,
  acpRegistryClient,
]);

export function getProviderClient(driver: string | null | undefined) {
  return isProviderDriverKind(driver) ? providerClients.get(driver) : undefined;
}

export function resolveModelShortName(
  model: { readonly name: string; readonly shortName?: string | undefined },
  driverKind: ProviderDriverKind | null | undefined,
): string | undefined {
  if (model.shortName) return model.shortName;
  const families = driverKind ? providerClients.get(driverKind)?.modelFamilies : undefined;
  return modelShortName(model.name, families ?? []);
}
