// @effect-diagnostics nodeBuiltinImport:off - Computes deterministic SHA-256 worktree snapshots and Core observation receipts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { CoreBridgeServiceShape } from "../coreBridge/CoreBridgeService.ts";
import type { CoreMediatedTreeMutation, CoreTreeEntry } from "../coreBridge/CoreBridgeSession.ts";
import { comparablePathVariants, normalizePathForCompare } from "./ProviderContainmentFloor.ts";

export const UNMEDIATED_DELETE_DIGEST =
  "deleted000000000000000000000000000000000000000000000000000000000";

const SKIPPED_SNAPSHOT_DIRS = new Set([
  ".git",
  ".zain-quarantine",
  "node_modules",
  "target",
  "dist",
  "dist-electron",
]);

export interface WorkspaceFileHashEntry {
  readonly relPath: string;
  readonly absPath: string;
  readonly normCanonicalPath: string;
  readonly sha256: string;
  readonly size: number;
}

export interface UnmediatedFileHashDelta {
  readonly kind: "created" | "modified" | "deleted";
  readonly relPath: string;
  readonly exactTarget: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string | null;
  readonly ledgerSeq: number | null;
}

export function sha256HexSync(raw: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(raw).digest("hex");
}

export function computeFileSha256HexSync(filePath: string): string | null {
  try {
    const stat = NodeFS.lstatSync(filePath);
    if (!stat.isFile()) {
      return null;
    }
    const bytes = NodeFS.readFileSync(filePath);
    return sha256HexSync(bytes);
  } catch {
    return null;
  }
}

/**
 * Recursively snapshots regular files inside `workspaceRoot`, never following symlinks,
 * so post-turn file-hash diffs (`C-17`) can detect unmediated mutations.
 */
export function captureWorkspaceFileHashSnapshot(
  workspaceRoot: string | null | undefined,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Map<string, WorkspaceFileHashEntry> {
  const snapshot = new Map<string, WorkspaceFileHashEntry>();
  if (!workspaceRoot || workspaceRoot.trim().length === 0) {
    return snapshot;
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = NodeFS.realpathSync.native(NodePath.resolve(workspaceRoot));
  } catch {
    return snapshot;
  }

  const visit = (dirPath: string, relPrefix: string): void => {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIPPED_SNAPSHOT_DIRS.has(entry.name)) {
        continue;
      }
      const absPath = NodePath.join(dirPath, entry.name);
      const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        visit(absPath, relPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const bytes = NodeFS.readFileSync(absPath);
        const normCanonicalPath = normalizePathForCompare(absPath, platform);
        snapshot.set(relPath, {
          relPath,
          absPath,
          normCanonicalPath,
          sha256: sha256HexSync(bytes),
          size: bytes.byteLength,
        });
      } catch {
        // Ignore unreadable transient files.
      }
    }
  };

  visit(canonicalRoot, "");
  return snapshot;
}

export function diffWorkspaceFileHashSnapshots(input: {
  readonly before: ReadonlyMap<string, WorkspaceFileHashEntry>;
  readonly after: ReadonlyMap<string, WorkspaceFileHashEntry>;
  readonly mediatedTargetPaths: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform | undefined;
}): ReadonlyArray<Omit<UnmediatedFileHashDelta, "ledgerSeq">> {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  const normalizedMediatedSet = new Set<string>();
  for (const rawMediatedPath of input.mediatedTargetPaths) {
    for (const variant of comparablePathVariants(rawMediatedPath, platform)) {
      normalizedMediatedSet.add(variant);
    }
  }
  const isPathMediated = (entry: WorkspaceFileHashEntry): boolean => {
    if (normalizedMediatedSet.has(entry.normCanonicalPath)) {
      return true;
    }
    const normalizedAbs = normalizePathForCompare(entry.absPath, platform);
    return normalizedMediatedSet.has(normalizedAbs);
  };

  const deltas: Array<Omit<UnmediatedFileHashDelta, "ledgerSeq">> = [];
  for (const [relPath, afterEntry] of input.after) {
    if (isPathMediated(afterEntry)) {
      continue;
    }
    const beforeEntry = input.before.get(relPath);
    if (beforeEntry === undefined) {
      deltas.push({
        kind: "created",
        relPath,
        exactTarget: afterEntry.absPath,
        beforeSha256: null,
        afterSha256: afterEntry.sha256,
      });
    } else if (beforeEntry.sha256 !== afterEntry.sha256) {
      deltas.push({
        kind: "modified",
        relPath,
        exactTarget: afterEntry.absPath,
        beforeSha256: beforeEntry.sha256,
        afterSha256: afterEntry.sha256,
      });
    }
  }

  for (const [relPath, beforeEntry] of input.before) {
    if (input.after.has(relPath) || isPathMediated(beforeEntry)) {
      continue;
    }
    deltas.push({
      kind: "deleted",
      relPath,
      exactTarget: beforeEntry.absPath,
      beforeSha256: beforeEntry.sha256,
      afterSha256: null,
    });
  }

  deltas.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return deltas;
}

