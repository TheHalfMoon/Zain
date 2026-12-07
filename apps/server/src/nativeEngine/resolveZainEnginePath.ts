// @effect-diagnostics nodeBuiltinImport:off - Binary resolution checks host filesystem directly without child_process.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type ResolveZainEnginePathInput = {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly resourcesPath?: string | null;
  readonly cwd?: string;
};

export class ZainEnginePathError extends Error {
  readonly reason: "missing" | "not_file";
  readonly candidate: string;

  constructor(reason: "missing" | "not_file", candidate: string, message: string) {
    super(message);
    this.name = "ZainEnginePathError";
    this.reason = reason;
    this.candidate = candidate;
  }
}

export const zainEngineExecutableName = (platform: NodeJS.Platform): string =>
  platform === "win32" ? "zain-engine.exe" : "zain-engine";

/**
 * Resolution order (fail-closed if none exist as a regular file):
 * 1. `ZAIN_ENGINE_PATH` / `ZAIN_ENGINE_BIN` override (ignored in packaged release builds)
 * 2. `{resourcesPath}/zain-engine/{zain-engine[.exe]}`
 * 3. Dev `CARGO_TARGET_DIR/{release,debug}/zain-engine[.exe]` (ignored in packaged release builds)
 */
export const resolveZainEnginePath = (input: ResolveZainEnginePathInput): string => {
  const { env, platform } = input;
  const executableName = zainEngineExecutableName(platform);
  const candidates: string[] = [];
  const isPackaged = env.ZAIN_PACKAGED_RELEASE === "1";

  const override = isPackaged
    ? undefined
    : env.ZAIN_ENGINE_PATH?.trim() || env.ZAIN_ENGINE_BIN?.trim();
  if (override) {
    candidates.push(NodePath.resolve(input.cwd ?? ".", override));
  }

  const processResourcesPath =
    "resourcesPath" in process && typeof process.resourcesPath === "string"
      ? process.resourcesPath.trim()
      : null;
  const resourcesPath =
    input.resourcesPath ??
    (isPackaged
      ? processResourcesPath || env.ZAIN_RESOURCES_PATH?.trim() || null
      : env.ZAIN_RESOURCES_PATH?.trim() || processResourcesPath || null);
  if (resourcesPath) {
    candidates.push(NodePath.join(resourcesPath, "zain-engine", executableName));
  }

  if (!isPackaged) {
    const cargoTargetDir = env.CARGO_TARGET_DIR?.trim();
    if (cargoTargetDir) {
      candidates.push(NodePath.join(cargoTargetDir, "release", executableName));
      candidates.push(NodePath.join(cargoTargetDir, "debug", executableName));
    }
  }

  for (const candidate of candidates) {
    try {
      const stat = NodeFS.statSync(candidate);
      if (stat.isFile()) {
        return candidate;
      }
      throw new ZainEnginePathError(
        "not_file",
        candidate,
        `zain-engine path is not a file: ${candidate}`,
      );
    } catch (error) {
      if (error instanceof ZainEnginePathError) {
        throw error;
      }
    }
  }

  const attempted = candidates.length > 0 ? candidates.join(", ") : "(no candidates)";
  throw new ZainEnginePathError(
    "missing",
    attempted,
    `zain-engine executable not found (fail-closed). Tried: ${attempted}`,
  );
};
