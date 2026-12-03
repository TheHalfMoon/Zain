// @effect-diagnostics nodeBuiltinImport:off -- process boundary uses node child_process until ProcessHost (C-25).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type ResolveZainCorePathInput = {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly resourcesPath?: string | null;
  readonly cwd?: string;
};

export class ZainCorePathError extends Error {
  readonly reason: "missing" | "not_file";
  readonly candidate: string;

  constructor(reason: "missing" | "not_file", candidate: string, message: string) {
    super(message);
    this.name = "ZainCorePathError";
    this.reason = reason;
    this.candidate = candidate;
  }
}

export const zainCoreExecutableName = (platform: NodeJS.Platform): string =>
  platform === "win32" ? "zain-core.exe" : "zain-core";

/**
 * Resolution order (fail-closed if none exist as a regular file):
 * 1. `ZAIN_CORE_PATH` absolute/relative override
 * 2. `{resourcesPath}/zain-core/{zain-core[.exe]}` (packaged Electron)
 * 3. Build-cache paths are NOT consulted — callers must pass explicit env/resources
 */
export const resolveZainCorePath = (input: ResolveZainCorePathInput): string => {
  const env = input.env;
  const platform = input.platform;
  const executableName = zainCoreExecutableName(platform);
  const candidates: string[] = [];

  const override = env.ZAIN_PACKAGED_RELEASE === "1" ? undefined : env.ZAIN_CORE_PATH?.trim();
  if (override) {
    candidates.push(NodePath.resolve(input.cwd ?? ".", override));
  }

  const processResourcesPath =
    "resourcesPath" in process && typeof process.resourcesPath === "string"
      ? process.resourcesPath.trim()
      : null;
  const resourcesPath =
    input.resourcesPath ??
    (env.ZAIN_PACKAGED_RELEASE === "1"
      ? processResourcesPath || env.ZAIN_RESOURCES_PATH?.trim() || null
      : env.ZAIN_RESOURCES_PATH?.trim() || processResourcesPath || null);
  if (resourcesPath) {
    candidates.push(NodePath.join(resourcesPath, "zain-core", executableName));
  }

  for (const candidate of candidates) {
    try {
      const stat = NodeFS.statSync(candidate);
      if (stat.isFile()) {
        return candidate;
      }
      throw new ZainCorePathError(
        "not_file",
        candidate,
        `zain-core path is not a file: ${candidate}`,
      );
    } catch (error) {
      if (error instanceof ZainCorePathError) {
        throw error;
      }
    }
  }

  const attempted = candidates.length > 0 ? candidates.join(", ") : "(no candidates)";
  throw new ZainCorePathError(
    "missing",
    attempted,
    `zain-core executable not found (fail-closed). Tried: ${attempted}`,
  );
};
