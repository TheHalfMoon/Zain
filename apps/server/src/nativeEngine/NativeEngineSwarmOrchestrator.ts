/**
 * Parallel git-worktree swarm orchestrator backed by `zain-engine` DAG/file-scope locks,
 * `SwarmResourceGovernor`, `ModelRouteGate` (`Z-11`/`POL-03`), and `GitVcsDriver`.
 */

import type { ModelRoleKind } from "@thehalfmoon/contracts";
import type { DeskGateCaller, DeskGateEffectAuth } from "@thehalfmoon/deskgate";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Path from "effect/Path";

import {
  layerFromRegistry,
  type AuthorizeBeforeNetworkInput,
  ModelRouteGate,
} from "../modelGateway/ModelRouteGate.ts";
import type { ModelRouteRegistry, TaskCapabilityNeed } from "../modelGateway/ModelRouteRegistry.ts";
import {
  canonicalizeModelSlugTs,
  type RoleRouteCandidate,
} from "../modelGateway/RoleRoutePinning.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  runNativeEngineAgentLoop,
  type NativeEngineAgentLoopResult,
} from "./NativeEngineAgentLoop.ts";
import { NativeEngineError, NativeEngineService } from "./NativeEngineService.ts";
import {
  completeSwarmTask,
  getSwarmStatus,
  spawnSwarmWorker,
  submitSwarmPlan,
} from "./NativeEngineSwarmCoordinator.ts";
import {
  resolveSwarmConcurrency,
  sampleSwarmResourceUsage,
  type SwarmConcurrencyDecision,
  type SwarmConcurrencyOptions,
  type SwarmResourceSample,
} from "./SwarmResourceGovernor.ts";

export type SwarmAgentRole = "architecture" | "implementer" | "reviewer" | "tester" | "security";

export function mapSwarmRoleToModelRole(role: SwarmAgentRole): ModelRoleKind {
  return role === "reviewer" || role === "security" ? "reviewer" : "builder";
}

export function isReadOnlySwarmRole(role: SwarmAgentRole): boolean {
  return role === "architecture" || role === "reviewer" || role === "security";
}

export interface SwarmExecutionTaskSpec {
  readonly id: string;
  readonly role: SwarmAgentRole;
  readonly content: string;
  readonly prompt: string;
  readonly priority?: string | undefined;
  readonly subsystem?: string | undefined;
  readonly fileScope: ReadonlyArray<string>;
  readonly blockedBy?: ReadonlyArray<string> | undefined;
  readonly driverKind: string;
  readonly model: string;
  readonly endpointUrl: string;
  readonly routeAuth: AuthorizeBeforeNetworkInput;
  readonly providerLabel?: string | undefined;
  readonly schemaDialect?: string | undefined;
  readonly bearerToken?: string | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly accountRef?: string | undefined;
  readonly routeIdOverride?: string | undefined;
  readonly builderCandidate?: RoleRouteCandidate | undefined;
  readonly reviewerCandidate?: RoleRouteCandidate | undefined;
  readonly requiredCapabilities?: ReadonlyArray<TaskCapabilityNeed> | undefined;
  readonly maxSteps?: number | undefined;
  readonly toolTimeoutMs?: number | undefined;
}

export interface RunMultiAgentSwarmInput {
  readonly coordinatorSessionId: string;
  readonly repoRoot: string;
  readonly baseBranch: string;
  readonly worktreesRoot: string;
  readonly caller: DeskGateCaller;
  readonly auth?: DeskGateEffectAuth | undefined;
  readonly tasks: ReadonlyArray<SwarmExecutionTaskSpec>;
  readonly registry?: ModelRouteRegistry | undefined;
  readonly concurrencyOptions?: SwarmConcurrencyOptions | undefined;
  readonly cleanupWorktrees?: boolean | undefined;
  readonly maxWaves?: number | undefined;
}

export interface SwarmTaskExecutionOutcome {
  readonly taskId: string;
  readonly role: SwarmAgentRole;
  readonly status: "completed" | "failed";
  readonly workerSessionId: string | null;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly changedFiles: ReadonlyArray<string>;
  readonly outOfScopePaths: ReadonlyArray<string>;
  readonly commitSha: string | null;
  readonly integrated: boolean;
  readonly finalText: string;
  readonly error?: string | undefined;
  readonly agentResult?: NativeEngineAgentLoopResult | undefined;
}

export interface MultiAgentSwarmResult {
  readonly coordinatorSessionId: string;
  readonly planVersion: number;
  readonly wavesExecuted: number;
  readonly peakParallelWorkers: number;
  readonly fileCollisions: number;
  readonly concurrencyDecision: SwarmConcurrencyDecision;
  readonly taskOutcomes: ReadonlyArray<SwarmTaskExecutionOutcome>;
  readonly integratedFiles: ReadonlyArray<string>;
  readonly blockedByFailureTaskIds: ReadonlyArray<string>;
  readonly resources: {
    readonly before: SwarmResourceSample;
    readonly peak: SwarmResourceSample;
    readonly after: SwarmResourceSample;
  };
}

export interface WorktreeScopeCheckResult {
  readonly ok: boolean;
  readonly outOfScopePaths: ReadonlyArray<string>;
  readonly reason?: string | undefined;
}

function generateRunToken(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeIdentifierSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : "task";
}

function applyAsciiCaseFold(value: string, caseInsensitive?: boolean): string {
  return caseInsensitive === true ? value.replace(/[A-Z]/g, (ch) => ch.toLowerCase()) : value;
}

