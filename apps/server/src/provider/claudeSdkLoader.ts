// @effect-diagnostics nodeBuiltinImport:off - Resolves optional external SDK paths dynamically via Node module/fs helpers.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";

export const ZAIN_CLAUDE_SDK_PATH_ENV = "ZAIN_CLAUDE_SDK_PATH";
export const ZAIN_ALLOW_UNPINNED_CLAUDE_SDK_ENV = "ZAIN_ALLOW_UNPINNED_CLAUDE_SDK";
export const PINNED_CLAUDE_AGENT_SDK_VERSION = "0.3.284";
const CLAUDE_SDK_PACKAGE_SEGMENTS = ["@anthropic-ai", "claude-agent-sdk"] as const;

export class ClaudeAgentSdkNotConfiguredError extends Error {
  constructor(
    message = `Claude Agent SDK is not bundled with Zain. Install @anthropic-ai/claude-agent-sdk separately and set ${ZAIN_CLAUDE_SDK_PATH_ENV} to its package directory, workspace root, or entry script path.`,
  ) {
    super(message);
    this.name = "ClaudeAgentSdkNotConfiguredError";
  }
}

export class ClaudeAgentSdkVersionMismatchError extends Error {
  readonly configuredPath: string;
  readonly actualVersion: string | null;
  readonly expectedVersion: string;

  constructor(
    configuredPath: string,
    actualVersion: string | null,
    expectedVersion: string = PINNED_CLAUDE_AGENT_SDK_VERSION,
  ) {
    super(
      `External Claude Agent SDK at ${configuredPath} has version ${actualVersion ?? "unknown"}, expected pinned ${expectedVersion}.`,
    );
    this.name = "ClaudeAgentSdkVersionMismatchError";
    this.configuredPath = configuredPath;
    this.actualVersion = actualVersion;
    this.expectedVersion = expectedVersion;
  }
}

function claudeSdkPackageName(): string {
  return CLAUDE_SDK_PACKAGE_SEGMENTS.join("/");
}

function isDirectModulePath(targetPath: string): boolean {
  return /\.(?:mjs|cjs|js)$/i.test(targetPath);
}

function findNearestClaudeSdkManifest(entryPath: string): string | undefined {
  let current = NodePath.dirname(NodePath.resolve(entryPath));
  for (let depth = 0; depth < 4; depth += 1) {
    const manifestPath = NodePath.join(current, "package.json");
    if (NodeFS.existsSync(manifestPath)) {
      return manifestPath;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return undefined;
}

function matchesPinnedClaudeSdkVersion(version: unknown): version is string {
  if (typeof version !== "string") {
    return false;
  }
  return (
    version === PINNED_CLAUDE_AGENT_SDK_VERSION ||
    version.startsWith(`${PINNED_CLAUDE_AGENT_SDK_VERSION}-`)
  );
}

function verifyPinnedClaudeSdkVersion(entryPath: string, env: NodeJS.ProcessEnv): void {
  if (env[ZAIN_ALLOW_UNPINNED_CLAUDE_SDK_ENV] === "1") {
    return;
  }
  const manifestPath = findNearestClaudeSdkManifest(entryPath);
  if (!manifestPath) {
    throw new ClaudeAgentSdkVersionMismatchError(entryPath, null);
  }
  let parsed: { readonly name?: unknown; readonly version?: unknown };
  try {
    parsed = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      readonly name?: unknown;
      readonly version?: unknown;
    };
  } catch {
    throw new ClaudeAgentSdkVersionMismatchError(entryPath, null);
  }
  if (parsed.name !== claudeSdkPackageName() || !matchesPinnedClaudeSdkVersion(parsed.version)) {
    throw new ClaudeAgentSdkVersionMismatchError(
      manifestPath,
      typeof parsed.version === "string" ? parsed.version : null,
    );
  }
}

function resolveConfiguredClaudeSdkEntry(configuredPath: string): string {
  const resolvedTarget = NodePath.resolve(configuredPath);
  if (isDirectModulePath(resolvedTarget)) {
    return resolvedTarget;
  }

  const packageName = claudeSdkPackageName();
  const directManifestPath = NodePath.join(resolvedTarget, "package.json");
  if (NodeFS.existsSync(directManifestPath)) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(directManifestPath, "utf8")) as {
        readonly name?: unknown;
      };
      if (parsed.name === packageName) {
        return NodeModule.createRequire(directManifestPath).resolve(".");
      }
    } catch {
      // Fall through to node_modules resolution.
    }
  }

  const resolver = NodeModule.createRequire(import.meta.url);
  return resolver.resolve(packageName, {
    paths: [
      resolvedTarget,
      NodePath.resolve(resolvedTarget, "../.."),
      NodePath.resolve(resolvedTarget, "../../.."),
    ],
  });
}

/**
 * Loads `@anthropic-ai/claude-agent-sdk` lazily from a user-consented location (`ZAIN_CLAUDE_SDK_PATH`)
 * or test runner environment so Zain never bundles or redistributes the proprietary SDK.
 */
export async function loadClaudeAgentSdk(
  env: NodeJS.ProcessEnv = process.env,
): Promise<typeof ClaudeAgentSdk> {
  const configuredPath = env[ZAIN_CLAUDE_SDK_PATH_ENV]?.trim();
  if (configuredPath) {
    const entryPath = resolveConfiguredClaudeSdkEntry(configuredPath);
    verifyPinnedClaudeSdkVersion(entryPath, env);
    const moduleUrl = NodeURL.pathToFileURL(entryPath).href;
    return (await import(/* @vite-ignore */ moduleUrl)) as typeof ClaudeAgentSdk;
  }

  if ((env.VITEST || env.NODE_ENV === "test") && env.ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK !== "1") {
    const packageName = claudeSdkPackageName();
    return (await import(/* @vite-ignore */ packageName)) as typeof ClaudeAgentSdk;
  }

  throw new ClaudeAgentSdkNotConfiguredError();
}
