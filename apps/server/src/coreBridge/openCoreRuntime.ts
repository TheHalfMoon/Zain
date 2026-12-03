// @effect-diagnostics nodeBuiltinImport:off -- process boundary uses node child_process until ProcessHost (C-25).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CoreBridgeSession } from "./CoreBridgeSession.ts";
import { defaultReceiptsRoot, openCoreMediationClient } from "./coreMediationGate.ts";
import { EffectSpikeClient } from "./EffectSpikeClient.ts";
import { CoreBridgeError } from "./CoreBridge.ts";

export type OpenCoreRuntimeOptions = {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly resourcesPath?: string | null;
  /**
   * Core data root. Framed session locks this path (SEC-09).
   * Effect-spike locks `<dataRoot>/zain-core-effect-spike` so both can coexist
   * until framed effect kinds replace the JSONL side-channel.
   */
  readonly dataRoot: string;
  readonly timeoutMs?: number;
};

export type CoreRuntime = {
  readonly dataRoot: string;
  readonly session: CoreBridgeSession;
  readonly effectClient: EffectSpikeClient | null;
  readonly close: () => Promise<void>;
};

/**
 * C-06: start framed CoreBridgeSession on `dataRoot`, then optionally open the
 * effect-spike client under the nested receipts root.
 *
 * Fail-closed when `ZAIN_REQUIRE_CORE_MEDIATION=1` and either path cannot start.
 */
export const openCoreRuntime = async (options: OpenCoreRuntimeOptions): Promise<CoreRuntime> => {
  NodeFS.mkdirSync(options.dataRoot, { recursive: true });
  const pathFields = {
    env: options.env,
    platform: options.platform,
    ...(options.resourcesPath !== undefined ? { resourcesPath: options.resourcesPath } : {}),
  };
  const session = new CoreBridgeSession({
    ...pathFields,
    dataRoot: options.dataRoot,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  const requireMediation =
    options.env.ZAIN_REQUIRE_CORE_MEDIATION === "1" || options.env.ZAIN_PACKAGED_RELEASE === "1";
  try {
    await session.start();
  } catch (error) {
    await session.stop();
    if (requireMediation) {
      throw error instanceof CoreBridgeError
        ? error
        : new CoreBridgeError("spawn_failed", "failed to start framed Core session", error);
    }
    throw error;
  }

  const receiptsRoot = defaultReceiptsRoot(options.dataRoot);
  let effectClient: EffectSpikeClient | null = null;
  try {
    effectClient = await openCoreMediationClient({
      ...pathFields,
      receiptsRoot,
    });
  } catch (error) {
    await session.stop();
    throw error;
  }

  return {
    dataRoot: options.dataRoot,
    session,
    effectClient,
    close: async () => {
      if (effectClient) {
        await effectClient.close();
      }
      await session.stop();
    },
  };
};

export const defaultCoreDataRoot = (homeDir: string, env?: NodeJS.ProcessEnv): string => {
  const zainHome = env?.ZAIN_HOME?.trim();
  return zainHome
    ? NodePath.join(zainHome, "core-data")
    : NodePath.join(homeDir, ".zain-ide", "core-data");
};
