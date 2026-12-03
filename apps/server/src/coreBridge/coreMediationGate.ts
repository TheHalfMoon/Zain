// @effect-diagnostics nodeBuiltinImport:off -- process boundary uses node child_process until ProcessHost (C-25).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { EffectSpikeClient } from "./EffectSpikeClient.ts";
import { CoreBridgeError } from "./CoreBridge.ts";
import { resolveZainCorePath } from "./resolveZainCorePath.ts";

export type CoreMediationGateOptions = {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly resourcesPath?: string | null;
  /** Directory that will hold `effect_receipts.jsonl` (created if needed). */
  readonly receiptsRoot: string;
};

/**
 * Open a Core effect-spike client when mediation is enabled.
 *
 * - `ZAIN_REQUIRE_CORE_MEDIATION=1` → fail-closed if Core cannot be opened
 * - otherwise → return `null` when Core is unavailable (opt-in rollout)
 * - when Core resolves → always open (product path uses Trusted Core)
 */
export const openCoreMediationClient = async (
  options: CoreMediationGateOptions,
): Promise<EffectSpikeClient | null> => {
  const requireMediation =
    options.env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || options.env.ZAIN_PACKAGED_RELEASE === "1";
  const pathInput = {
    env: options.env,
    platform: options.platform,
    ...(options.resourcesPath !== undefined ? { resourcesPath: options.resourcesPath } : {}),
  };
  try {
    resolveZainCorePath(pathInput);
  } catch (error) {
    if (requireMediation) {
      throw error instanceof CoreBridgeError
        ? error
        : new CoreBridgeError(
            "core_missing",
            "Core mediation required but zain-core is missing",
            error,
          );
    }
    return null;
  }

  NodeFS.mkdirSync(options.receiptsRoot, { recursive: true });
  return await EffectSpikeClient.open({
    ...pathInput,
    receiptsRoot: options.receiptsRoot,
  });
};

export const defaultReceiptsRoot = (dataRoot: string): string =>
  NodePath.join(dataRoot, "zain-core-effect-spike");
