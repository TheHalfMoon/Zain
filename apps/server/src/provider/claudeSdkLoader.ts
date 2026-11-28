import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import type * as ClaudeAgentSdk from "@anthropic-ai/claude-agent-sdk";

export const ZAIN_CLAUDE_SDK_PATH_ENV = "ZAIN_CLAUDE_SDK_PATH";
const CLAUDE_SDK_PACKAGE_SEGMENTS = ["@anthropic-ai", "claude-agent-sdk"] as const;

export class ClaudeAgentSdkNotConfiguredError extends Error {
  constructor(
    message = `Claude Agent SDK is not bundled with Zain. Install @anthropic-ai/claude-agent-sdk separately and set ${ZAIN_CLAUDE_SDK_PATH_ENV} to its package path or module directory.`,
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

/**
 * Loads `@anthropic-ai/claude-agent-sdk` lazily from a user-consented location (`ZAIN_CLAUDE_SDK_PATH`)
 * or test runner environment so Zain never bundles or redistributes the proprietary SDK.
 */
export async function loadClaudeAgentSdk(
  env: NodeJS.ProcessEnv = process.env,
): Promise<typeof ClaudeAgentSdk> {
  const configuredPath = env[ZAIN_CLAUDE_SDK_PATH_ENV]?.trim();
  if (configuredPath) {
    const entryPath = isDirectModulePath(configuredPath)
      ? configuredPath
      : NodeModule.createRequire(import.meta.url).resolve(claudeSdkPackageName(), {
          paths: [configuredPath],
        });
    const moduleUrl = NodeURL.pathToFileURL(entryPath).href;
    return (await import(/* @vite-ignore */ moduleUrl)) as typeof ClaudeAgentSdk;
  }

  if ((env.VITEST || env.NODE_ENV === "test") && env.ZAIN_FORCE_UNCONFIGURED_CLAUDE_SDK !== "1") {
    const packageName = claudeSdkPackageName();
    return (await import(/* @vite-ignore */ packageName)) as typeof ClaudeAgentSdk;
  }

  throw new ClaudeAgentSdkNotConfiguredError();
}
