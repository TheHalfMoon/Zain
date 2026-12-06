// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isNetworkPath } from "@thehalfmoon/shared/path";
import * as Path from "effect/Path";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { isFilesystemRoot } from "../worktreesDirectory.ts";
import { CodeIndexError } from "./CodeIndexErrors.ts";
import type { CodeIndexProcessExecutor } from "./CodeIndexProcessExecutor.ts";

const GIT_CHECK_IGNORE_CHUNK_SIZE = 4_000;
const GIT_CHECK_IGNORE_TIMEOUT_MS = 10_000;

export const SENSITIVE_BASENAME_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|pfx|p12|jks|keystore|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.(npmrc|pypirc|netrc|git-credentials)$/i,
  /^(credentials|secrets?)\.(json|ya?ml|toml|ini|txt)$/i,
];

export const SENSITIVE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws\/credentials$/i,
  /(^|\/)\.docker\/config\.json$/i,
];

export function expandOptionalDoubleStarVariants(pattern: string): ReadonlyArray<string> {
  const collapsed = pattern.replace(/\*{3,}/gu, "**").replace(/(?:\/\*\*)+(?=\/|$)/gu, "/**");
  const initialCandidates = new Set<string>([collapsed]);
  if (collapsed.startsWith("**/") && collapsed.length > 3) {
    initialCandidates.add(collapsed.slice(3));
  }

  const results = new Set<string>();
  for (const candidate of initialCandidates) {
    const parts = candidate.split("/**/");
    if (parts.length <= 1 || parts.length > 4) {
      results.add(candidate);
      continue;
    }
    let acc: Array<string> = [parts[0]!];
    for (let i = 1; i < parts.length; i += 1) {
      const nextPart = parts[i]!;
      const next: Array<string> = [];
      for (const prefix of acc) {
        next.push(`${prefix}/**/${nextPart}`);
        next.push(`${prefix}/${nextPart}`);
      }
      acc = next;
    }
    for (const expanded of acc) {
      results.add(expanded);
    }
  }
  return [...results];
}

/**
 * Linear-time two-pointer glob matcher supporting `*`, `**`, and `?` without ReDoS backtracking.
 */
export function matchWildcardSegment(
  pattern: string,
  text: string,
  singleSegmentStar: boolean,
): boolean {
  let pIdx = 0;
  let tIdx = 0;
  let starPatIdx = -1;
  let starTextIdx = 0;
  const pLower = pattern.toLowerCase();
  const tLower = text.toLowerCase();

  while (tIdx < tLower.length) {
    const pCh = pLower[pIdx];
    const tCh = tLower[tIdx]!;
    if (pIdx < pLower.length && (pCh === tCh || (pCh === "?" && tCh !== "/"))) {
      pIdx += 1;
      tIdx += 1;
    } else if (pIdx < pLower.length && pCh === "*") {
      const isDoubleStar = pLower[pIdx + 1] === "*";
      if (!isDoubleStar && singleSegmentStar && tCh === "/") {
        if (starPatIdx !== -1 && tLower[starTextIdx] !== "/") {
          pIdx = starPatIdx + 1;
          starTextIdx += 1;
          tIdx = starTextIdx;
        } else {
          return false;
        }
      } else {
        starPatIdx = pIdx;
        starTextIdx = tIdx;
        pIdx += isDoubleStar ? 2 : 1;
      }
    } else if (starPatIdx !== -1) {
      const starWasDouble = pLower[starPatIdx + 1] === "*";
      if (!starWasDouble && singleSegmentStar && tLower[starTextIdx] === "/") {
        return false;
      }
      pIdx = starPatIdx + (starWasDouble ? 2 : 1);
      starTextIdx += 1;
      tIdx = starTextIdx;
    } else {
      return false;
    }
  }

  while (pIdx < pLower.length && pLower[pIdx] === "*") {
    pIdx += 1;
  }
  return pIdx === pLower.length;
}

export interface CompiledIgnoreEntry {
  readonly negated: boolean;
  readonly matches: (posixRelPath: string) => boolean;
}

export function compileIgnoreRuleEntry(
  rawLine: string,
  allowNegation: boolean,
): CompiledIgnoreEntry | null {
  let line = rawLine.trim();
  if (line.length === 0 || line.startsWith("#") || line.length > 256) {
    return null;
  }
  let negated = false;
  if (line.startsWith("!")) {
    if (!allowNegation) return null;
    negated = true;
    line = line.slice(1).trim();
    if (line.length === 0) return null;
  }
  const normalized = line
    .replaceAll("\\", "/")
    .replace(/\*{3,}/gu, "**")
    .replace(/(?:\/\*\*)+(?=\/|$)/gu, "/**");
  const dirOnly = normalized.endsWith("/");
  const core = dirOnly ? normalized.slice(0, -1) : normalized;
  const anchored = core.startsWith("/");
  const cleaned = anchored ? core.slice(1) : core;
  if (cleaned.length === 0) return null;

  const hasSlash = anchored || cleaned.includes("/");
  const cleanedVariants = expandOptionalDoubleStarVariants(cleaned);

  return {
    negated,
    matches: (posixRelPath: string) => {
      const target = posixRelPath.replace(/^\/+/u, "");
      if (!hasSlash) {
        for (const variant of cleanedVariants) {
          if (matchWildcardSegment(variant, target, true)) return true;
          if (matchWildcardSegment(`${variant}/**`, target, false)) return true;
          if (!dirOnly && matchWildcardSegment(`**/${variant}`, target, false)) return true;
          if (matchWildcardSegment(`**/${variant}/**`, target, false)) return true;
        }
        return false;
      }
      for (const variant of cleanedVariants) {
        if (matchWildcardSegment(variant, target, false)) return true;
        if (matchWildcardSegment(`${variant}/**`, target, false)) return true;
      }
      return false;
    },
  };
}