export const recordUnmediatedObservation = Effect.fn(
  "EffectMediationTagging.recordUnmediatedObservation",
)(function* (input: {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly logicalOperationId: string;
  readonly effectClass: string;
  readonly exactTarget: string;
  readonly inputDigest: string;
  readonly principalId: string;
  readonly missionId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
}) {
  const result = yield* input.coreBridge
    .proposeEffect({
      projectId: input.projectId,
      logicalOperationId: input.logicalOperationId,
      effectClass: input.effectClass,
      exactTarget: input.exactTarget,
      inputDigest: input.inputDigest,
      principalId: input.principalId,
      ...(input.missionId === undefined ? {} : { missionId: input.missionId }),
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      mediation: "UNMEDIATED",
      ...(input.scopes === undefined || input.scopes.length === 0 ? {} : { scopes: input.scopes }),
    })
    .pipe(Effect.option);
  return Option.getOrUndefined(result);
});

/**
 * Reports post-turn filesystem mutations without matching `MEDIATED` dispatch targets as
 * `UNMEDIATED` observation receipts (`17 §2.1`, `C-17`). Never mints authorization grants.
 */
export const reportUnmediatedFileHashDiffs = Effect.fn(
  "EffectMediationTagging.reportUnmediatedFileHashDiffs",
)(function* (input: {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly runOrTurnId: string;
  readonly principalId: string;
  readonly missionId?: string | undefined;
  readonly before: ReadonlyMap<string, WorkspaceFileHashEntry>;
  readonly after: ReadonlyMap<string, WorkspaceFileHashEntry>;
  readonly mediatedTargetPaths: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform | undefined;
}) {
  const deltas = diffWorkspaceFileHashSnapshots({
    before: input.before,
    after: input.after,
    mediatedTargetPaths: input.mediatedTargetPaths,
    platform: input.platform,
  });

  const reported: Array<UnmediatedFileHashDelta> = [];
  for (const [index, delta] of deltas.entries()) {
    const receipt = yield* recordUnmediatedObservation({
      coreBridge: input.coreBridge,
      projectId: input.projectId,
      logicalOperationId: `obs-fs-diff:${input.runOrTurnId}:${index}:${sha256HexSync(
        `${delta.kind}:${delta.relPath}:${delta.afterSha256 ?? "deleted"}`,
      ).slice(0, 16)}`,
      effectClass: "obs.fs.hash_diff",
      exactTarget: delta.exactTarget,
      inputDigest: delta.afterSha256 ?? UNMEDIATED_DELETE_DIGEST,
      principalId: input.principalId,
      missionId: input.missionId,
    });
    reported.push({
      ...delta,
      ledgerSeq: receipt?.ledgerSeq ?? null,
    });
  }
  return reported;
});

/**
 * Records an `UNMEDIATED` Core observation receipt when `PostToolUse` or `PostToolUseFailure`
 * observes a tool execution that had no prior `MEDIATED` pre-tool dispatch (`C-17`).
 */
export const recordUnmediatedPostToolObservation = Effect.fn(
  "EffectMediationTagging.recordUnmediatedPostToolObservation",
)(function* (input: {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly turnId: string;
  readonly toolUseId: string;
  readonly toolName: string;
  readonly exactTarget: string;
  readonly principalId: string;
  readonly failed: boolean;
}) {
  const inputDigest = sha256HexSync(
    `${input.toolName}|${input.toolUseId}|${input.exactTarget}|${input.failed ? "1" : "0"}`,
  );
  return yield* recordUnmediatedObservation({
    coreBridge: input.coreBridge,
    projectId: input.projectId,
    logicalOperationId: `obs-post-tool:${input.turnId}:${input.toolUseId}`,
    effectClass: "obs.provider.post_tool_use",
    exactTarget: input.exactTarget,
    inputDigest,
    principalId: input.principalId,
    missionId: input.turnId,
  });
});

export function isOpaqueNeverEffectClass(effectClass: string | undefined): boolean {
  if (effectClass === undefined) {
    return false;
  }
  return (
    effectClass === "process.spawn" ||
    effectClass === "terminal.input" ||
    effectClass === "browser.click" ||
    effectClass === "browser.form.submit" ||
    effectClass === "browser.upload" ||
    effectClass.startsWith("browser.input.") ||
    effectClass.startsWith("browser.devtools.")
  );
}

/**
 * Converts a current workspace hash snapshot (`captureWorkspaceFileHashSnapshot`) into Core `ACE` tree entries (`C-23`).
 */
