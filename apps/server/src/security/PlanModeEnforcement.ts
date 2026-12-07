// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { evaluatePlanWorkerEligibility, type PlanSessionSnapshot } from "@thehalfmoon/contracts";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CoreBridgeError } from "../coreBridge/CoreBridge.ts";
import type { CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";

/** Test-only `L-02`/`L-03` mutation controls; zero production callers. */
export interface PlanModeBypassFlags {
  readonly skipPlanWorkerRefusal?: boolean | undefined;
  readonly skipTurnEndOutOfPlanDiff?: boolean | undefined;
  readonly skipCov07UnknownDisclosure?: boolean | undefined;
}

export class PlanWorkerRefusedError extends Schema.TaggedError<PlanWorkerRefusedError>()(
  "PlanWorkerRefusedError",
  {
    providerKind: Schema.String,
    executionTransport: Schema.optional(Schema.String),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const isPlanWorkerRefusedError = Schema.is(PlanWorkerRefusedError);

export class PlanOutOfPlanScanError extends Schema.TaggedError<PlanOutOfPlanScanError>()(
  "PlanOutOfPlanScanError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to scan workspace ${this.workspaceRoot} for out-of-plan mutations.`;
  }
}

export type TurnEndOutOfPlanDiffResult = {
  readonly clean: boolean;
  readonly violatedPaths: ReadonlyArray<string>;
  readonly invalidated: boolean;
  readonly session?: PlanSessionSnapshot | undefined;
};

const SKIPPED_DIR_NAMES = new Set([".git", "node_modules"]);

const toPosixRelative = (rootPath: string, targetPath: string): string =>
  NodePath.relative(rootPath, targetPath).split(NodePath.sep).join("/");

const isInsideDirectory = (
  candidatePath: string,
  directoryPath: string,
  isWindows: boolean,
): boolean => {
  const normCandidate = isWindows ? candidatePath.toLowerCase() : candidatePath;
  const normDirectory = isWindows ? directoryPath.toLowerCase() : directoryPath;
  const rel = NodePath.relative(normDirectory, normCandidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
};

/**
 * `L-03` / `N10`: refuses PTY CLI and unmediated providers as Plan Mode workers until OS containment lands.
 */
export const assertPlanWorkerEligible = Effect.fn("PlanModeEnforcement.assertPlanWorkerEligible")(
  function* (
    input: {
      readonly providerKind: string;
      readonly executionTransport?: "sdk" | "app-server" | "acp" | "pty-cli" | undefined;
    },
    bypass?: PlanModeBypassFlags,
  ) {
    const eligibility = evaluatePlanWorkerEligibility(input, {
      mutationAllowCliWorkerInPlanMode: bypass?.skipPlanWorkerRefusal === true,
    });
    if (!eligibility.eligible) {
      return yield* new PlanWorkerRefusedError({
        providerKind: input.providerKind,
        ...(input.executionTransport === undefined
          ? {}
          : { executionTransport: input.executionTransport }),
        reason:
          eligibility.reason ?? "PTY CLI and unmediated workers are refused in Plan Mode (N10).",
      });
    }
  },
);

/**
 * Captures deterministic SHA-256 hashes of all files and symlinks in `workspaceRoot` outside `planPath`.
 */
export const captureOutOfPlanWorktreeHashes = Effect.fn(
  "PlanModeEnforcement.captureOutOfPlanWorktreeHashes",
)(function* (
  workspaceRoot: string,
  planPath: string,
): Effect.fn.Return<ReadonlyMap<string, string>, PlanOutOfPlanScanError> {
  const maybePlatform = yield* Effect.serviceOption(HostProcess.Platform);
  const isWindows = Option.match(maybePlatform, {
    onNone: () => NodePath.sep === "\\",
    onSome: (platform) => platform === "win32",
  });
  const resolvedRoot = NodePath.resolve(workspaceRoot);
  const resolvedPlan = NodePath.isAbsolute(planPath)
    ? NodePath.resolve(planPath)
    : NodePath.resolve(resolvedRoot, planPath);

  return yield* Effect.tryPromise({
    try: async () => {
      const entries = new Map<string, string>();
      const visitedDirs = new Set<string>();
      const walk = async (currentDir: string): Promise<void> => {
        const dirStat = await NodeFSP.lstat(currentDir);
        if (dirStat.ino !== 0) {
          const dirKey = `${dirStat.dev}:${dirStat.ino}`;
          if (visitedDirs.has(dirKey)) {
            return;
          }
          visitedDirs.add(dirKey);
        }
        const dirents = await NodeFSP.readdir(currentDir, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const dirent of dirents) {
          if (SKIPPED_DIR_NAMES.has(dirent.name.toLowerCase())) {
            continue;
          }
          const fullPath = NodePath.join(currentDir, dirent.name);
          if (isInsideDirectory(fullPath, resolvedPlan, isWindows)) {
            continue;
          }
          const stat = await NodeFSP.lstat(fullPath);
          if (stat.isSymbolicLink()) {
            const target = await NodeFSP.readlink(fullPath);
            const digest = NodeCrypto.createHash("sha256")
              .update(`symlink:${target}`)
              .digest("hex");
            entries.set(toPosixRelative(resolvedRoot, fullPath), digest);
            continue;
          }
          if (stat.isDirectory()) {
            await walk(fullPath);
            continue;
          }
          if (stat.isFile()) {
            const bytes = await NodeFSP.readFile(fullPath);
            const digest = NodeCrypto.createHash("sha256")
              .update("file:")
              .update(bytes)
              .digest("hex");
            entries.set(toPosixRelative(resolvedRoot, fullPath), digest);
          }
        }
      };
      await walk(resolvedRoot);
      const sorted = new Map<string, string>();
      for (const key of [...entries.keys()].sort((a, b) => a.localeCompare(b))) {
        const value = entries.get(key);
        if (value !== undefined) {
          sorted.set(key, value);
        }
      }
      return sorted;
    },
    catch: (cause) =>
      new PlanOutOfPlanScanError({
        workspaceRoot,
        cause,
      }),
  });
});

/**
 * `L-03` / `N9`: compares turn-end worktree hashes outside `planPath` and invalidates the Core plan
 * session with `PLAN_PROFILE_VIOLATION` on any added, modified, or deleted out-of-plan path.
 */
export const verifyTurnEndOutOfPlanDiff = Effect.fn(
  "PlanModeEnforcement.verifyTurnEndOutOfPlanDiff",
)(function* (input: {
  readonly bridge: Pick<CoreBridgeServiceShape, "invalidatePlanSession">;
  readonly projectId: string;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly planPath: string;
  readonly beforeHashes: ReadonlyMap<string, string>;
  readonly bypass?: PlanModeBypassFlags | undefined;
}): Effect.fn.Return<TurnEndOutOfPlanDiffResult, PlanOutOfPlanScanError | CoreBridgeError> {
  if (input.bypass?.skipTurnEndOutOfPlanDiff === true) {
    return {
      clean: true,
      violatedPaths: [],
      invalidated: false,
    };
  }
  const afterHashes = yield* captureOutOfPlanWorktreeHashes(input.workspaceRoot, input.planPath);
  const changed = new Set<string>();
  for (const [pathKey, beforeHash] of input.beforeHashes) {
    if (afterHashes.get(pathKey) !== beforeHash) {
      changed.add(pathKey);
    }
  }
  for (const pathKey of afterHashes.keys()) {
    if (!input.beforeHashes.has(pathKey)) {
      changed.add(pathKey);
    }
  }
  const violatedPaths = [...changed].sort((a, b) => a.localeCompare(b));
  if (violatedPaths.length === 0) {
    return {
      clean: true,
      violatedPaths: [],
      invalidated: false,
    };
  }
  const response = yield* input.bridge.invalidatePlanSession({
    projectId: input.projectId,
    sessionId: input.sessionId,
    reason: `PLAN_PROFILE_VIOLATION: out-of-plan workspace mutations detected at turn end (${violatedPaths.join(", ")})`,
    violatedPaths,
  });
  return {
    clean: false,
    violatedPaths,
    invalidated: true,
    ...(response.session === undefined ? {} : { session: response.session }),
  };
});