export function compileIgnoreFileMatcher(
  filePath: string,
  options?: { readonly allowNegation?: boolean },
): (posixRelPath: string) => boolean {
  if (!NodeFS.existsSync(filePath)) {
    return () => false;
  }
  let content = "";
  try {
    content = NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return () => false;
  }
  const allowNegation = options?.allowNegation ?? false;
  const entries: Array<CompiledIgnoreEntry> = [];
  for (const rawLine of content.split(/\r?\n/u).slice(0, 1_000)) {
    const compiled = compileIgnoreRuleEntry(rawLine, allowNegation);
    if (compiled !== null) entries.push(compiled);
  }
  if (entries.length === 0) return () => false;
  return (posixRelPath: string) => {
    let ignored = false;
    for (const entry of entries) {
      if (entry.matches(posixRelPath)) {
        ignored = !entry.negated;
      }
    }
    return ignored;
  };
}

export function normalizeWorkspaceRelativePath(rawRelPath: string): string | null {
  const trimmed = rawRelPath.trim();
  const slashReplaced = trimmed.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (
    slashReplaced.length === 0 ||
    slashReplaced.length > 1024 ||
    /[\u0000-\u001f]/u.test(slashReplaced) ||
    slashReplaced.startsWith("/") ||
    slashReplaced.endsWith("/") ||
    isNetworkPath(trimmed) ||
    /^[a-z]:/iu.test(slashReplaced)
  ) {
    return null;
  }
  const posix = NodePath.posix.normalize(slashReplaced);
  if (
    posix.length === 0 ||
    posix === "." ||
    posix === ".." ||
    posix.startsWith("../") ||
    posix.startsWith("/")
  ) {
    return null;
  }
  const segments = posix.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes("..")) {
    return null;
  }
  return segments.join("/");
}

export function isSensitiveRelativePath(posixRelPath: string): boolean {
  const segments = posixRelPath.split("/");
  const basename = segments[segments.length - 1] ?? "";
  if (SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(basename))) {
    return true;
  }
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(posixRelPath))) {
    return true;
  }
  return false;
}

export async function validateAndResolveWorkspaceRoot(input: {
  readonly rawCwd: string | undefined;
  readonly defaultCwd?: string;
  readonly assertAllowedWorkspace?: (realRoot: string) => Promise<boolean>;
  readonly pathService?: Path.Path;
  readonly disableBoundaryGuard?: boolean;
}): Promise<string> {
  const rawCwd = input.rawCwd?.trim() || input.defaultCwd?.trim() || "";
  if (rawCwd.length === 0) {
    throw new CodeIndexError({
      code: "WORKSPACE_CWD_REQUIRED",
      detail: "Workspace root cwd is required for code indexing.",
      httpStatus: 400,
    });
  }
  if (/[\u0000-\u001f]/u.test(rawCwd) || isNetworkPath(rawCwd) || !NodePath.isAbsolute(rawCwd)) {
    throw new CodeIndexError({
      code: "WORKSPACE_INVALID_PATH",
      detail: `Rejected non-local or invalid workspace path '${rawCwd}'.`,
      httpStatus: 403,
    });
  }
  if (!NodeFS.existsSync(rawCwd)) {
    throw new CodeIndexError({
      code: "WORKSPACE_NOT_FOUND",
      detail: `Workspace directory does not exist: '${rawCwd}'.`,
      httpStatus: 404,
    });
  }
  let stat: NodeFS.Stats;
  let realRoot: string;
  try {
    stat = NodeFS.lstatSync(rawCwd);
    realRoot = NodeFS.realpathSync(rawCwd);
  } catch {
    throw new CodeIndexError({
      code: "WORKSPACE_UNREADABLE",
      detail: `Failed to inspect workspace directory '${rawCwd}'.`,
      httpStatus: 403,
    });
  }
  if (isNetworkPath(realRoot)) {
    throw new CodeIndexError({
      code: "WORKSPACE_INVALID_PATH",
      detail: `Rejected non-local resolved workspace path '${realRoot}'.`,
      httpStatus: 403,
    });
  }
  if (!stat.isDirectory() && !NodeFS.statSync(realRoot).isDirectory()) {
    throw new CodeIndexError({
      code: "WORKSPACE_NOT_DIRECTORY",
      detail: `Workspace path is not a directory: '${rawCwd}'.`,
      httpStatus: 400,
    });
  }
  const pathCheck = (input.pathService ?? NodePath) as unknown as Path.Path;
  if (isFilesystemRoot(realRoot, pathCheck)) {
    throw new CodeIndexError({
      code: "WORKSPACE_ROOT_REFUSED",
      detail: `Refused to index filesystem root '${realRoot}'.`,
      httpStatus: 403,
    });
  }
  if (input.disableBoundaryGuard !== true && input.assertAllowedWorkspace) {
    const allowed = await input.assertAllowedWorkspace(realRoot);
    if (!allowed) {
      throw new CodeIndexError({
        code: "WORKSPACE_UNAUTHORIZED",
        detail: `Workspace '${realRoot}' is outside registered Zain workspaces.`,
        httpStatus: 403,
      });
    }
  }
  return realRoot;
}

