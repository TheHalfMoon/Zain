// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";

export const CORE_LEDGER_PROTECTED_FILENAMES = [
  "zain-ledger.sqlite3",
  "zain-ledger.sqlite3-wal",
  "zain-ledger.sqlite3-shm",
  "fencing_epoch",
  "zain-core.lock",
  "effect_receipts.jsonl",
] as const;

/** Test-only bypass flags for `C-16` (`LED-06` / `PH-01`) mutation controls; zero production callers. */
export interface ProviderContainmentBypassFlags {
  readonly skipDataRootProviderFloor?: boolean | undefined;
  readonly skipOutOfWorktreeProviderFloor?: boolean | undefined;
  readonly skipProcessHostContainment?: boolean | undefined;
}

export class ProviderContainmentBypassService extends Context.Service<
  ProviderContainmentBypassService,
  ProviderContainmentBypassFlags
>()("zain/security/ProviderContainmentFloor/ProviderContainmentBypassService") {}

export function stripWin32DevicePrefix(rawPath: string): string {
  if (rawPath.startsWith("\\\\?\\UNC\\") || rawPath.startsWith("\\??\\UNC\\")) {
    return `\\\\${rawPath.slice(8)}`;
  }
  if (rawPath.startsWith("\\\\?\\") || rawPath.startsWith("\\??\\") || rawPath.startsWith("//?/")) {
    return rawPath.slice(4);
  }
  return rawPath;
}

function selectPathImpl(rawPath: string, platform: NodeJS.Platform): typeof NodePath.win32 {
  const cleaned = stripWin32DevicePrefix(rawPath.trim());
  const useWin = platform === "win32" || /^[a-z]:/iu.test(cleaned) || cleaned.includes("\\");
  return useWin ? NodePath.win32 : NodePath.posix;
}

/**
 * Canonicalize a path using `realpathSync.native` on the deepest existing ancestor (and resolving
 * dangling symlinks/junctions up to 8 hops), restoring non-existent trailing segments cleanly.
 */
export function canonicalizePathSync(
  rawPath: string,
  platform: NodeJS.Platform,
  hopsRemaining = 8,
): string {
  const cleaned = stripWin32DevicePrefix(rawPath.trim());
  const pathImpl = selectPathImpl(cleaned, platform);
  const resolved = pathImpl.resolve(cleaned);
  let cursor = resolved;
  const suffix: Array<string> = [];

  for (;;) {
    try {
      const realBase = stripWin32DevicePrefix(NodeFS.realpathSync.native(cursor));
      return suffix.length === 0 ? realBase : pathImpl.join(realBase, ...suffix.reverse());
    } catch {
      if (hopsRemaining > 0) {
        try {
          NodeFS.lstatSync(cursor);
          const linkTarget = NodeFS.readlinkSync(cursor);
          const nextTarget = pathImpl.isAbsolute(linkTarget)
            ? linkTarget
            : pathImpl.resolve(pathImpl.dirname(cursor), linkTarget);
          const resolvedTarget = canonicalizePathSync(nextTarget, platform, hopsRemaining - 1);
          return suffix.length === 0
            ? resolvedTarget
            : pathImpl.join(resolvedTarget, ...suffix.reverse());
        } catch {
          // Entry does not exist (or cannot be readlink'd): walk to parent directory.
        }
      }
      const parent = pathImpl.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      suffix.push(pathImpl.basename(cursor));
      cursor = parent;
    }
  }
}

export function normalizePathForCompare(rawPath: string, platform: NodeJS.Platform): string {
  const cleaned = stripWin32DevicePrefix(rawPath.trim());
  const useWin = platform === "win32" || /^[a-z]:/iu.test(cleaned) || cleaned.includes("\\");
  const pathImpl = useWin ? NodePath.win32 : NodePath.posix;
  const resolved = pathImpl.resolve(cleaned);
  const root = pathImpl.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/u, "") : resolved;
  const slashNormalized = trimmed.replace(/\\/gu, "/");
  return useWin ? slashNormalized.toLowerCase() : slashNormalized;
}

