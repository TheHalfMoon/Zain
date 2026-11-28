// @effect-diagnostics nodeBuiltinImport:off - Resolves optional external SDK paths dynamically via Node module/fs helpers.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";

export const ZAIN_CLAUDE_SDK_PATH_ENV = "ZAIN_CLAUDE_SDK_PATH";
const CLAUDE_SDK_PACKAGE_SEGMENTS = ["@anthropic-ai", "claude-agent-sdk"] as const;

export class ClaudeAgentSdkNotConfiguredError extends Error {
  constructor(
    message = `Claude Agent SDK is not bundled with Zain. Install @anthropic-ai/claude-agent-sdk separately and set ${ZAIN_CLAUDE_SDK_PATH_ENV} to its package directory, workspace root, or entry script path.`,
  ) {
    super(message);
    this.name = "ClaudeAgentSdkNotConfiguredError";
  }
}

function claudeSdkPackageName(): string {
  return CLAUDE_SDK_PACKAGE_SEGMENTS.join("/");
}

function isDirectModulePath(targetPath: string): boolean {
  return /\.(?:mjs|cjs|js)$/i.test(targetPath);
}

function resolveConfiguredClaudeSdkEntry(configuredPath: string): string {
  const resolvedTarget = NodePath.resolve(configuredPath);
  if (isDirectModulePath(resolvedTarget)) {
    return resolvedTarget;
  }

  const packageName = claudeSdkPackageName();
  const resolver = NodeModule.createRequire(import.meta.url);
  try {
    return resolver.resolve(packageName, {
      paths: [
        resolvedTarget,
        NodePath.resolve(resolvedTarget, "../.."),
        NodePath.resolve(resolvedTarget, "../../.."),
      ],
    });
  } catch (error) {
    const directManifestPath = NodePath.join(resolvedTarget, "package.json");
    if (NodeFS.existsSync(directManifestPath)) {
      return NodeModule.createRequire(directManifestPath).resolve(".");
    }
    throw error;
  }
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
    const moduleUrl = NodeURL.pathToFileURL(entryPath).href;
    return (await import(/* @vite-ignore */ moduleUrl)) as typeof ClaudeAgentSdk;
  }

  if ((env.VITEST || env.NODE_ENV === "test") && env.ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK !== "1") {
    const packageName = claudeSdkPackageName();
    return (await import(/* @vite-ignore */ packageName)) as typeof ClaudeAgentSdk;
  }

  throw new ClaudeAgentSdkNotConfiguredError();
}