export function isSafeConfinedFile(
  realRoot: string,
  posixRelPath: string,
  pathService?: Path.Path,
  realDirCache?: Map<string, boolean>,
): boolean {
  const joined = NodePath.join(realRoot, ...posixRelPath.split("/"));
  try {
    const lstat = NodeFS.lstatSync(joined);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return false;
    }
    const pathImpl = (pathService ?? NodePath) as unknown as Path.Path;
    if (realDirCache !== undefined) {
      const parentDir = NodePath.dirname(joined);
      let parentConfined = realDirCache.get(parentDir);
      if (parentConfined === undefined) {
        const realParent = NodeFS.realpathSync(parentDir);
        parentConfined = isWithinRoot(pathImpl, realParent, realRoot);
        realDirCache.set(parentDir, parentConfined);
      }
      return parentConfined;
    }
    const realTarget = NodeFS.realpathSync(joined);
    return isWithinRoot(pathImpl, realTarget, realRoot);
  } catch {
    return false;
  }
}

export interface WorkspaceIgnorePolicy {
  readonly realRoot: string;
  readonly zainIgnorePath: string | null;
  readonly hasGitRepo: boolean;
  readonly isPathExcludedSync: (posixRelPath: string) => boolean;
}

export function loadWorkspaceIgnorePolicy(
  realRoot: string,
  options?: { readonly disableIgnoreFilterGuard?: boolean },
): WorkspaceIgnorePolicy {
  if (options?.disableIgnoreFilterGuard === true) {
    return {
      realRoot,
      zainIgnorePath: null,
      hasGitRepo: false,
      isPathExcludedSync: () => false,
    };
  }
  const zainIgnoreCandidate = NodePath.join(realRoot, ".zainignore");
  const zainIgnorePath = NodeFS.existsSync(zainIgnoreCandidate) ? zainIgnoreCandidate : null;
  const gitIgnorePath = NodePath.join(realRoot, ".gitignore");
  const matchesZainIgnore = zainIgnorePath ? compileIgnoreFileMatcher(zainIgnorePath) : () => false;
  const matchesGitIgnore = compileIgnoreFileMatcher(gitIgnorePath, { allowNegation: true });
  const hasGitRepo = NodeFS.existsSync(NodePath.join(realRoot, ".git"));

  return {
    realRoot,
    zainIgnorePath,
    hasGitRepo,
    isPathExcludedSync: (posixRelPath: string) =>
      isSensitiveRelativePath(posixRelPath) ||
      matchesZainIgnore(posixRelPath) ||
      matchesGitIgnore(posixRelPath),
  };
}

export async function filterGitIgnoredBatch(
  realRoot: string,
  posixPaths: ReadonlyArray<string>,
  executor: CodeIndexProcessExecutor,
  options?: { readonly disableIgnoreFilterGuard?: boolean },
): Promise<ReadonlySet<string>> {
  const ignored = new Set<string>();
  if (
    options?.disableIgnoreFilterGuard === true ||
    posixPaths.length === 0 ||
    !NodeFS.existsSync(NodePath.join(realRoot, ".git"))
  ) {
    return ignored;
  }

  for (let offset = 0; offset < posixPaths.length; offset += GIT_CHECK_IGNORE_CHUNK_SIZE) {
    const chunk = posixPaths.slice(offset, offset + GIT_CHECK_IGNORE_CHUNK_SIZE);
    const stdin = `${chunk.join("\0")}\0`;
    try {
      const res = await executor.exec({
        command: "git",
        args: ["-C", realRoot, "check-ignore", "-z", "--stdin"],
        cwd: realRoot,
        stdin,
        timeoutMs: GIT_CHECK_IGNORE_TIMEOUT_MS,
      });
      if (res.timedOut || res.exitCode === null) continue;
      // git check-ignore exits 0 (matches), 1 (no matches), or 128 (not a git repo).
      if (res.exitCode === 0 && res.stdout.length > 0) {
        for (const entry of res.stdout.split("\0")) {
          const normalized = normalizeWorkspaceRelativePath(entry);
          if (normalized !== null) ignored.add(normalized);
        }
      }
    } catch {
      // Git absent or unreadable; rely on ripgrep --no-require-git + compiled rules.
    }
  }
  return ignored;
}