/** Return deduplicated [lexicalNorm, canonicalNorm] forms so symlink/junction aliases cannot hide targets. */
export function comparablePathVariants(
  rawPath: string,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const lexical = normalizePathForCompare(rawPath, platform);
  const canonical = normalizePathForCompare(canonicalizePathSync(rawPath, platform), platform);
  return lexical === canonical ? [lexical] : [lexical, canonical];
}

export function isEqualOrNested(parentNorm: string, childNorm: string): boolean {
  if (parentNorm === childNorm) return true;
  if (parentNorm.endsWith("/")) {
    return childNorm.startsWith(parentNorm);
  }
  return childNorm.startsWith(`${parentNorm}/`);
}

function normalizeCommandFragment(raw: string, platform: NodeJS.Platform): string {
  const slashNormalized = stripWin32DevicePrefix(raw.trim()).replace(/\\/gu, "/");
  return platform === "win32" || /^[a-z]:/iu.test(slashNormalized)
    ? slashNormalized.toLowerCase()
    : slashNormalized;
}

function extractCommandPathCandidates(
  commandText: string,
  workspaceRoot: string | null | undefined,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const results: Array<string> = [];
  const tokenRegex = /"([^"]*)"|'([^']*)'|([^\s]+)/gu;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(commandText)) !== null) {
    const rawToken = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (rawToken.length === 0) continue;
    const candidates = [rawToken];
    const eqIdx = rawToken.indexOf("=");
    if (eqIdx > 0 && eqIdx + 1 < rawToken.length) {
      candidates.push(rawToken.slice(eqIdx + 1));
    }
    for (const part of candidates) {
      const cleaned = stripWin32DevicePrefix(part.replace(/^['"]|['"]$/gu, "").trim());
      if (cleaned.length === 0) continue;
      if (
        cleaned.includes("/") ||
        cleaned.includes("\\") ||
        cleaned.includes("..") ||
        cleaned.includes("~") ||
        /^[a-z]:/iu.test(cleaned)
      ) {
        const pathImpl = selectPathImpl(cleaned, platform);
        if (
          workspaceRoot !== undefined &&
          workspaceRoot !== null &&
          workspaceRoot.trim().length > 0 &&
          !pathImpl.isAbsolute(cleaned)
        ) {
          results.push(pathImpl.resolve(workspaceRoot, cleaned));
        } else {
          results.push(cleaned);
        }
      }
    }
  }
  return results;
}

/**
 * Returns true if `candidatePathOrCommand` targets or overlaps Core `dataRoot` or
 * contains references to protected Core ledger files or `ZAIN_CORE_DATA_ROOT` (`LED-06`).
 */
export function isTargetTouchingDataRoot(
  candidatePathOrCommand: string,
  dataRoot: string | undefined,
  platform: NodeJS.Platform,
  workspaceRoot?: string | null,
): boolean {
  if (candidatePathOrCommand.trim().length === 0) return false;
  const candidateCmdNorm = normalizeCommandFragment(candidatePathOrCommand, platform);
  for (const filename of CORE_LEDGER_PROTECTED_FILENAMES) {
    if (candidateCmdNorm.includes(filename)) {
      return true;
    }
  }
  if (
    /(?:\$\{?ZAIN_CORE_DATA_ROOT\}?|%ZAIN_CORE_DATA_ROOT%|\$env:ZAIN_CORE_DATA_ROOT\b)/iu.test(
      candidatePathOrCommand,
    )
  ) {
    return true;
  }
  if (dataRoot === undefined || dataRoot.trim().length === 0) {
    return false;
  }
  const dataRootVariants = comparablePathVariants(dataRoot, platform);
  for (const drNorm of dataRootVariants) {
    if (drNorm.length > 0 && candidateCmdNorm.includes(drNorm)) {
      return true;
    }
  }

  const candidatePaths = [
    candidatePathOrCommand,
    ...extractCommandPathCandidates(candidatePathOrCommand, workspaceRoot, platform),
  ];
  for (const candidate of candidatePaths) {
    for (const candidateNorm of comparablePathVariants(candidate, platform)) {
      for (const drNorm of dataRootVariants) {
        if (isEqualOrNested(drNorm, candidateNorm) || isEqualOrNested(candidateNorm, drNorm)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Build Claude Code native `permissions.deny` rules and confine `additionalDirectories`
 * so mediated turns keep `dataRoot` / Core ledger files denied (`LED-06`).
 */
export function buildClaudeContainmentProfile(input: {
  readonly workspaceRoot: string | null;
  readonly dataRoot?: string | undefined;
  readonly mediated: boolean;
  readonly additionalDirectories: ReadonlyArray<string>;
  readonly allowedSystemDirectories?: ReadonlyArray<string> | undefined;
  readonly platform: NodeJS.Platform;
  readonly bypass?: ProviderContainmentBypassFlags | undefined;
}): {
  readonly denyRules: ReadonlyArray<string>;
  readonly additionalDirectories: ReadonlyArray<string>;
} {
  if (!input.mediated) {
    return {
      denyRules: [],
      additionalDirectories: [...input.additionalDirectories],
    };
  }

  const denyRules: Array<string> = [];
  if (input.bypass?.skipDataRootProviderFloor !== true) {
    const globPatterns: Array<string> = [];
    const bashPatterns: Array<string> = ["*ZAIN_CORE_DATA_ROOT*"];
    if (input.dataRoot !== undefined && input.dataRoot.trim().length > 0) {
      const pathImpl = selectPathImpl(input.dataRoot, input.platform);
      const rawRoots = Array.from(
        new Set([
          stripWin32DevicePrefix(pathImpl.resolve(input.dataRoot.trim())).replace(/[\\/]+$/u, ""),
          stripWin32DevicePrefix(
            canonicalizePathSync(input.dataRoot.trim(), input.platform),
          ).replace(/[\\/]+$/u, ""),
        ]),
      );
      for (const root of rawRoots) {
        if (root.length === 0) continue;
        const posixForm = root.replace(/\\/gu, "/");
        const nativeForm = root.replace(/\//gu, "\\");
        globPatterns.push(`${posixForm}/**`);
        bashPatterns.push(`*${posixForm}*`);
        if (nativeForm !== posixForm) {
          globPatterns.push(`${nativeForm}/**`);
          bashPatterns.push(`*${nativeForm}*`);
        }
      }
    }
    for (const filename of CORE_LEDGER_PROTECTED_FILENAMES) {
      globPatterns.push(`**/${filename}`);
      bashPatterns.push(`*${filename}*`);
    }
    const uniqueGlobs = Array.from(new Set(globPatterns));
    for (const toolName of [
      "Read",
      "Edit",
      "Write",
      "MultiEdit",
      "NotebookEdit",
      "Glob",
      "Grep",
      "LS",
    ] as const) {
      for (const pattern of uniqueGlobs) {
        denyRules.push(`${toolName}(${pattern})`);
      }
    }
    for (const pattern of Array.from(new Set(bashPatterns))) {
      denyRules.push(`Bash(${pattern})`);
    }
  }

  const workspaceVariants =
    input.workspaceRoot !== null && input.workspaceRoot.trim().length > 0
      ? comparablePathVariants(input.workspaceRoot, input.platform)
      : [];
  const allowedSystemNorms = (input.allowedSystemDirectories ?? [])
    .filter((entry) => entry.trim().length > 0)
    .flatMap((entry) => comparablePathVariants(entry, input.platform));

  const filteredDirectories = input.additionalDirectories.filter((dir) => {
    if (dir.trim().length === 0) return false;
    if (
      input.bypass?.skipDataRootProviderFloor !== true &&
      isTargetTouchingDataRoot(dir, input.dataRoot, input.platform, input.workspaceRoot)
    ) {
      return false;
    }
    if (input.bypass?.skipOutOfWorktreeProviderFloor !== true && workspaceVariants.length > 0) {
      const dirVariants = comparablePathVariants(dir, input.platform);
      const insideWorkspace = dirVariants.every((dirNorm) =>
        workspaceVariants.some((wsNorm) => isEqualOrNested(wsNorm, dirNorm)),
      );
      const isAllowedSystemDir = dirVariants.every((dirNorm) =>
        allowedSystemNorms.some((sys) => isEqualOrNested(sys, dirNorm)),
      );
      if (!insideWorkspace && !isAllowedSystemDir) {
        return false;
      }
    }
    return true;
  });

  return {
    denyRules,
    additionalDirectories: filteredDirectories,
  };
}

export type ProviderContainmentVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "data_root_floor" | "out_of_worktree_floor";
      readonly detail: string;
    };

/**
 * Evaluate runtime tool/command requests against `C-16` (`LED-06`) containment floor:
 * - Always hard-denies reading, writing, or executing commands touching `dataRoot` or ledger files.
 * - Hard-denies out-of-worktree writes in mediated mode unless an explicit out-of-worktree grant is active.
 */
export function evaluateProviderToolContainment(input: {
  readonly toolKind: "read" | "write" | "exec";
  readonly targetPaths?: ReadonlyArray<string> | undefined;
  readonly commandText?: string | undefined;
  readonly workspaceRoot: string | null;
  readonly dataRoot?: string | undefined;
  readonly mediated: boolean;
  readonly hasOutOfWorktreeGrant?: boolean | undefined;
  readonly platform: NodeJS.Platform;
  readonly bypass?: ProviderContainmentBypassFlags | undefined;
}): ProviderContainmentVerdict {
  if (!input.mediated) {
    return { allowed: true };
  }

  const workspaceVariants =
    input.workspaceRoot !== null && input.workspaceRoot.trim().length > 0
      ? comparablePathVariants(input.workspaceRoot, input.platform)
      : null;

  const resolveCandidate = (rawPath: string): string => {
    const cleaned = stripWin32DevicePrefix(rawPath.trim());
    const pathImpl = selectPathImpl(cleaned, input.platform);
    if (
      input.workspaceRoot !== null &&
      input.workspaceRoot.trim().length > 0 &&
      !pathImpl.isAbsolute(cleaned)
    ) {
      return pathImpl.resolve(input.workspaceRoot, cleaned);
    }
    return cleaned;
  };

  if (input.bypass?.skipDataRootProviderFloor !== true) {
    if (
      input.commandText !== undefined &&
      isTargetTouchingDataRoot(
        input.commandText,
        input.dataRoot,
        input.platform,
        input.workspaceRoot,
      )
    ) {
      return {
        allowed: false,
        reason: "data_root_floor",
        detail: `LED-06 denied mediated command touching Core data root or protected ledger files: '${input.commandText}'.`,
      };
    }
    for (const candidate of input.targetPaths ?? []) {
      const resolved = resolveCandidate(candidate);
      if (isTargetTouchingDataRoot(resolved, input.dataRoot, input.platform, input.workspaceRoot)) {
        return {
          allowed: false,
          reason: "data_root_floor",
          detail: `LED-06 denied mediated tool target inside Core data root or protected ledger files: '${candidate}'.`,
        };
      }
    }
  }

  if (
    input.toolKind === "write" &&
    input.hasOutOfWorktreeGrant !== true &&
    input.bypass?.skipOutOfWorktreeProviderFloor !== true
  ) {
    for (const candidate of input.targetPaths ?? []) {
      if (workspaceVariants === null) {
        return {
          allowed: false,
          reason: "out_of_worktree_floor",
          detail: `C-16 denied mediated write to '${candidate}' without an active workspace root.`,
        };
      }
      const resolved = resolveCandidate(candidate);
      const targetVariants = comparablePathVariants(resolved, input.platform);
      const inside = targetVariants.every((targetNorm) =>
        workspaceVariants.some((wsNorm) => isEqualOrNested(wsNorm, targetNorm)),
      );
      if (!inside) {
        return {
          allowed: false,
          reason: "out_of_worktree_floor",
          detail: `C-16 denied mediated write outside active workspace '${input.workspaceRoot}': '${candidate}'.`,
        };
      }
    }
  }

  return { allowed: true };
}

export interface CodexSandboxPolicyLike {
  readonly type: string;
  readonly writableRoots?: ReadonlyArray<string>;
}

export type ConfineCodexSandboxResult<T extends CodexSandboxPolicyLike | null | undefined> =
  | { readonly allowed: true; readonly sandboxPolicy: T | { readonly type: "readOnly" } }
  | { readonly allowed: false; readonly detail: string };

/**
 * Confine Codex `sandboxPolicy` and `cwd` against `dataRoot` and out-of-worktree `writableRoots` (`LED-06`).
 */
export function confineCodexSandboxPolicy<
  T extends CodexSandboxPolicyLike | null | undefined,
>(input: {
  readonly sandboxPolicy: T;
  readonly cwd: string | null | undefined;
  readonly dataRoot?: string | undefined;
  readonly mediated: boolean;
  readonly platform: NodeJS.Platform;
  readonly bypass?: ProviderContainmentBypassFlags | undefined;
}): ConfineCodexSandboxResult<T> {
  if (!input.mediated) {
    return { allowed: true, sandboxPolicy: input.sandboxPolicy };
  }

  const trimmedCwd = input.cwd?.trim();
  const hasCwd = trimmedCwd !== undefined && trimmedCwd.length > 0;
  const cwdTouchesDataRoot =
    hasCwd &&
    input.bypass?.skipDataRootProviderFloor !== true &&
    isTargetTouchingDataRoot(trimmedCwd, input.dataRoot, input.platform, trimmedCwd);

  if (hasCwd && input.dataRoot !== undefined && input.dataRoot.trim().length > 0) {
    const cwdVariants = comparablePathVariants(trimmedCwd, input.platform);
    const dataVariants = comparablePathVariants(input.dataRoot, input.platform);
    if (
      input.bypass?.skipDataRootProviderFloor !== true &&
      cwdVariants.some((cwdNorm) =>
        dataVariants.some((dataNorm) => isEqualOrNested(dataNorm, cwdNorm)),
      )
    ) {
      return {
        allowed: false,
        detail: `LED-06 refused Codex session cwd inside Core data root '${input.dataRoot}': '${trimmedCwd}'.`,
      };
    }
  }

  if (input.sandboxPolicy == null || input.sandboxPolicy.type !== "workspaceWrite") {
    return { allowed: true, sandboxPolicy: input.sandboxPolicy };
  }

  if (cwdTouchesDataRoot) {
    // If cwd is an ancestor of dataRoot, workspaceWrite would make dataRoot writable; downgrade to readOnly.
    return {
      allowed: true,
      sandboxPolicy: { type: "readOnly" as const },
    };
  }

  const cwdVariants = hasCwd ? comparablePathVariants(trimmedCwd, input.platform) : [];
  const normalizedCwd = cwdVariants[0] ?? null;
  const existingRoots = input.sandboxPolicy.writableRoots ?? [];
  const filteredRoots = existingRoots.filter((root) => {
    if (root.trim().length === 0) return false;
    if (
      input.bypass?.skipDataRootProviderFloor !== true &&
      isTargetTouchingDataRoot(root, input.dataRoot, input.platform, trimmedCwd)
    ) {
      return false;
    }
    if (input.bypass?.skipOutOfWorktreeProviderFloor !== true && cwdVariants.length > 0) {
      const rootVariants = comparablePathVariants(root, input.platform);
      const insideCwd = rootVariants.every((rootNorm) =>
        cwdVariants.some((wsNorm) => isEqualOrNested(wsNorm, rootNorm)),
      );
      if (!insideCwd) {
        return false;
      }
    }
    return true;
  });

  const confinedRoots =
    hasCwd && filteredRoots.length === 0 && input.bypass?.skipOutOfWorktreeProviderFloor !== true
      ? [trimmedCwd]
      : hasCwd &&
          input.bypass?.skipOutOfWorktreeProviderFloor !== true &&
          !filteredRoots.some((r) => normalizePathForCompare(r, input.platform) === normalizedCwd)
        ? [trimmedCwd, ...filteredRoots]
        : filteredRoots;

  return {
    allowed: true,
    sandboxPolicy: {
      ...input.sandboxPolicy,
      ...(input.sandboxPolicy.writableRoots !== undefined || confinedRoots.length > 0
        ? { writableRoots: confinedRoots }
        : {}),
    } as T,
  };
}