export function snapshotToCoreTreeEntries(
  snapshot: ReadonlyMap<string, WorkspaceFileHashEntry>,
): ReadonlyArray<CoreTreeEntry> {
  return [...snapshot.values()]
    .map((entry) => ({
      relativePath: entry.relPath.replace(/\\/gu, "/"),
      mode: "100644",
      contentSha256: entry.sha256,
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export function buildWorkspaceTreeMutations(input: {
  readonly workspaceRoot?: string | null | undefined;
  readonly targetPaths: ReadonlyArray<string>;
}): ReadonlyArray<CoreMediatedTreeMutation> {
  if (
    !input.workspaceRoot ||
    input.workspaceRoot.trim().length === 0 ||
    input.targetPaths.length === 0
  ) {
    return [];
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = NodeFS.realpathSync.native(NodePath.resolve(input.workspaceRoot));
  } catch {
    canonicalRoot = NodePath.resolve(input.workspaceRoot);
  }
  const seen = new Set<string>();
  const mutations: Array<CoreMediatedTreeMutation> = [];
  for (const rawTarget of input.targetPaths) {
    let resolvedTarget: string;
    try {
      resolvedTarget = NodeFS.realpathSync.native(NodePath.resolve(canonicalRoot, rawTarget));
    } catch {
      resolvedTarget = NodePath.resolve(canonicalRoot, rawTarget);
    }
    const rel = NodePath.relative(canonicalRoot, resolvedTarget).replace(/\\/gu, "/");
    if (rel.length === 0 || rel === "." || rel.startsWith("../") || NodePath.isAbsolute(rel)) {
      continue;
    }
    if (seen.has(rel)) {
      continue;
    }
    seen.add(rel);
    const sha = computeFileSha256HexSync(resolvedTarget);
    if (sha !== null) {
      mutations.push({
        relativePath: rel,
        kind: "write",
        mode: "100644",
        contentSha256: sha,
      });
    } else if (!NodeFS.existsSync(resolvedTarget)) {
      mutations.push({
        relativePath: rel,
        kind: "delete",
      });
    }
  }
  return mutations;
}

/**
 * Settles a mediated dispatch via `reportEffect` or reconciles it via `C-26`
 * observation contracts on failure/interruption/cancellation (`CC-T02`, `C-17`).
 */
export const settleOrReconcileMediatedDispatch = Effect.fn(
  "EffectMediationTagging.settleOrReconcileMediatedDispatch",
)(function* (input: {
  readonly coreBridge: CoreBridgeServiceShape;
  readonly projectId: string;
  readonly dispatchId: string;
  readonly effectClass?: string | undefined;
  readonly outcome: "completed" | "failed" | "interrupted" | "cancelled";
  readonly preImageSha256?: string | null | undefined;
  readonly writeTargetPath?: string | undefined;
  readonly writeTargetPaths?: ReadonlyArray<string> | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly contextId?: string | undefined;
}) {
  const effectiveTargetPath = input.writeTargetPath ?? input.writeTargetPaths?.[0];
  const postImageSha256 =
    effectiveTargetPath !== undefined ? computeFileSha256HexSync(effectiveTargetPath) : null;
  const contentObservation: "CONTENT_EQUIVALENT" | "CONTENT_DIFFERENT" | "NOT_OBSERVED" =
    input.preImageSha256 != null && postImageSha256 !== null
      ? postImageSha256 === input.preImageSha256
        ? "CONTENT_EQUIVALENT"
        : "CONTENT_DIFFERENT"
      : "NOT_OBSERVED";

  if (input.outcome !== "completed") {
    yield* input.coreBridge
      .reconcileEffects({
        mode: "observation",
        projectId: input.projectId,
        dispatchId: input.dispatchId,
        ...(postImageSha256 === null ? {} : { postconditionDigest: postImageSha256 }),
        contentObservation,
        evidence: {
          observed_after_dispatch: true,
          executor_quiescent: true,
          ...(input.preImageSha256 == null
            ? {}
            : { recorded_preimage_object_id: input.preImageSha256 }),
          ...(postImageSha256 === null ? {} : { current_target_object_id: postImageSha256 }),
        },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("EffectMediationTagging.reconcileFailed", {
            dispatchId: input.dispatchId,
            effectClass: input.effectClass,
            outcome: input.outcome,
            cause,
          }),
        ),
      );
    return;
  }

  const opaqueNever = isOpaqueNeverEffectClass(input.effectClass);
  const treeMutations =
    !opaqueNever &&
    (input.effectClass === undefined ||
      input.effectClass === "fs.write" ||
      input.effectClass === "fs.edit" ||
      input.effectClass === "acp.fs.write" ||
      input.effectClass === "fs.delete")
      ? buildWorkspaceTreeMutations({
          workspaceRoot: input.workspaceRoot,
          targetPaths:
            input.writeTargetPaths !== undefined && input.writeTargetPaths.length > 0
              ? input.writeTargetPaths
              : effectiveTargetPath !== undefined
                ? [effectiveTargetPath]
                : [],
        })
      : [];

  yield* input.coreBridge
    .reportEffect({
      projectId: input.projectId,
      dispatchId: input.dispatchId,
      outcome: opaqueNever ? "UNKNOWN" : "APPLIED",
      ...(postImageSha256 === null ? {} : { postconditionDigest: postImageSha256 }),
      ...(input.preImageSha256 != null || postImageSha256 !== null ? { contentObservation } : {}),
      ...(input.contextId === undefined ? {} : { contextId: input.contextId }),
      ...(treeMutations.length === 0 ? {} : { treeMutations }),
    })
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("EffectMediationTagging.reportFailed", {
          dispatchId: input.dispatchId,
          effectClass: input.effectClass,
          cause,
        }),
      ),
    );
});
