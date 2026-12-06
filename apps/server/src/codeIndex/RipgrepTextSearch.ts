// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import type {
  CodeIndexTextMatch,
  CodeIndexTextSearchInput,
  CodeIndexTextSearchResult,
} from "@thehalfmoon/contracts";
import { redactStructuredCredentials } from "@thehalfmoon/shared/observability";
import { isNetworkPath } from "@thehalfmoon/shared/path";
import type * as Path from "effect/Path";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { CodeIndexError } from "./CodeIndexErrors.ts";
import {
  isSafeConfinedFile,
  normalizeWorkspaceRelativePath,
  type WorkspaceIgnorePolicy,
} from "./CodeIndexIgnorePolicy.ts";
import type { CodeIndexProcessExecutor } from "./CodeIndexProcessExecutor.ts";

const DEFAULT_MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_RESULTS_CAP = 500;
const MAX_LINE_TEXT_CHARS = 500;
const RG_ENUMERATE_TIMEOUT_MS = 60_000;
const RG_SEARCH_TIMEOUT_MS = 20_000;

function isExistingRegularFile(candidate: string): boolean {
  try {
    return NodeFS.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isDirInsideWorkspace(candidateDir: string, realWorkspaceRoot?: string): boolean {
  if (!realWorkspaceRoot) return false;
  try {
    const resolvedDir = NodePath.resolve(candidateDir);
    const pathShim = NodePath as unknown as Path.Path;
    return isWithinRoot(pathShim, resolvedDir, realWorkspaceRoot);
  } catch {
    return false;
  }
}

/**
 * Resolves the `rg` executable from explicit config, packaged resources, absolute PATH entries
 * outside the workspace, or Windows WinGet package installs. Never resolves from `.` or CWD.
 */
export function resolveRipgrepBinary(options?: {
  readonly explicitPath?: string;
  readonly realWorkspaceRoot?: string;
}): string | null {
  const candidates: Array<string> = [];
  const envExplicit = options?.explicitPath?.trim() || NodeProcess.env.ZAIN_RIPGREP_PATH?.trim();
  if (envExplicit && NodePath.isAbsolute(envExplicit) && !isNetworkPath(envExplicit)) {
    candidates.push(envExplicit);
  }

  const exeName = NodeProcess.platform === "win32" ? "rg.exe" : "rg";
  const execDir = NodePath.dirname(NodeProcess.execPath);
  candidates.push(NodePath.join(execDir, "resources", "bin", exeName));
  candidates.push(NodePath.join(execDir, "..", "resources", "bin", exeName));

  const pathVar = NodeProcess.env.PATH ?? "";
  for (const rawEntry of pathVar.split(NodePath.delimiter)) {
    const entry = rawEntry.trim();
    if (
      entry.length === 0 ||
      entry === "." ||
      !NodePath.isAbsolute(entry) ||
      isNetworkPath(entry) ||
      isDirInsideWorkspace(entry, options?.realWorkspaceRoot)
    ) {
      continue;
    }
    candidates.push(NodePath.join(entry, exeName));
  }

  if (NodeProcess.platform === "win32") {
    const localAppData = NodeProcess.env.LOCALAPPDATA?.trim();
    if (localAppData && NodePath.isAbsolute(localAppData)) {
      const wingetDir = NodePath.join(localAppData, "Microsoft", "WinGet", "Packages");
      try {
        for (const pkgEntry of NodeFS.readdirSync(wingetDir, { withFileTypes: true })) {
          if (!pkgEntry.isDirectory() || !pkgEntry.name.startsWith("BurntSushi.ripgrep")) continue;
          const pkgRoot = NodePath.join(wingetDir, pkgEntry.name);
          candidates.push(NodePath.join(pkgRoot, exeName));
          for (const sub of NodeFS.readdirSync(pkgRoot, { withFileTypes: true })) {
            if (sub.isDirectory()) {
              candidates.push(NodePath.join(pkgRoot, sub.name, exeName));
            }
          }
        }
      } catch {
        // Ignore missing WinGet directory.
      }
    }
  }

  for (const candidate of candidates) {
    if (isExistingRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function buildRipgrepBaseEnv(): Record<string, string> {
  return {
    NoDefaultCurrentDirectoryInExePath: "1",
  };
}

function validatePathGlob(pathGlob: string | undefined): string | null {
  if (pathGlob === undefined) return null;
  const trimmed = pathGlob.trim();
  if (trimmed.length === 0) return null;
  if (
    trimmed.length > 256 ||
    /[\u0000-\u001f]/u.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..")
  ) {
    throw new CodeIndexError({
      code: "INVALID_PATH_GLOB",
      detail: `Rejected unsafe or invalid pathGlob '${trimmed}'.`,
      httpStatus: 400,
    });
  }
  return trimmed;
}

export async function enumerateWorkspaceFilesWithRipgrep(input: {
  readonly rgBinary: string;
  readonly policy: WorkspaceIgnorePolicy;
  readonly executor: CodeIndexProcessExecutor;
  readonly disableIgnoreFilterGuard?: boolean;
}): Promise<ReadonlyArray<string>> {
  const args: Array<string> = [
    "--no-config",
    "--no-follow",
    "--files",
    "--hidden",
    "--glob",
    "!.git",
  ];
  if (input.disableIgnoreFilterGuard === true) {
    args.push("--no-ignore");
  } else {
    args.push("--no-require-git");
    if (input.policy.zainIgnorePath !== null) {
      args.push("--ignore-file", input.policy.zainIgnorePath);
    }
  }
  args.push("--", ".");

  const files: Array<string> = [];
  const res = await input.executor.streamStdoutLines(
    {
      command: input.rgBinary,
      args,
      cwd: input.policy.realRoot,
      env: buildRipgrepBaseEnv(),
      timeoutMs: RG_ENUMERATE_TIMEOUT_MS,
    },
    (line) => {
      const normalized = normalizeWorkspaceRelativePath(line);
      if (normalized === null) return true;
      if (input.disableIgnoreFilterGuard !== true && input.policy.isPathExcludedSync(normalized)) {
        return true;
      }
      files.push(normalized);
      return true;
    },
  );
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    throw new CodeIndexError({
      code: "RIPGREP_ENUMERATE_FAILED",
      detail: res.stderr.trim() || `ripgrep --files exited with status ${String(res.exitCode)}.`,
      httpStatus: 500,
    });
  }
  return files;
}

function redactLineText(rawText: string): string {
  const stripped = rawText.replace(/\r?\n$/u, "");
  const bounded =
    stripped.length > MAX_LINE_TEXT_CHARS ? stripped.slice(0, MAX_LINE_TEXT_CHARS) : stripped;
  const redacted = redactStructuredCredentials(bounded);
  return typeof redacted === "string" ? redacted : String(redacted);
}

export async function searchWorkspaceTextWithRipgrep(input: {
  readonly rgBinary: string;
  readonly policy: WorkspaceIgnorePolicy;
  readonly queryInput: Omit<CodeIndexTextSearchInput, "cwd">;
  readonly executor: CodeIndexProcessExecutor;
  readonly pathService?: Path.Path;
  readonly disableIgnoreFilterGuard?: boolean;
  readonly targetPaths?: ReadonlyArray<string>;
}): Promise<Omit<CodeIndexTextSearchResult, "elapsedMs">> {
  const limit = Math.max(
    1,
    Math.min(
      MAX_SEARCH_RESULTS_CAP,
      Math.floor(input.queryInput.limit ?? DEFAULT_MAX_SEARCH_RESULTS),
    ),
  );
  const pathGlob = validatePathGlob(input.queryInput.pathGlob);

  const args: Array<string> = [
    "--no-config",
    "--no-follow",
    "--json",
    "--line-number",
    "--column",
    "--color=never",
    "--max-filesize",
    "2M",
    "--hidden",
    "--glob",
    "!.git",
  ];

  if (input.disableIgnoreFilterGuard === true) {
    args.push("--no-ignore");
  } else {
    args.push("--no-require-git");
    if (input.policy.zainIgnorePath !== null) {
      args.push("--ignore-file", input.policy.zainIgnorePath);
    }
  }

  args.push(input.queryInput.caseSensitive ? "--case-sensitive" : "--smart-case");
  if (input.queryInput.wholeWord) {
    args.push("--word-regexp");
  }
  if (!input.queryInput.useRegex) {
    args.push("--fixed-strings");
  }
  if (pathGlob !== null) {
    args.push("--glob", pathGlob);
  }
  if (input.targetPaths !== undefined && input.targetPaths.length > 0) {
    args.push("-e", input.queryInput.query, "--", ...input.targetPaths);
  } else {
    args.push("-e", input.queryInput.query, "--", ".");
  }

  const matches: Array<CodeIndexTextMatch> = [];
  let truncated = false;

  const streamRes = await input.executor.streamStdoutLines(
    {
      command: input.rgBinary,
      args,
      cwd: input.policy.realRoot,
      env: buildRipgrepBaseEnv(),
      timeoutMs: RG_SEARCH_TIMEOUT_MS,
    },
    (line) => {
      if (line.length === 0) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return true;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("type" in parsed) ||
        (parsed as { readonly type?: unknown }).type !== "match" ||
        !("data" in parsed)
      ) {
        return true;
      }
      const data = (
        parsed as {
          readonly data: {
            readonly path?: { readonly text?: string };
            readonly lines?: { readonly text?: string };
            readonly line_number?: number;
            readonly submatches?: ReadonlyArray<{ readonly start?: number; readonly end?: number }>;
          };
        }
      ).data;
      const rawPath = data.path?.text;
      if (typeof rawPath !== "string") return true;
      const relativePath = normalizeWorkspaceRelativePath(rawPath);
      if (relativePath === null) return true;
      if (
        input.disableIgnoreFilterGuard !== true &&
        (input.policy.isPathExcludedSync(relativePath) ||
          !isSafeConfinedFile(input.policy.realRoot, relativePath, input.pathService))
      ) {
        return true;
      }

      if (matches.length >= limit) {
        truncated = true;
        return false;
      }

      const rawLineText = data.lines?.text ?? "";
      const redactedLine = redactLineText(rawLineText);
      const rawSubmatches = Array.isArray(data.submatches) ? data.submatches : [];
      const lineBytes = Buffer.from(rawLineText, "utf8");
      const toCharIndex = (byteOffset: number) =>
        lineBytes.subarray(0, Math.max(0, Math.min(byteOffset, lineBytes.length))).toString("utf8")
          .length;
      const submatches = rawSubmatches
        .filter(
          (sm): sm is { readonly start: number; readonly end: number } =>
            typeof sm.start === "number" && typeof sm.end === "number",
        )
        .map((sm) => ({
          start: Math.min(redactedLine.length, toCharIndex(sm.start)),
          end: Math.min(redactedLine.length, toCharIndex(sm.end)),
        }));
      const first = submatches[0];
      matches.push({
        relativePath,
        lineNumber: typeof data.line_number === "number" ? data.line_number : 1,
        columnStart: first ? first.start + 1 : 1,
        columnEnd: first ? first.end + 1 : 1,
        lineText: redactedLine,
        submatches,
      });
      return true;
    },
  );

  if (!streamRes.stoppedEarly && streamRes.exitCode !== 0 && streamRes.exitCode !== 1) {
    throw new CodeIndexError({
      code:
        input.queryInput.useRegex && streamRes.exitCode === 2
          ? "INVALID_SEARCH_REGEX"
          : "RIPGREP_SEARCH_FAILED",
      detail:
        streamRes.stderr.trim() || `ripgrep exited with status ${String(streamRes.exitCode)}.`,
      httpStatus: input.queryInput.useRegex && streamRes.exitCode === 2 ? 400 : 500,
    });
  }

  return {
    matches,
    truncated,
  };
}