export function normalizeRelativeRepoPath(
  raw: string,
  options: { readonly caseInsensitive?: boolean | undefined } = {},
): string | null {
  const unified = raw.replaceAll("\\", "/");
  if (
    unified.length === 0 ||
    unified.includes("\0") ||
    unified.startsWith("/") ||
    /^[a-zA-Z]:/.test(unified)
  ) {
    return null;
  }
  const parts: string[] = [];
  for (const seg of unified.split("/")) {
    if (seg.length === 0 || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(applyAsciiCaseFold(seg, options.caseInsensitive));
  }
  return parts.length === 0 ? null : parts.join("/");
}

export function normalizeScopePattern(
  raw: string,
  options: { readonly caseInsensitive?: boolean | undefined } = {},
): string | null {
  const unified = raw.trim().replaceAll("\\", "/");
  if (
    unified.length === 0 ||
    unified.includes("\0") ||
    unified.startsWith("/") ||
    /^[a-zA-Z]:/.test(unified)
  ) {
    return null;
  }
  if (unified === "." || unified === "./" || unified === "**") {
    return ".";
  }
  const parts: string[] = [];
  let sawParentTraversal = false;
  for (const seg of unified.split("/")) {
    if (seg.length === 0 || seg === ".") continue;
    if (seg === "..") {
      sawParentTraversal = true;
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    // Fail closed on bracket globs `[` which are ambiguous across platforms/engines.
    if (seg.includes("[")) {
      return null;
    }
    parts.push(applyAsciiCaseFold(seg, options.caseInsensitive));
  }
  if (parts.length === 0) {
    return sawParentTraversal ? null : ".";
  }
  return parts.join("/");
}

function matchGlobSegment(pattern: string, segment: string): boolean {
  if (pattern === "*" || pattern === "**") return true;
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < segment.length) {
    const pch = pattern[pi];
    if (pi < pattern.length && (pch === "?" || pch === segment[si])) {
      pi += 1;
      si += 1;
    } else if (pi < pattern.length && pch === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

function matchGlobSegments(
  scopeSegs: ReadonlyArray<string>,
  pathSegs: ReadonlyArray<string>,
): boolean {
  const m = scopeSegs.length;
  const n = pathSegs.length;
  const memo = new Map<number, boolean>();
  const dp = (si: number, pi: number): boolean => {
    const key = si * (n + 1) + pi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let res = false;
    if (si === m) {
      res = pi === n;
    } else if (scopeSegs[si] === "**") {
      res = dp(si + 1, pi) || (pi < n && dp(si, pi + 1));
    } else if (pi < n && matchGlobSegment(scopeSegs[si]!, pathSegs[pi]!)) {
      res = dp(si + 1, pi + 1);
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

export function isPathWithinFileScope(
  relPath: string,
  fileScope: ReadonlyArray<string>,
  options: { readonly caseInsensitive?: boolean | undefined } = {},
): boolean {
  const normPath = normalizeRelativeRepoPath(relPath, options);
  if (normPath === null) return false;
  const pathSegs = normPath.split("/");
  for (const rawPattern of fileScope) {
    const normScope = normalizeScopePattern(rawPattern, options);
    if (normScope === null) continue;
    if (normScope === ".") return true;
    const scopeSegs = normScope.split("/");
    const hasWildcard = scopeSegs.some((seg) => seg.includes("*") || seg.includes("?"));
    if (!hasWildcard) {
      if (normPath === normScope || normPath.startsWith(`${normScope}/`)) {
        return true;
      }
    } else if (matchGlobSegments(scopeSegs, pathSegs)) {
      return true;
    }
  }
  return false;
}

export function verifyWorktreeChangedFilesScope(
  changedFiles: ReadonlyArray<string>,
  fileScope: ReadonlyArray<string>,
  options: {
    readonly readOnlyRole: boolean;
    readonly caseInsensitive?: boolean | undefined;
  },
): WorktreeScopeCheckResult {
  if (changedFiles.length === 0) {
    return { ok: true, outOfScopePaths: [] };
  }
  if (options.readOnlyRole) {
    return {
      ok: false,
      outOfScopePaths: changedFiles,
      reason: `Read-only swarm role modified ${changedFiles.length} file(s): ${changedFiles.join(", ")}`,
    };
  }
  if (fileScope.length === 0) {
    return {
      ok: false,
      outOfScopePaths: changedFiles,
      reason: `Task with empty fileScope modified ${changedFiles.length} file(s): ${changedFiles.join(", ")}`,
    };
  }
  const outOfScope: string[] = [];
  for (const file of changedFiles) {
    if (!isPathWithinFileScope(file, fileScope, { caseInsensitive: options.caseInsensitive })) {
      outOfScope.push(file);
    }
  }
  if (outOfScope.length > 0) {
    return {
      ok: false,
      outOfScopePaths: outOfScope,
      reason: `Out-of-scope modification detected outside [${fileScope.join(", ")}]: ${outOfScope.join(", ")}`,
    };
  }
  return { ok: true, outOfScopePaths: [] };
}

export function parseGitStatusPorcelainZ(stdout: string): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  const entries = stdout.split("\0");
  const out: string[] = [];
  const seen = new Set<string>();
  const record = (raw: string | undefined) => {
    if (typeof raw !== "string" || raw.length === 0) return;
    const trimmed = raw.replaceAll("\\", "/");
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  for (let i = 0; i < entries.length; i += 1) {
    const token = entries[i];
    if (token === undefined || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const pathPart = token.slice(3);
    record(pathPart);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
      record(entries[i]);
    }
  }
  return out;
}

const SWARM_GIT_IDENTITY_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "Zain Swarm",
  GIT_AUTHOR_EMAIL: "swarm@zain.local",
  GIT_COMMITTER_NAME: "Zain Swarm",
  GIT_COMMITTER_EMAIL: "swarm@zain.local",
};

function buildWorkerRoleSystemPrompt(task: SwarmExecutionTaskSpec): string {
  const scopeDesc =
    isReadOnlySwarmRole(task.role) || task.fileScope.length === 0
      ? "READ-ONLY (no file modifications permitted)"
      : task.fileScope.join(", ");
  return [
    `Swarm Worker Role: ${task.role.toUpperCase()} (model role: ${mapSwarmRoleToModelRole(task.role)})`,
    `Task ID: ${task.id}`,
    `Task Goal: ${task.content}`,
    `Authorized File Scope: ${scopeDesc}`,
    "Only modify files within your authorized file scope inside your assigned worktree.",
  ].join("\n");
}

function summarizeTldr(prefix: string, detail: string): string {
  const clean = `${prefix}: ${detail}`.replace(/\s+/g, " ").trim();
  return clean.slice(0, 140);
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatExitCauseMessage<E>(cause: Cause.Cause<E>): string {
  return formatErrorMessage(Cause.squash(cause));
}

function toTaskRouteCandidate(task: SwarmExecutionTaskSpec): RoleRouteCandidate {
  const routeId = (
    task.routeIdOverride ??
    task.routeAuth.routeIdOverride ??
    `hosted:${task.driverKind}`
  ).trim();
  const effectiveAccount = task.accountRef ?? task.routeAuth.accountRef;
  return {
    routeId,
    providerFamily: task.driverKind,
    modelId: task.model,
    ...(task.endpointUrl ? { endpointUrl: task.endpointUrl } : {}),
    ...(effectiveAccount !== undefined ? { accountRef: effectiveAccount } : {}),
  };
}

function findIntraSwarmPol03PeerConflict(
  task: SwarmExecutionTaskSpec,
  builderTasks: ReadonlyArray<SwarmExecutionTaskSpec>,
  reviewerTasks: ReadonlyArray<SwarmExecutionTaskSpec>,
): string | null {
  const selfCand = toTaskRouteCandidate(task);
  const selfModel = canonicalizeModelSlugTs(selfCand.modelId);
  const peers = mapSwarmRoleToModelRole(task.role) === "reviewer" ? builderTasks : reviewerTasks;
  for (const peer of peers) {
    if (peer.id === task.id) continue;
    const peerCand = toTaskRouteCandidate(peer);
    const peerModel = canonicalizeModelSlugTs(peerCand.modelId);
    if (selfCand.routeId.toLowerCase() === peerCand.routeId.toLowerCase()) {
      return `POL03_SAME_ROUTE_ID: task "${task.id}" route "${selfCand.routeId}" matches peer "${peer.id}" route "${peerCand.routeId}"`;
    }
    if (selfModel === peerModel) {
      return `POL03_SAME_MODEL_ACROSS_ACCOUNTS: task "${task.id}" canonical model "${selfModel}" matches peer "${peer.id}" canonical model "${peerModel}"`;
    }
  }
  return null;
}

const READ_ONLY_SWARM_TOOLS = ["fs_read", "fs_list", "search_text", "find_files"];
const MUTATING_SWARM_TOOLS = ["fs_write", "exec"];

export function findDisallowedGitIndexEntries(stdout: string): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  const entries = stdout.split("\0");
  const bad: string[] = [];
  for (const entry of entries) {
    if (entry.length === 0) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx <= 0) continue;
    const meta = entry.slice(0, tabIdx);
    const filePath = entry.slice(tabIdx + 1);
    const mode = meta.split(/\s+/)[0] ?? "";
    if (mode === "120000" || mode === "160000") {
      bad.push(`${filePath} (git mode ${mode})`);
    }
  }
  return bad;
}

export const runMultiAgentSwarm = Effect.fn("NativeEngineSwarmOrchestrator.runMultiAgentSwarm")(
  function* (input: RunMultiAgentSwarmInput) {
    if (input.tasks.length === 0) {
      return yield* Effect.fail(
        new NativeEngineError("protocol_error", "runMultiAgentSwarm requires at least one task"),
      );
    }

    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const git = yield* GitVcsDriver;
    const engine = yield* NativeEngineService;
    const caseInsensitive = platform === "win32";
    const enginePid = engine.enginePid;

    const worktreesRootTrimmed = input.worktreesRoot.trim();
    if (
      worktreesRootTrimmed.length === 0 ||
      !path.isAbsolute(worktreesRootTrimmed) ||
      worktreesRootTrimmed.split(/[\\/]+/u).includes("..")
    ) {
      return yield* Effect.fail(
        new NativeEngineError(
          "core_denied",
          `Invalid worktreesRoot '${input.worktreesRoot}': must be an absolute path without traversal`,
        ),
      );
    }
    const resolvedWorktreesRoot = path.resolve(worktreesRootTrimmed);
    const repoRootResolved = path.resolve(input.repoRoot);

    const taskById = new Map<string, SwarmExecutionTaskSpec>();
    for (const task of input.tasks) {
      const id = task.id.trim();
      if (id.length === 0 || taskById.has(id)) {
        return yield* Effect.fail(
          new NativeEngineError("protocol_error", `Duplicate or empty swarm task id '${task.id}'`),
        );
      }
      taskById.set(id, task);
    }

    const baseBranchTrimmed = input.baseBranch.trim();
    if (baseBranchTrimmed.length === 0) {
      return yield* Effect.fail(
        new NativeEngineError(
          "protocol_error",
          "runMultiAgentSwarm requires a non-empty baseBranch",
        ),
      );
    }

    const headBranchRes = yield* git
      .execute({
        operation: "swarm-preflight-head-branch",
        cwd: repoRootResolved,
        args: ["symbolic-ref", "--short", "HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new NativeEngineError(
              "protocol_error",
              `Swarm git preflight HEAD check failed: ${err.message}`,
              err,
            ),
        ),
      );
    if (headBranchRes.exitCode !== 0 || headBranchRes.stdout.trim() !== baseBranchTrimmed) {
      const actualHead =
        headBranchRes.exitCode === 0 ? headBranchRes.stdout.trim() : "(detached HEAD)";
      return yield* Effect.fail(
        new NativeEngineError(
          "protocol_error",
          `Target repository '${repoRootResolved}' HEAD '${actualHead}' does not match baseBranch '${baseBranchTrimmed}'`,
        ),
      );
    }

    for (const conflictRef of ["CHERRY_PICK_HEAD", "MERGE_HEAD"] as const) {
      const refCheck = yield* git
        .execute({
          operation: `swarm-preflight-${conflictRef.toLowerCase()}`,
          cwd: repoRootResolved,
          args: ["rev-parse", "--verify", "-q", conflictRef],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new NativeEngineError(
                "protocol_error",
                `Swarm git preflight ${conflictRef} check failed: ${err.message}`,
                err,
              ),
          ),
        );
      if (refCheck.exitCode === 0) {
        return yield* Effect.fail(
          new NativeEngineError(
            "protocol_error",
            `Target repository '${repoRootResolved}' has an in-progress ${conflictRef} before swarm launch`,
          ),
        );
      }
    }

    const preStatus = yield* git
      .execute({
        operation: "swarm-preflight-status",
        cwd: repoRootResolved,
        args: ["status", "--porcelain", "-z", "-uall"],
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new NativeEngineError(
              "protocol_error",
              `Swarm git preflight status failed: ${err.message}`,
              err,
            ),
        ),
      );
    if (parseGitStatusPorcelainZ(preStatus.stdout).length > 0) {
      return yield* Effect.fail(
        new NativeEngineError(
          "protocol_error",
          `Target repository '${repoRootResolved}' has uncommitted changes before swarm launch`,
        ),
      );
    }

    const beforeSample = yield* sampleSwarmResourceUsage({ enginePid });
    let peakSample = beforeSample;
    const updatePeak = (candidate: SwarmResourceSample) => {
      if (
        candidate.processRssBytes > peakSample.processRssBytes ||
        (candidate.childProcessResidentBytes ?? 0) > (peakSample.childProcessResidentBytes ?? 0)
      ) {
        peakSample = candidate;
      }
    };

    const builderTasks = input.tasks.filter((t) => mapSwarmRoleToModelRole(t.role) === "builder");
    const reviewerTasks = input.tasks.filter((t) => mapSwarmRoleToModelRole(t.role) === "reviewer");

    const concurrencyDecision = yield* resolveSwarmConcurrency(input.concurrencyOptions);
    const planSubmission = yield* submitSwarmPlan({
      sessionId: input.coordinatorSessionId,
      items: input.tasks.map((task) => ({
        id: task.id,
        content: task.content,
        ...(task.priority !== undefined ? { priority: task.priority } : {}),
        ...(task.subsystem !== undefined ? { subsystem: task.subsystem } : {}),
        file_scope: [...task.fileScope],
        blocked_by: [...(task.blockedBy ?? [])],
      })),
    });

    const runToken = generateRunToken();
    const createdWorktrees: Array<{ readonly path: string; readonly branch: string }> = [];
    const integratedFileOwners = new Map<string, string>();
    const integratedFiles: string[] = [];
    const outcomes = new Map<string, SwarmTaskExecutionOutcome>();
    const maxWaves = Math.max(1, Math.min(100, input.maxWaves ?? 32));
    let wavesExecuted = 0;
    let peakParallelWorkers = 0;
    let fileCollisions = 0;

    let inCherryPick = false;

    const executeOneTask = Effect.fn("NativeEngineSwarmOrchestrator.executeOneTask")(function* (
      task: SwarmExecutionTaskSpec,
      slotIndex: number,
    ): Effect.fn.Return<
      SwarmTaskExecutionOutcome,
      never,
      NativeEngineService | ModelRouteGate | GitVcsDriver | HttpClient.HttpClient
    > {
      const pol03PeerConflict =
        mapSwarmRoleToModelRole(task.role) === "reviewer"
          ? findIntraSwarmPol03PeerConflict(task, builderTasks, reviewerTasks)
          : null;
      if (pol03PeerConflict !== null) {
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("pol03 refused", pol03PeerConflict),
          report: pol03PeerConflict,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: null,
          worktreePath: null,
          branchName: null,
          changedFiles: [],
          outOfScopePaths: [],
          commitSha: null,
          integrated: false,
          finalText: "",
          error: pol03PeerConflict,
        };
      }

      const safeSlug = sanitizeIdentifierSlug(task.id);
      const branchName = `zain-swarm/${runToken}-${slotIndex}/${safeSlug}`;
      const worktreePath = path.resolve(
        resolvedWorktreesRoot,
        `${runToken}-${slotIndex}-${safeSlug}`,
      );
      const rel = path.relative(resolvedWorktreesRoot, worktreePath);
      if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
        const msg = `Confined worktree path escaped worktreesRoot: ${worktreePath}`;
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("failed", msg),
          report: msg,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: null,
          worktreePath: null,
          branchName: null,
          changedFiles: [],
          outOfScopePaths: [],
          commitSha: null,
          integrated: false,
          finalText: "",
          error: msg,
        };
      }

      const worktreeExit = yield* Effect.exit(
        git.createWorktree({
          cwd: repoRootResolved,
          refName: baseBranchTrimmed,
          newRefName: branchName,
          path: worktreePath,
        }),
      );
      if (Exit.isFailure(worktreeExit)) {
        if (Cause.hasInterrupts(worktreeExit.cause)) return yield* Effect.interrupt;
        const msg = `Failed to create worktree '${worktreePath}': ${formatExitCauseMessage(worktreeExit.cause)}`;
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("failed", msg),
          report: msg,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: null,
          worktreePath: null,
          branchName: null,
          changedFiles: [],
          outOfScopePaths: [],
          commitSha: null,
          integrated: false,
          finalText: "",
          error: msg,
        };
      }
      createdWorktrees.push({ path: worktreePath, branch: branchName });

      const modelRole = mapSwarmRoleToModelRole(task.role);
      const effectiveRequiredCapabilities =
        task.requiredCapabilities ?? task.routeAuth.requiredCapabilities;
      const defaultPeerBuilder =
        modelRole === "reviewer" && builderTasks[0] !== undefined
          ? toTaskRouteCandidate(builderTasks[0])
          : undefined;
      const effectiveBuilderCandidate =
        task.builderCandidate ?? task.routeAuth.builderCandidate ?? defaultPeerBuilder;
      const effectiveReviewerCandidate = task.reviewerCandidate ?? task.routeAuth.reviewerCandidate;

      const spawnExit = yield* Effect.exit(
        spawnSwarmWorker({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          label: `${task.role}:${safeSlug}`,
          role: modelRole,
          driverKind: task.driverKind,
          providerInstanceId: task.routeAuth.providerInstanceId,
          ...(task.routeAuth.callerDataClass !== undefined
            ? { callerDataClass: task.routeAuth.callerDataClass }
            : {}),
          ...(effectiveRequiredCapabilities !== undefined
            ? { requiredCapabilities: effectiveRequiredCapabilities }
            : {}),
          ...(input.caller.projectId ? { projectId: input.caller.projectId } : {}),
          modelId: task.model,
          ...(task.accountRef !== undefined ? { accountRef: task.accountRef } : {}),
          ...(task.routeIdOverride !== undefined
            ? { routeIdOverride: task.routeIdOverride }
            : task.routeAuth.routeIdOverride !== undefined
              ? { routeIdOverride: task.routeAuth.routeIdOverride }
              : {}),
          ...(task.routeAuth.providerConfig !== undefined
            ? { providerConfig: task.routeAuth.providerConfig }
            : {}),
          ...(task.routeAuth.localSessionToken !== undefined
            ? { localSessionToken: task.routeAuth.localSessionToken }
            : {}),
          ...(effectiveBuilderCandidate !== undefined
            ? { builderCandidate: effectiveBuilderCandidate }
            : {}),
          ...(effectiveReviewerCandidate !== undefined
            ? { reviewerCandidate: effectiveReviewerCandidate }
            : {}),
          ...(input.registry !== undefined ? { registry: input.registry } : {}),
          workingDir: worktreePath,
          systemPrompt: buildWorkerRoleSystemPrompt(task),
        }),
      );

      if (Exit.isFailure(spawnExit)) {
        if (Cause.hasInterrupts(spawnExit.cause)) return yield* Effect.interrupt;
        const msg = formatExitCauseMessage(spawnExit.cause);
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("spawn refused", msg),
          report: msg,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: null,
          worktreePath,
          branchName,
          changedFiles: [],
          outOfScopePaths: [],
          commitSha: null,
          integrated: false,
          finalText: "",
          error: msg,
        };
      }

      const worker = spawnExit.value;
      if (isReadOnlySwarmRole(task.role)) {
        const cfgExit = yield* Effect.exit(
          engine.configureTools(worker.workerSessionId, {
            enabled: READ_ONLY_SWARM_TOOLS,
            disabled: MUTATING_SWARM_TOOLS,
          }),
        );
        if (Exit.isFailure(cfgExit)) {
          if (Cause.hasInterrupts(cfgExit.cause)) return yield* Effect.interrupt;
          const msg = `Failed to apply read-only tool policy: ${formatExitCauseMessage(cfgExit.cause)}`;
          yield* completeSwarmTask({
            coordinatorSessionId: input.coordinatorSessionId,
            taskId: task.id,
            status: "failed",
            tldr: summarizeTldr("tool policy failed", msg),
            report: msg,
          }).pipe(Effect.ignore);
          return {
            taskId: task.id,
            role: task.role,
            status: "failed",
            workerSessionId: worker.workerSessionId,
            worktreePath,
            branchName,
            changedFiles: [],
            outOfScopePaths: [],
            commitSha: null,
            integrated: false,
            finalText: "",
            error: msg,
          };
        }
      }

      const workerCaller: DeskGateCaller = {
        ...input.caller,
        workspaceRoot: worktreePath,
      };
      const workerRouteAuth: AuthorizeBeforeNetworkInput = {
        ...task.routeAuth,
        driverKind: task.driverKind,
        modelId: task.model,
        role: modelRole,
        ...(effectiveRequiredCapabilities !== undefined
          ? { requiredCapabilities: effectiveRequiredCapabilities }
          : {}),
        ...(input.caller.projectId ? { projectId: input.caller.projectId } : {}),
        ...(task.accountRef !== undefined ? { accountRef: task.accountRef } : {}),
        ...(task.routeIdOverride !== undefined
          ? { routeIdOverride: task.routeIdOverride }
          : task.routeAuth.routeIdOverride !== undefined
            ? { routeIdOverride: task.routeAuth.routeIdOverride }
            : {}),
        ...(effectiveBuilderCandidate !== undefined
          ? { builderCandidate: effectiveBuilderCandidate }
          : {}),
        ...(effectiveReviewerCandidate !== undefined
          ? { reviewerCandidate: effectiveReviewerCandidate }
          : {}),
      };

      const baseLoopEffect = runNativeEngineAgentLoop({
        sessionId: worker.workerSessionId,
        userMessage: task.prompt,
        systemPromptOverride: buildWorkerRoleSystemPrompt(task),
        caller: workerCaller,
        ...(input.auth !== undefined ? { auth: input.auth } : {}),
        routeAuth: workerRouteAuth,
        endpointUrl: task.endpointUrl,
        model: task.model,
        ...(task.providerLabel !== undefined ? { providerLabel: task.providerLabel } : {}),
        ...(task.schemaDialect !== undefined ? { schemaDialect: task.schemaDialect } : {}),
        ...(task.bearerToken !== undefined ? { bearerToken: task.bearerToken } : {}),
        ...(task.extraHeaders !== undefined ? { extraHeaders: task.extraHeaders } : {}),
        ...(task.maxSteps !== undefined ? { maxSteps: task.maxSteps } : {}),
        ...(task.toolTimeoutMs !== undefined ? { toolTimeoutMs: task.toolTimeoutMs } : {}),
      });
      const scopedLoopEffect =
        input.registry !== undefined
          ? baseLoopEffect.pipe(Effect.provide(layerFromRegistry(input.registry)))
          : baseLoopEffect;

      const loopExit = yield* Effect.exit(scopedLoopEffect);

      if (Exit.isFailure(loopExit)) {
        if (Cause.hasInterrupts(loopExit.cause)) return yield* Effect.interrupt;
        const msg = formatExitCauseMessage(loopExit.cause);
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("worker error", msg),
          report: msg,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: worker.workerSessionId,
          worktreePath,
          branchName,
          changedFiles: [],
          outOfScopePaths: [],
          commitSha: null,
          integrated: false,
          finalText: "",
          error: msg,
        };
      }

      const agentResult = loopExit.value;
      const statusExit = yield* Effect.exit(
        git.execute({
          operation: "swarm-worktree-status",
          cwd: worktreePath,
          args: ["status", "--porcelain", "-z", "-uall"],
        }),
      );
      if (Exit.isFailure(statusExit)) {
        if (Cause.hasInterrupts(statusExit.cause)) return yield* Effect.interrupt;
        const msg = `Worktree git status failed: ${formatExitCauseMessage(statusExit.cause)}`;
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("status failed", msg),
          report: msg,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: worker.workerSessionId,
          worktreePath,
          branchName,
          changedFiles: [],
          outOfScopePaths: [],
          commitSha: null,
          integrated: false,
          finalText: agentResult.finalText,
          error: msg,
          agentResult,
        };
      }

      const changedFiles = parseGitStatusPorcelainZ(statusExit.value.stdout);
      const scopeCheck = verifyWorktreeChangedFilesScope(changedFiles, task.fileScope, {
        readOnlyRole: isReadOnlySwarmRole(task.role),
        caseInsensitive,
      });
      if (!scopeCheck.ok) {
        const reason = scopeCheck.reason ?? "Out-of-scope file modifications rejected";
        yield* completeSwarmTask({
          coordinatorSessionId: input.coordinatorSessionId,
          taskId: task.id,
          status: "failed",
          tldr: summarizeTldr("scope violation", reason),
          report: reason,
        }).pipe(Effect.ignore);
        return {
          taskId: task.id,
          role: task.role,
          status: "failed",
          workerSessionId: worker.workerSessionId,
          worktreePath,
          branchName,
          changedFiles,
          outOfScopePaths: scopeCheck.outOfScopePaths,
          commitSha: null,
          integrated: false,
          finalText: agentResult.finalText,
          error: reason,
          agentResult,
        };
      }

      if (changedFiles.length > 0) {
        const symlinkPaths: string[] = [];
        for (const relFile of changedFiles) {
          const segments = relFile.split("/").filter((s) => s.length > 0);
          let cursor = worktreePath;
          for (const seg of segments) {
            cursor = path.join(cursor, seg);
            const linkExit = yield* Effect.exit(fs.readLink(cursor));
            if (Exit.isFailure(linkExit) && Cause.hasInterrupts(linkExit.cause)) {
              return yield* Effect.interrupt;
            }
            if (Exit.isSuccess(linkExit)) {
              symlinkPaths.push(relFile);
              break;
            }
          }
        }
        if (symlinkPaths.length > 0) {
          const reason = `Disallowed symlink detected in worktree changes: ${symlinkPaths.join(", ")}`;
          yield* completeSwarmTask({
            coordinatorSessionId: input.coordinatorSessionId,
            taskId: task.id,
            status: "failed",
            tldr: summarizeTldr("symlink rejected", reason),
            report: reason,
          }).pipe(Effect.ignore);
          return {
            taskId: task.id,
            role: task.role,
            status: "failed",
            workerSessionId: worker.workerSessionId,
            worktreePath,
            branchName,
            changedFiles,
            outOfScopePaths: symlinkPaths,
            commitSha: null,
            integrated: false,
            finalText: agentResult.finalText,
            error: reason,
            agentResult,
          };
        }
      }

      let commitSha: string | null = null;
      if (changedFiles.length > 0) {
        const commitExit = yield* Effect.exit(
          Effect.gen(function* () {
            yield* git.execute({
              operation: "swarm-worktree-stage",
              cwd: worktreePath,
              args: ["add", "-A"],
            });
            const lsFilesRes = yield* git.execute({
              operation: "swarm-worktree-verify-modes",
              cwd: worktreePath,
              args: ["ls-files", "-s", "-z", "--", ...changedFiles],
            });
            const badEntries = findDisallowedGitIndexEntries(lsFilesRes.stdout);
            if (badEntries.length > 0) {
              yield* git
                .execute({
                  operation: "swarm-worktree-unstage",
                  cwd: worktreePath,
                  args: ["reset", "--mixed"],
                  allowNonZeroExit: true,
                })
                .pipe(Effect.ignore);
              return yield* Effect.fail(
                new NativeEngineError(
                  "core_denied",
                  `Disallowed symlink/gitlink index entry detected: ${badEntries.join(", ")}`,
                ),
              );
            }
            yield* git.execute({
              operation: "swarm-worktree-commit",
              cwd: worktreePath,
              args: [
                "-c",
                "user.name=Zain Swarm",
                "-c",
                "user.email=swarm@zain.local",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                `swarm(${safeSlug}): complete ${task.role} task`,
              ],
              env: { ...SWARM_GIT_IDENTITY_ENV },
            });
            const headRes = yield* git.execute({
              operation: "swarm-worktree-head",
              cwd: worktreePath,
              args: ["rev-parse", "HEAD"],
            });
            return headRes.stdout.trim();
          }),
        );
        if (Exit.isFailure(commitExit)) {
          if (Cause.hasInterrupts(commitExit.cause)) return yield* Effect.interrupt;
          const msg = `Worktree commit failed: ${formatExitCauseMessage(commitExit.cause)}`;
          yield* completeSwarmTask({
            coordinatorSessionId: input.coordinatorSessionId,
            taskId: task.id,
            status: "failed",
            tldr: summarizeTldr("commit failed", msg),
            report: msg,
          }).pipe(Effect.ignore);
          return {
            taskId: task.id,
            role: task.role,
            status: "failed",
            workerSessionId: worker.workerSessionId,
            worktreePath,
            branchName,
            changedFiles,
            outOfScopePaths: [],
            commitSha: null,
            integrated: false,
            finalText: agentResult.finalText,
            error: msg,
            agentResult,
          };
        }
        commitSha = commitExit.value;
      }

      // Defer `completeSwarmTask("completed")` until after serialized cherry-pick integration succeeds.
      return {
        taskId: task.id,
        role: task.role,
        status: "completed",
        workerSessionId: worker.workerSessionId,
        worktreePath,
        branchName,
        changedFiles,
        outOfScopePaths: [],
        commitSha,
        integrated: false,
        finalText: agentResult.finalText,
        agentResult,
      };
    });

    const cleanupEffect = Effect.gen(function* () {
      if (inCherryPick) {
        yield* git
          .execute({
            operation: "swarm-cleanup-abort-cherry-pick",
            cwd: repoRootResolved,
            args: ["cherry-pick", "--abort"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.ignore);
        inCherryPick = false;
      }
      if (input.cleanupWorktrees !== false) {
        yield* Effect.forEach(
          createdWorktrees,
          ({ path: wtPath, branch }) =>
            git
              .removeWorktree({ cwd: repoRootResolved, path: wtPath, force: true })
              .pipe(
                Effect.ignore,
                Effect.ensuring(
                  git
                    .deleteLocalBranch({ cwd: repoRootResolved, refName: branch, force: true })
                    .pipe(Effect.ignore),
                ),
              ),
          { concurrency: 1, discard: true },
        );
      }
    });

    let slotCounter = 0;
    let settledAllWaves = false;
    yield* Effect.gen(function* () {
      for (let wave = 0; wave < maxWaves; wave += 1) {
        const status = yield* getSwarmStatus(input.coordinatorSessionId);
        const batch = status.dispatchableIds
          .filter((id) => !outcomes.has(id))
          .map((id) => taskById.get(id))
          .filter((task): task is SwarmExecutionTaskSpec => task !== undefined);
        if (batch.length === 0) {
          settledAllWaves = true;
          break;
        }

        wavesExecuted += 1;
        const limit = concurrencyDecision.maxConcurrentWorkers;
        peakParallelWorkers = Math.max(peakParallelWorkers, Math.min(batch.length, limit));

        const batchWithSlots = batch.map((task) => {
          slotCounter += 1;
          return { task, slot: slotCounter };
        });

        const waveResults = yield* Effect.forEach(
          batchWithSlots,
          ({ task, slot }) => executeOneTask(task, slot),
          { concurrency: limit },
        );

        updatePeak(yield* sampleSwarmResourceUsage({ enginePid }));

        // Serialized integration of verified worker commits onto repoRoot, then DAG completion.
        for (const outcome of waveResults) {
          if (outcome.status !== "completed") {
            outcomes.set(outcome.taskId, outcome);
            continue;
          }

          let integrated = false;
          if (outcome.commitSha !== null && outcome.changedFiles.length > 0) {
            const conflictingFiles: string[] = [];
            for (const file of outcome.changedFiles) {
              const key = normalizeRelativeRepoPath(file, { caseInsensitive }) ?? file;
              if (integratedFileOwners.has(key)) {
                conflictingFiles.push(file);
              }
            }
            if (conflictingFiles.length > 0) {
              fileCollisions += 1;
              const reason = `file_collision_on_integration: ${conflictingFiles.join(", ")}`;
              yield* completeSwarmTask({
                coordinatorSessionId: input.coordinatorSessionId,
                taskId: outcome.taskId,
                status: "failed",
                tldr: summarizeTldr("file collision", reason),
                report: reason,
              }).pipe(Effect.ignore);
              outcomes.set(outcome.taskId, {
                ...outcome,
                status: "failed",
                integrated: false,
                error: reason,
              });
              continue;
            }

            inCherryPick = true;
            const pickRes = yield* Effect.exit(
              git.execute({
                operation: "swarm-integrate-cherry-pick",
                cwd: repoRootResolved,
                args: [
                  "-c",
                  "user.name=Zain Swarm",
                  "-c",
                  "user.email=swarm@zain.local",
                  "-c",
                  "commit.gpgsign=false",
                  "cherry-pick",
                  "--no-edit",
                  outcome.commitSha,
                ],
                allowNonZeroExit: true,
                env: { ...SWARM_GIT_IDENTITY_ENV },
              }),
            );
            if (Exit.isFailure(pickRes) && Cause.hasInterrupts(pickRes.cause)) {
              return yield* Effect.interrupt;
            }
            if (Exit.isFailure(pickRes) || pickRes.value.exitCode !== 0) {
              fileCollisions += 1;
              yield* git
                .execute({
                  operation: "swarm-integrate-abort",
                  cwd: repoRootResolved,
                  args: ["cherry-pick", "--abort"],
                  allowNonZeroExit: true,
                })
                .pipe(Effect.ignore);
              inCherryPick = false;
              const detail = Exit.isSuccess(pickRes)
                ? pickRes.value.stderr.trim() || `exit ${pickRes.value.exitCode}`
                : formatExitCauseMessage(pickRes.cause);
              const reason = `cherry_pick_conflict: ${detail}`;
              yield* completeSwarmTask({
                coordinatorSessionId: input.coordinatorSessionId,
                taskId: outcome.taskId,
                status: "failed",
                tldr: summarizeTldr("cherry-pick conflict", reason),
                report: reason,
              }).pipe(Effect.ignore);
              outcomes.set(outcome.taskId, {
                ...outcome,
                status: "failed",
                integrated: false,
                error: reason,
              });
              continue;
            }
            inCherryPick = false;

            for (const file of outcome.changedFiles) {
              const key = normalizeRelativeRepoPath(file, { caseInsensitive }) ?? file;
              integratedFileOwners.set(key, outcome.taskId);
              integratedFiles.push(file);
            }
            integrated = true;
          }

          const completeExit = yield* Effect.exit(
            completeSwarmTask({
              coordinatorSessionId: input.coordinatorSessionId,
              taskId: outcome.taskId,
              status: "completed",
              tldr: summarizeTldr(outcome.role, `${outcome.changedFiles.length} file(s)`),
              report:
                outcome.finalText ||
                `Completed ${outcome.taskId} (${outcome.changedFiles.length} changed)`,
            }),
          );
          if (Exit.isFailure(completeExit)) {
            if (Cause.hasInterrupts(completeExit.cause)) return yield* Effect.interrupt;
            const msg = `Failed to mark swarm task '${outcome.taskId}' completed: ${formatExitCauseMessage(completeExit.cause)}`;
            yield* completeSwarmTask({
              coordinatorSessionId: input.coordinatorSessionId,
              taskId: outcome.taskId,
              status: "failed",
              tldr: summarizeTldr("completion error", msg),
              report: msg,
            }).pipe(Effect.ignore);
            outcomes.set(outcome.taskId, {
              ...outcome,
              status: "failed",
              integrated,
              error: msg,
            });
            continue;
          }

          outcomes.set(outcome.taskId, { ...outcome, integrated });
        }

        updatePeak(yield* sampleSwarmResourceUsage({ enginePid }));
      }

      if (!settledAllWaves) {
        const trailingStatus = yield* getSwarmStatus(input.coordinatorSessionId);
        const remainingRunnable = trailingStatus.dispatchableIds.filter((id) => !outcomes.has(id));
        if (remainingRunnable.length > 0 || trailingStatus.conflictDeferredIds.length > 0) {
          return yield* Effect.fail(
            new NativeEngineError(
              "protocol_error",
              `Swarm exceeded maxWaves (${maxWaves}) with pending runnable/deferred tasks: ${[...remainingRunnable, ...trailingStatus.conflictDeferredIds].join(", ")}`,
            ),
          );
        }
      }
    }).pipe(Effect.ensuring(cleanupEffect));

    const afterSample = yield* sampleSwarmResourceUsage({ enginePid });
    updatePeak(afterSample);

    const orderedOutcomes: SwarmTaskExecutionOutcome[] = [];
    const blockedByFailureTaskIds: string[] = [];
    for (const task of input.tasks) {
      const outcome = outcomes.get(task.id);
      if (outcome) {
        orderedOutcomes.push(outcome);
      } else {
        blockedByFailureTaskIds.push(task.id);
      }
    }

    return {
      coordinatorSessionId: input.coordinatorSessionId,
      planVersion: planSubmission.version,
      wavesExecuted,
      peakParallelWorkers,
      fileCollisions,
      concurrencyDecision,
      taskOutcomes: orderedOutcomes,
      integratedFiles,
      blockedByFailureTaskIds,
      resources: {
        before: beforeSample,
        peak: peakSample,
        after: afterSample,
      },
    };
  },
);
