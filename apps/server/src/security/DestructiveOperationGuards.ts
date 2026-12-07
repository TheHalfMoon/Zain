// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import { decodeJsonResult, fromJsonStringPretty } from "@thehalfmoon/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { CoreCallerAuthority, mediateServerEffect } from "../coreBridge/CoreSeamMediation.ts";
import {
  CoreBridgeService,
  isCoreBridgeMediationEnforced,
} from "../coreBridge/CoreBridgeService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import {
  QUARANTINE_DIR_NAME,
  restoreCheckpointQuarantineEntry,
} from "../vcs/CheckpointQuarantine.ts";
import { isRegisteredActiveWorktreePath } from "../vcs/WorktreeManifest.ts";
import {
  canonicalizePathSync,
  comparablePathVariants,
  isEqualOrNested,
  normalizePathForCompare,
} from "./ProviderContainmentFloor.ts";

type PathCompareApi = Pick<
  Path.Path,
  "resolve" | "join" | "parse" | "relative" | "basename" | "dirname"
>;

export const BULK_DELETE_ENTRY_THRESHOLD = 25;
export const MIN_DISK_RESERVE_BYTES = 5_000_000_000;
export const DELETE_QUARANTINE_DIR_NAME = QUARANTINE_DIR_NAME;

/** Canonical `fs.delete` input digest payload shared between `quarantineAndDeletePath` and callers. */
export function buildQuarantineDeleteInputPayload(input: {
  readonly resolvedTarget: string;
  readonly entryCount: number;
  readonly requiredScopes: ReadonlyArray<string>;
  readonly trackedRelativePathCount: number;
}): string {
  return `${input.resolvedTarget}:${input.entryCount}:${input.requiredScopes.join(",")}:${input.trackedRelativePathCount}`;
}

/** Compute `max(5 GB, 10% of volume)` (`Z-19` / `19-INCIDENT-CLOSEOUT.md §5 R1`). */
export function computeDiskReserveBytes(totalBytes: number): number {
  const tenPercent = Math.floor(totalBytes / 10);
  return Math.max(MIN_DISK_RESERVE_BYTES, tenPercent);
}

export type DestructiveGuardFailureReason =
  | "disk_reserve_exhausted"
  | "onedrive_synced_path"
  | "protected_path"
  | "sibling_workspace"
  | "data_root"
  | "worktree_folder_delete_forbidden"
  | "approval_required"
  | "quarantine_failed";

export class DestructiveGuardError extends Schema.TaggedError<DestructiveGuardError>()(
  "DestructiveGuardError",
  {
    reason: Schema.Literals([
      "disk_reserve_exhausted",
      "onedrive_synced_path",
      "protected_path",
      "sibling_workspace",
      "data_root",
      "worktree_folder_delete_forbidden",
      "approval_required",
      "quarantine_failed",
    ]),
    operation: Schema.String,
    targetPath: Schema.String,
    detail: Schema.String,
    requiredScopes: Schema.optionalKey(Schema.Array(Schema.String)),
    availableBytes: Schema.optionalKey(Schema.Number),
    totalBytes: Schema.optionalKey(Schema.Number),
    requiredReserveBytes: Schema.optionalKey(Schema.Number),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Test-only bypass flags for `Z-19` / `GATE-SEC-03` guard-removed mutation controls; zero production callers. */
export interface DestructiveGuardBypassFlags {
  readonly skipBulkDeleteGuard?: boolean | undefined;
  readonly skipProtectedPathGuard?: boolean | undefined;
  readonly skipOneDriveGuard?: boolean | undefined;
  readonly skipQuarantineOnDelete?: boolean | undefined;
  readonly skipDiskReserveGuard?: boolean | undefined;
  readonly skipReadOnlyGitMaintenanceGuard?: boolean | undefined;
  readonly skipWorktreeDeleteGuard?: boolean | undefined;
  readonly diskQuotaOverride?: {
    readonly availableBytes: number;
    readonly totalBytes: number;
  };
}

export class DestructiveGuardBypassService extends Context.Service<
  DestructiveGuardBypassService,
  DestructiveGuardBypassFlags
>()("zain/security/DestructiveOperationGuards/DestructiveGuardBypassService") {}

export interface DiskSpaceSnapshot {
  readonly availableBytes: number;
  readonly totalBytes: number;
}

async function inspectOsVolumeCapacity(
  pathApi: Pick<Path.Path, "resolve" | "dirname">,
  targetPath: string,
): Promise<DiskSpaceSnapshot> {
  let cursor = pathApi.resolve(targetPath);
  for (;;) {
    try {
      await NodeFSP.lstat(cursor);
      const stats = await NodeFSP.statfs(cursor);
      return {
        availableBytes: Number(stats.bavail) * Number(stats.bsize),
        totalBytes: Number(stats.blocks) * Number(stats.bsize),
      };
    } catch (err) {
      const parent = pathApi.dirname(cursor);
      if (parent === cursor) {
        throw err;
      }
      cursor = parent;
    }
  }
}

export class DiskSpaceProbe extends Context.Service<
  DiskSpaceProbe,
  {
    readonly inspect: (
      targetPath: string,
    ) => Effect.Effect<DiskSpaceSnapshot, DestructiveGuardError>;
  }
>()("zain/security/DestructiveOperationGuards/DiskSpaceProbe") {
  static readonly layerOs = Layer.effect(
    DiskSpaceProbe,
    Effect.gen(function* () {
      const pathApi = Option.getOrElse(yield* Effect.serviceOption(Path.Path), () => NodePath);
      return {
        inspect: Effect.fn("DiskSpaceProbe.inspect")(function* (targetPath: string) {
          return yield* Effect.tryPromise({
            try: () => inspectOsVolumeCapacity(pathApi, targetPath),
            catch: (cause) =>
              new DestructiveGuardError({
                reason: "disk_reserve_exhausted",
                operation: "DiskSpaceProbe.inspect",
                targetPath,
                detail: `Could not verify disk capacity for '${targetPath}': ${String(cause)}`,
                cause,
              }),
          });
        }),
      };
    }),
  );

  static readonly layerFixedQuota = (quota: DiskSpaceSnapshot): Layer.Layer<DiskSpaceProbe> =>
    Layer.succeed(DiskSpaceProbe, {
      inspect: Effect.fn("DiskSpaceProbe.inspectFixed")(() => Effect.succeed(quota)),
    });
}

function normalizeForCompare(
  _pathApi: PathCompareApi,
  rawPath: string,
  platform: NodeJS.Platform,
): string {
  return normalizePathForCompare(rawPath, platform);
}

/**
 * Returns true ONLY when the founder sets BOTH `ZAIN_ALLOW_ONEDRIVE_CLOUD_REPARSE=1` AND
 * explicitly names the workspace root in `ZAIN_ALLOW_ONEDRIVE_WORKSPACES` (`R3` / `Z-19`).
 */
export function isOneDriveWorkspaceAllowlisted(
  targetPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (env.ZAIN_ALLOW_ONEDRIVE_CLOUD_REPARSE !== "1") {
    return false;
  }
  const rawList = env.ZAIN_ALLOW_ONEDRIVE_WORKSPACES;
  if (typeof rawList !== "string" || rawList.trim().length === 0) {
    return false;
  }
  const allowedRoots = rawList
    .split(platform === "win32" ? /[;,]/u : /[:,]/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => normalizePathForCompare(canonicalizePathSync(entry, platform), platform));
  if (allowedRoots.length === 0) {
    return false;
  }
  const targetVariants = comparablePathVariants(targetPath, platform);
  return targetVariants.every((tNorm) =>
    allowedRoots.some((allowedRoot) => isEqualOrNested(allowedRoot, tNorm)),
  );
}

export interface OneDriveDetectionResult {
  readonly matched: boolean;
  readonly matchedRootOrSegment?: string | undefined;
  readonly cloudAllowlisted: boolean;
}

/** Detect OneDrive / cloud-synced folders via lexical and canonicalized paths (`R3`). */
export function detectOneDriveSyncedPath(
  targetPath: string,
  options: {
    readonly pathApi: PathCompareApi;
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly homeDirectory: string;
  },
): OneDriveDetectionResult {
  const cloudAllowlisted = isOneDriveWorkspaceAllowlisted(
    targetPath,
    options.env,
    options.platform,
  );
  const targetVariants = comparablePathVariants(targetPath, options.platform);
  const envRoots = [
    options.env.OneDrive,
    options.env.OneDriveConsumer,
    options.env.OneDriveCommercial,
    options.pathApi.join(options.homeDirectory, "OneDrive"),
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);

  for (const root of envRoots) {
    const rootVariants = comparablePathVariants(root, options.platform);
    if (
      targetVariants.some((tNorm) =>
        rootVariants.some((rNorm) => rNorm.length > 0 && isEqualOrNested(rNorm, tNorm)),
      )
    ) {
      return {
        matched: true,
        matchedRootOrSegment: root,
        cloudAllowlisted,
      };
    }
  }

  for (const targetNorm of targetVariants) {
    for (const segment of targetNorm.split("/").filter((s) => s.length > 0)) {
      if (
        segment === "onedrive" ||
        segment === "onedriveconsumer" ||
        segment === "onedrivecommercial" ||
        segment.startsWith("onedrive - ")
      ) {
        return {
          matched: true,
          matchedRootOrSegment: segment,
          cloudAllowlisted,
        };
      }
    }
  }

  return { matched: false, cloudAllowlisted };
}

/** Refuse OneDrive-hosted workspaces/targets in R1 unless explicitly founder-allowlisted (`R3`). */
export const guardWorkspaceNotOneDriveSynced = Effect.fn(
  "DestructiveOperationGuards.guardWorkspaceNotOneDriveSynced",
)(function* (targetPath: string, operation: string) {
  const bypass = Option.getOrUndefined(yield* Effect.serviceOption(DestructiveGuardBypassService));
  if (bypass?.skipOneDriveGuard === true) {
    return;
  }
  const pathApi = Option.getOrElse(yield* Effect.serviceOption(Path.Path), () => NodePath);
  const platform = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Platform), () =>
    HostProcess.Platform.defaultValue(),
  );
  const env = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Environment), () =>
    HostProcess.Environment.defaultValue(),
  );
  const homeDirectory = Option.getOrElse(
    yield* Effect.serviceOption(HostProcess.HomeDirectory),
    () => HostProcess.HomeDirectory.defaultValue(),
  );
  const detected = detectOneDriveSyncedPath(targetPath, {
    pathApi,
    platform,
    env,
    homeDirectory,
  });
  if (detected.matched && !detected.cloudAllowlisted) {
    return yield* new DestructiveGuardError({
      reason: "onedrive_synced_path",
      operation,
      targetPath,
      detail:
        `Refusing synced OneDrive path '${targetPath}' (${detected.matchedRootOrSegment ?? "OneDrive"}) as an R1 agent work root. ` +
        "Resuming OneDrive sync after local deletions propagates deletions to the cloud.",
      requiredScopes: ["onedrive_unallowlisted"],
    });
  }
});

export type ProtectedPathClassification =
  | { readonly kind: "allowed"; readonly outsideWorkspace: boolean }
  | {
      readonly kind:
        | "data_root"
        | "onedrive_synced"
        | "sibling_workspace"
        | "protected_user_or_system_root";
      readonly reason: string;
      readonly outsideWorkspace: boolean;
    };

/** Classify whether `targetPath` (lexical or canonical) touches protected roots, sibling workspaces, or OneDrive (`Z-19`). */
export function classifyProtectedTargetPath(input: {
  readonly targetPath: string;
  readonly activeWorkspaceRoot: string;
  readonly knownWorkspaceRoots?: ReadonlyArray<string> | undefined;
  readonly dataRoot?: string | undefined;
  readonly pathApi: PathCompareApi;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}): ProtectedPathClassification {
  const targetVariants = comparablePathVariants(input.targetPath, input.platform);
  const activeVariants = comparablePathVariants(input.activeWorkspaceRoot, input.platform);
  const outsideWorkspace = !targetVariants.every((tNorm) =>
    activeVariants.some((aNorm) => isEqualOrNested(aNorm, tNorm)),
  );

  if (input.dataRoot !== undefined && input.dataRoot.trim().length > 0) {
    const dataRootVariants = comparablePathVariants(input.dataRoot, input.platform);
    if (
      targetVariants.some((tNorm) =>
        dataRootVariants.some(
          (drNorm) => isEqualOrNested(drNorm, tNorm) || isEqualOrNested(tNorm, drNorm),
        ),
      )
    ) {
      return {
        kind: "data_root",
        reason: `Target '${input.targetPath}' overlaps Core data root '${input.dataRoot}'.`,
        outsideWorkspace,
      };
    }
  }

  const onedrive = detectOneDriveSyncedPath(input.targetPath, {
    pathApi: input.pathApi,
    platform: input.platform,
    env: input.env,
    homeDirectory: input.homeDirectory,
  });
  if (onedrive.matched && !onedrive.cloudAllowlisted) {
    return {
      kind: "onedrive_synced",
      reason:
        `Target '${input.targetPath}' is under a OneDrive synced folder. ` +
        "Resuming OneDrive sync after local deletions propagates deletions to the cloud.",
      outsideWorkspace,
    };
  }

  for (const sibling of input.knownWorkspaceRoots ?? []) {
    const siblingVariants = comparablePathVariants(sibling, input.platform);
    if (siblingVariants.some((sNorm) => activeVariants.includes(sNorm))) continue;
    if (
      targetVariants.some((tNorm) =>
        siblingVariants.some(
          (sNorm) => isEqualOrNested(sNorm, tNorm) || isEqualOrNested(tNorm, sNorm),
        ),
      )
    ) {
      return {
        kind: "sibling_workspace",
        reason: `Target '${input.targetPath}' overlaps sibling workspace '${sibling}'.`,
        outsideWorkspace: true,
      };
    }
  }

  const homeVariants = comparablePathVariants(input.homeDirectory, input.platform);
  const protectedExactOrParentRoots = homeVariants.flatMap((homeNorm) => [
    homeNorm,
    `${homeNorm}/desktop`,
    `${homeNorm}/documents`,
    `${homeNorm}/downloads`,
  ]);
  const systemSubtreeRoots = [
    "c:/windows",
    "c:/program files",
    "c:/program files (x86)",
    "c:/programdata",
  ];
  const parsedRoot = normalizeForCompare(
    input.pathApi,
    input.pathApi.parse(input.pathApi.resolve(input.targetPath)).root,
    input.platform,
  );
  if (
    targetVariants.some(
      (targetNorm) =>
        targetNorm === parsedRoot ||
        targetNorm === "/" ||
        /^[a-z]:\/?$/iu.test(targetNorm) ||
        protectedExactOrParentRoots.some((protectedRoot) =>
          isEqualOrNested(targetNorm, protectedRoot),
        ) ||
        systemSubtreeRoots.some(
          (sysRoot) => isEqualOrNested(sysRoot, targetNorm) || isEqualOrNested(targetNorm, sysRoot),
        ),
    )
  ) {
    return {
      kind: "protected_user_or_system_root",
      reason: `Target '${input.targetPath}' is a protected user-profile or OS root.`,
      outsideWorkspace,
    };
  }

  // Known user folders (Desktop/Documents/Downloads) are also protected against out-of-workspace ops.
  if (outsideWorkspace) {
    const knownSubtreeRoots = homeVariants.flatMap((homeNorm) => [
      `${homeNorm}/desktop`,
      `${homeNorm}/documents`,
      `${homeNorm}/downloads`,
    ]);
    if (
      targetVariants.some((targetNorm) =>
        knownSubtreeRoots.some((root) => isEqualOrNested(root, targetNorm)),
      )
    ) {
      return {
        kind: "protected_user_or_system_root",
        reason: `Target '${input.targetPath}' is under protected user-profile root outside active workspace.`,
        outsideWorkspace: true,
      };
    }
  }

  return { kind: "allowed", outsideWorkspace };
}

/** Verify volume free space remains at or above `max(5 GB, 10% of volume)` (`R1`). */
export const checkVolumeDiskReserve = Effect.fn(
  "DestructiveOperationGuards.checkVolumeDiskReserve",
)(function* (targetPath: string, writeBytes = 0, operation = "disk-reserve-check") {
  const bypass = Option.getOrUndefined(yield* Effect.serviceOption(DestructiveGuardBypassService));
  if (bypass?.skipDiskReserveGuard === true) {
    return;
  }
  const pathApi = Option.getOrElse(yield* Effect.serviceOption(Path.Path), () => NodePath);
  const quotaOverride = bypass?.diskQuotaOverride;
  let snapshot: DiskSpaceSnapshot | undefined = quotaOverride;
  if (snapshot === undefined) {
    const probe = yield* Effect.serviceOption(DiskSpaceProbe);
    if (Option.isSome(probe)) {
      snapshot = yield* probe.value.inspect(targetPath);
    } else {
      snapshot = yield* Effect.tryPromise({
        try: () => inspectOsVolumeCapacity(pathApi, targetPath),
        catch: (cause) =>
          new DestructiveGuardError({
            reason: "disk_reserve_exhausted",
            operation,
            targetPath,
            detail: `Could not verify disk capacity for '${targetPath}': ${String(cause)}`,
            cause,
          }),
      });
    }
  }
  const requiredReserveBytes = computeDiskReserveBytes(snapshot.totalBytes);
  const projectedFreeBytes = Math.max(0, snapshot.availableBytes - Math.max(0, writeBytes));
  if (projectedFreeBytes < requiredReserveBytes) {
    return yield* new DestructiveGuardError({
      reason: "disk_reserve_exhausted",
      operation,
      targetPath,
      availableBytes: snapshot.availableBytes,
      totalBytes: snapshot.totalBytes,
      requiredReserveBytes,
      detail:
        `Disk reserve stop (${operation}): available ${snapshot.availableBytes} bytes minus ${writeBytes} bytes ` +
        `falls below required reserve ${requiredReserveBytes} bytes (max(5 GB, 10% of ${snapshot.totalBytes})).`,
    });
  }
});

const DeleteQuarantineManifestEntrySchema = Schema.Struct({
  relativePath: Schema.String,
  quarantinePath: Schema.String,
  bytes: Schema.Number,
  originalAbsolutePath: Schema.optionalKey(Schema.String),
  symlinkTarget: Schema.optionalKey(Schema.String),
});
type DeleteQuarantineManifestEntry = typeof DeleteQuarantineManifestEntrySchema.Type;

const DeleteQuarantineManifestSchema = Schema.Struct({
  createdAt: Schema.String,
  workspaceCwd: Schema.String,
  checkpointRef: Schema.String,
  entries: Schema.Array(DeleteQuarantineManifestEntrySchema),
});
const DeleteQuarantineManifestJson = fromJsonStringPretty(DeleteQuarantineManifestSchema);
const encodeDeleteQuarantineManifest = Schema.encodeEffect(DeleteQuarantineManifestJson);
const decodeDeleteQuarantineManifest = decodeJsonResult(DeleteQuarantineManifestSchema);

interface CollectedDeleteEntry {
  readonly fullPath: string;
  readonly bytes: number;
  readonly symlinkTarget?: string | undefined;
}

async function readReparseTargetIfLink(
  candidatePath: string,
  stat: Awaited<ReturnType<typeof NodeFSP.lstat>>,
): Promise<string | undefined> {
  if (stat.isSymbolicLink()) {
    return await NodeFSP.readlink(candidatePath).catch(() => "<symlink>");
  }
  try {
    return await NodeFSP.readlink(candidatePath);
  } catch {
    return undefined;
  }
}

async function unlinkLinkWithoutFollowing(linkPath: string): Promise<void> {
  try {
    await NodeFSP.unlink(linkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EISDIR") {
      await NodeFSP.rmdir(linkPath);
      return;
    }
    throw err;
  }
}

async function collectEntriesForDelete(
  targetPath: string,
  pathApi: Path.Path,
): Promise<{
  readonly missing: boolean;
  readonly entryCount: number;
  readonly nonGitEntryCount: number;
  readonly files: ReadonlyArray<CollectedDeleteEntry>;
}> {
  let stat: Awaited<ReturnType<typeof NodeFSP.lstat>>;
  try {
    stat = await NodeFSP.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { missing: true, entryCount: 0, nonGitEntryCount: 0, files: [] };
    }
    throw err;
  }
  const topLinkTarget = await readReparseTargetIfLink(targetPath, stat);
  if (topLinkTarget !== undefined) {
    return {
      missing: false,
      entryCount: 1,
      nonGitEntryCount: 1,
      files: [{ fullPath: targetPath, bytes: 0, symlinkTarget: topLinkTarget }],
    };
  }
  if (!stat.isDirectory()) {
    return {
      missing: false,
      entryCount: 1,
      nonGitEntryCount: 1,
      files: [{ fullPath: targetPath, bytes: Number(stat.size) }],
    };
  }
  const files: Array<CollectedDeleteEntry> = [];
  let entryCount = 0;
  let nonGitEntryCount = 0;
  const stack: Array<{ readonly dir: string; readonly inGit: boolean }> = [
    { dir: targetPath, inGit: false },
  ];
  while (stack.length > 0) {
    const item = stack.pop()!;
    const children = await NodeFSP.readdir(item.dir, { withFileTypes: true });
    for (const child of children) {
      entryCount += 1;
      const childInGit =
        item.inGit || (item.dir === targetPath && child.name.toLowerCase() === ".git");
      if (!childInGit) {
        nonGitEntryCount += 1;
      }
      const fullPath = pathApi.join(item.dir, child.name);
      const childStat = await NodeFSP.lstat(fullPath);
      const linkTarget = await readReparseTargetIfLink(fullPath, childStat);
      if (linkTarget !== undefined) {
        // Never recurse into symlinks/junctions when counting or moving entries.
        files.push({ fullPath, bytes: 0, symlinkTarget: linkTarget });
      } else if (childStat.isDirectory()) {
        stack.push({ dir: fullPath, inGit: childInGit });
      } else {
        files.push({ fullPath, bytes: Number(childStat.size) });
      }
    }
  }
  return {
    missing: false,
    entryCount: Math.max(1, entryCount),
    nonGitEntryCount,
    files,
  };
}

export interface QuarantineDeleteInput {
  readonly targetPath: string;
  readonly activeWorkspaceRoot: string;
  readonly gitCommonDir?: string | null | undefined;
  readonly quarantineBaseDir?: string | undefined;
  readonly allowInternalGitDirForRollback?: boolean | undefined;
  readonly knownWorkspaceRoots?: ReadonlyArray<string> | undefined;
  readonly explicitApprovalGrantId?: string | undefined;
  readonly trackedRelativePaths?: ReadonlyArray<string> | undefined;
}

export interface QuarantineDeleteResult {
  readonly deletedPath: string;
  readonly entryCount: number;
  readonly quarantinedFiles: number;
  readonly quarantineDirectory: string | null;
  readonly requiredScopes: ReadonlyArray<string>;
}

const resolveDefaultQuarantineBaseDir = Effect.fn(
  "DestructiveOperationGuards.resolveDefaultQuarantineBaseDir",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathApi: Path.Path;
  readonly resolvedWorkspace: string;
  readonly dataRoot: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
}) {
  const { fileSystem, pathApi, resolvedWorkspace } = input;
  const isUsableGitDir = Effect.fnUntraced(function* (candidateDir: string) {
    const stat = yield* fileSystem.stat(candidateDir).pipe(Effect.option);
    if (Option.isNone(stat) || stat.value.type !== "Directory") {
      return false;
    }
    const hasHead = yield* fileSystem
      .exists(pathApi.join(candidateDir, "HEAD"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasHead) {
      return false;
    }
    const cls = classifyProtectedTargetPath({
      targetPath: candidateDir,
      activeWorkspaceRoot: resolvedWorkspace,
      dataRoot: input.dataRoot,
      pathApi,
      platform: input.platform,
      env: input.env,
      homeDirectory: input.homeDirectory,
    });
    return cls.kind === "allowed";
  });

  const dotGitPath = pathApi.join(resolvedWorkspace, ".git");
  const dotGitStat = yield* fileSystem.stat(dotGitPath).pipe(Effect.option);
  if (Option.isSome(dotGitStat)) {
    if (dotGitStat.value.type === "Directory") {
      return dotGitPath;
    }
    if (dotGitStat.value.type === "File") {
      const rawPointer = yield* fileSystem.readFileString(dotGitPath).pipe(Effect.option);
      const match = Option.isSome(rawPointer)
        ? /^gitdir:\s*(.+)$/mu.exec(rawPointer.value.trim())
        : null;
      if (match?.[1]) {
        const resolvedGitDir = pathApi.resolve(resolvedWorkspace, match[1].trim());
        const commonRel = yield* fileSystem
          .readFileString(pathApi.join(resolvedGitDir, "commondir"))
          .pipe(Effect.option);
        if (Option.isSome(commonRel) && commonRel.value.trim().length > 0) {
          const commonDir = pathApi.resolve(resolvedGitDir, commonRel.value.trim());
          if (yield* isUsableGitDir(commonDir)) {
            return commonDir;
          }
        }
        if (yield* isUsableGitDir(resolvedGitDir)) {
          return resolvedGitDir;
        }
      }
    }
  }
  return pathApi.join(resolvedWorkspace, ".zain-quarantine");
});

/**
 * Guarded delete for agent/workbench paths (`Z-19`): refuses protected/OneDrive/worktree targets,
 * enforces Core approval for bulk (>25), outside-workspace, or tracked deletes, and quarantines by default.
 */
export const quarantineAndDeletePath = Effect.fn(
  "DestructiveOperationGuards.quarantineAndDeletePath",
)(function* (input: QuarantineDeleteInput) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const platform = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Platform), () =>
    HostProcess.Platform.defaultValue(),
  );
  const env = Option.getOrElse(
    yield* Effect.serviceOption(HostProcess.Environment),
    () => ({}) as NodeJS.ProcessEnv,
  );
  const homeDirectory = Option.getOrElse(
    yield* Effect.serviceOption(HostProcess.HomeDirectory),
    () => HostProcess.HomeDirectory.defaultValue(),
  );
  const bypass = Option.getOrUndefined(yield* Effect.serviceOption(DestructiveGuardBypassService));
  const capturedCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
  const capturedEventStore = yield* Effect.serviceOption(OrchestrationEventStore);
  const capturedProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const capturedProjectionStore = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);

  const resolvedTarget = pathApi.resolve(input.targetPath);
  const resolvedWorkspace = pathApi.resolve(input.activeWorkspaceRoot);
  const dataRoot = Option.isSome(capturedCoreBridge)
    ? capturedCoreBridge.value.dataRoot
    : undefined;
  const explicitQuarantineBase = input.quarantineBaseDir ?? input.gitCommonDir ?? undefined;
  const quarantineBase = pathApi.resolve(
    explicitQuarantineBase ??
      (yield* resolveDefaultQuarantineBaseDir({
        fileSystem,
        pathApi,
        resolvedWorkspace,
        dataRoot,
        platform,
        env,
        homeDirectory,
      })),
  );

  const rollbackInternalGitOnly =
    input.allowInternalGitDirForRollback === true && resolvedTarget === resolvedWorkspace;
  if (bypass?.skipProtectedPathGuard !== true) {
    const targetVariants = comparablePathVariants(resolvedTarget, platform);
    const protectedGitRoots = [
      ...comparablePathVariants(quarantineBase, platform),
      ...(rollbackInternalGitOnly
        ? []
        : comparablePathVariants(pathApi.join(resolvedWorkspace, ".git"), platform)),
    ];
    if (
      targetVariants.some((tNorm) =>
        protectedGitRoots.some(
          (gNorm) => isEqualOrNested(gNorm, tNorm) || isEqualOrNested(tNorm, gNorm),
        ),
      )
    ) {
      return yield* new DestructiveGuardError({
        reason: "protected_path",
        operation: "quarantineAndDeletePath",
        targetPath: resolvedTarget,
        detail: `Refusing raw deletion of '${resolvedTarget}' because it overlaps protected Git/quarantine metadata '${quarantineBase}'.`,
        requiredScopes: ["protected_path"],
      });
    }
  }

  if (bypass?.skipWorktreeDeleteGuard !== true) {
    if (input.gitCommonDir) {
      const activeRegistered = yield* isRegisteredActiveWorktreePath({
        gitCommonDir: input.gitCommonDir,
        targetPath: resolvedTarget,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new DestructiveGuardError({
              reason: "worktree_folder_delete_forbidden",
              operation: "quarantineAndDeletePath.worktreeManifest",
              targetPath: resolvedTarget,
              detail: `Refusing deletion while worktree manifest check failed closed: ${cause.message}`,
              requiredScopes: ["direct_worktree_folder_delete"],
              cause,
            }),
        ),
      );
      if (activeRegistered) {
        return yield* new DestructiveGuardError({
          reason: "worktree_folder_delete_forbidden",
          operation: "quarantineAndDeletePath",
          targetPath: resolvedTarget,
          detail: `Refusing direct deletion of active worktree '${resolvedTarget}'; remove worktrees only via git worktree remove.`,
          requiredScopes: ["direct_worktree_folder_delete"],
        });
      }
    }
    const dotGitFile = pathApi.join(resolvedTarget, ".git");
    const dotGitContent = yield* fileSystem.readFileString(dotGitFile).pipe(Effect.option);
    if (Option.isSome(dotGitContent) && /^gitdir:\s+/mu.test(dotGitContent.value)) {
      return yield* new DestructiveGuardError({
        reason: "worktree_folder_delete_forbidden",
        operation: "quarantineAndDeletePath",
        targetPath: resolvedTarget,
        detail: `Refusing direct deletion of linked git worktree '${resolvedTarget}'; use git worktree remove.`,
        requiredScopes: ["direct_worktree_folder_delete"],
      });
    }
  }

  const classification = classifyProtectedTargetPath({
    targetPath: resolvedTarget,
    activeWorkspaceRoot: resolvedWorkspace,
    knownWorkspaceRoots: input.knownWorkspaceRoots,
    dataRoot,
    pathApi,
    platform,
    env,
    homeDirectory,
  });

  if (classification.kind === "onedrive_synced" && bypass?.skipOneDriveGuard !== true) {
    return yield* new DestructiveGuardError({
      reason: "onedrive_synced_path",
      operation: "quarantineAndDeletePath",
      targetPath: resolvedTarget,
      detail: classification.reason,
      requiredScopes: ["onedrive_unallowlisted"],
    });
  }

  if (
    (classification.kind === "data_root" ||
      classification.kind === "sibling_workspace" ||
      classification.kind === "protected_user_or_system_root") &&
    bypass?.skipProtectedPathGuard !== true
  ) {
    return yield* new DestructiveGuardError({
      reason:
        classification.kind === "data_root"
          ? "data_root"
          : classification.kind === "sibling_workspace"
            ? "sibling_workspace"
            : "protected_path",
      operation: "quarantineAndDeletePath",
      targetPath: resolvedTarget,
      detail: classification.reason,
      requiredScopes:
        classification.kind === "sibling_workspace" ? ["sibling_workspace"] : ["protected_path"],
    });
  }

  const collected = yield* Effect.tryPromise({
    try: () => collectEntriesForDelete(resolvedTarget, pathApi),
    catch: (cause) =>
      new DestructiveGuardError({
        reason: "quarantine_failed",
        operation: "quarantineAndDeletePath.scan",
        targetPath: resolvedTarget,
        detail: `Failed to inspect deletion target '${resolvedTarget}': ${String(cause)}`,
        cause,
      }),
  });
  if (collected.missing) {
    return {
      deletedPath: resolvedTarget,
      entryCount: 0,
      quarantinedFiles: 0,
      quarantineDirectory: null,
      requiredScopes: [],
    } satisfies QuarantineDeleteResult;
  }

  const bulkThresholdEntryCount = rollbackInternalGitOnly
    ? collected.nonGitEntryCount
    : collected.entryCount;
  const requiredScopes: Array<string> = [];
  if (bypass?.skipBulkDeleteGuard !== true) {
    if (bulkThresholdEntryCount > BULK_DELETE_ENTRY_THRESHOLD) {
      requiredScopes.push("bulk_delete");
    }
    if (classification.outsideWorkspace) {
      requiredScopes.push("out_of_worktree_write");
    }
    if ((input.trackedRelativePaths?.length ?? 0) > 0) {
      requiredScopes.push("tracked_tree_delete");
    }
  }

  const coreEnforced = Option.isSome(capturedCoreBridge)
    ? yield* isCoreBridgeMediationEnforced(capturedCoreBridge.value)
    : false;
  if (requiredScopes.length > 0 && input.explicitApprovalGrantId === undefined && !coreEnforced) {
    return yield* new DestructiveGuardError({
      reason: "approval_required",
      operation: "quarantineAndDeletePath",
      targetPath: resolvedTarget,
      requiredScopes,
      detail: `Destructive delete of '${resolvedTarget}' (${collected.entryCount} entries) requires A2 approval (${requiredScopes.join(", ")}).`,
    });
  }

  const executeQuarantinedDelete = Effect.gen(function* () {
    if (bypass?.skipQuarantineOnDelete === true) {
      yield* fileSystem.remove(resolvedTarget, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new DestructiveGuardError({
              reason: "quarantine_failed",
              operation: "quarantineAndDeletePath.remove",
              targetPath: resolvedTarget,
              detail: `Failed to delete '${resolvedTarget}': ${String(cause)}`,
              cause,
            }),
        ),
      );
      return {
        deletedPath: resolvedTarget,
        entryCount: collected.entryCount,
        quarantinedFiles: 0,
        quarantineDirectory: null,
        requiredScopes,
      } satisfies QuarantineDeleteResult;
    }

    yield* checkVolumeDiskReserve(quarantineBase, 4096, "quarantineAndDeletePath");
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const stamp = `delete-${createdAt.replaceAll(":", "").replaceAll(".", "")}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const quarantineDirectory = pathApi.join(quarantineBase, DELETE_QUARANTINE_DIR_NAME, stamp);
    yield* fileSystem.makeDirectory(quarantineDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new DestructiveGuardError({
            reason: "quarantine_failed",
            operation: "quarantineAndDeletePath.mkdir",
            targetPath: resolvedTarget,
            detail: `Failed to create quarantine directory '${quarantineDirectory}': ${String(cause)}`,
            cause,
          }),
      ),
    );

    const manifestEntries: Array<DeleteQuarantineManifestEntry> = [];
    for (const file of collected.files) {
      const normalizedFull = pathApi.resolve(file.fullPath);
      const relFromWorkspace = pathApi.relative(resolvedWorkspace, normalizedFull);
      const insideWorkspace =
        relFromWorkspace !== "" &&
        !relFromWorkspace.startsWith("..") &&
        !pathApi.isAbsolute(relFromWorkspace);
      const relFromTarget = pathApi.relative(resolvedTarget, normalizedFull);
      const relOutside =
        relFromTarget !== "" &&
        !relFromTarget.startsWith("..") &&
        !pathApi.isAbsolute(relFromTarget)
          ? pathApi.join("outside", relFromTarget)
          : pathApi.join("outside", pathApi.basename(normalizedFull));
      const relSafe = insideWorkspace ? relFromWorkspace : relOutside;
      const destPath = pathApi.join(quarantineDirectory, relSafe);
      if (file.symlinkTarget !== undefined) {
        yield* Effect.tryPromise({
          try: () => unlinkLinkWithoutFollowing(normalizedFull),
          catch: (cause) =>
            new DestructiveGuardError({
              reason: "quarantine_failed",
              operation: "quarantineAndDeletePath.unlinkLink",
              targetPath: normalizedFull,
              detail: `Failed to unlink symlink/junction '${normalizedFull}': ${String(cause)}`,
              cause,
            }),
        });
        manifestEntries.push({
          relativePath: relSafe.replace(/\\/gu, "/"),
          quarantinePath: destPath,
          bytes: 0,
          symlinkTarget: file.symlinkTarget,
          ...(!insideWorkspace ? { originalAbsolutePath: normalizedFull } : {}),
        });
        continue;
      }

      yield* fileSystem.makeDirectory(pathApi.dirname(destPath), { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new DestructiveGuardError({
              reason: "quarantine_failed",
              operation: "quarantineAndDeletePath.mkdirParent",
              targetPath: normalizedFull,
              detail: `Failed to prepare quarantine directory for '${relSafe}': ${String(cause)}`,
              cause,
            }),
        ),
      );
      yield* fileSystem.rename(normalizedFull, destPath).pipe(
        Effect.catch(() =>
          fileSystem
            .copyFile(normalizedFull, destPath)
            .pipe(Effect.andThen(fileSystem.remove(normalizedFull))),
        ),
        Effect.mapError(
          (cause) =>
            new DestructiveGuardError({
              reason: "quarantine_failed",
              operation: "quarantineAndDeletePath.move",
              targetPath: normalizedFull,
              detail: `Failed to move '${normalizedFull}' to quarantine: ${String(cause)}`,
              cause,
            }),
        ),
      );
      manifestEntries.push({
        relativePath: relSafe.replace(/\\/gu, "/"),
        quarantinePath: destPath,
        bytes: file.bytes,
        ...(!insideWorkspace ? { originalAbsolutePath: normalizedFull } : {}),
      });
    }

    const encodedManifest = yield* encodeDeleteQuarantineManifest({
      createdAt,
      workspaceCwd: resolvedWorkspace,
      checkpointRef: "z19-delete-quarantine",
      entries: manifestEntries,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new DestructiveGuardError({
            reason: "quarantine_failed",
            operation: "quarantineAndDeletePath.encodeManifest",
            targetPath: resolvedTarget,
            detail: `Failed to encode delete quarantine manifest: ${String(cause)}`,
            cause,
          }),
      ),
    );
    yield* fileSystem
      .writeFileString(pathApi.join(quarantineDirectory, "manifest.json"), `${encodedManifest}\n`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new DestructiveGuardError({
              reason: "quarantine_failed",
              operation: "quarantineAndDeletePath.writeManifest",
              targetPath: resolvedTarget,
              detail: `Failed to write delete quarantine manifest: ${String(cause)}`,
              cause,
            }),
        ),
      );
    // Remaining directories under targetPath are now empty of moved files; remove cleanly without touching quarantineDirectory.
    const targetNorm = normalizeForCompare(pathApi, resolvedTarget, platform);
    const quarantineDirNorm = normalizeForCompare(pathApi, quarantineDirectory, platform);
    if (!isEqualOrNested(targetNorm, quarantineDirNorm)) {
      yield* fileSystem.remove(resolvedTarget, { recursive: true }).pipe(Effect.ignore);
    }

    return {
      deletedPath: resolvedTarget,
      entryCount: collected.entryCount,
      quarantinedFiles: manifestEntries.length,
      quarantineDirectory,
      requiredScopes,
    } satisfies QuarantineDeleteResult;
  });

  const founderOneDriveAllowlisted =
    isOneDriveWorkspaceAllowlisted(resolvedWorkspace, env, platform) &&
    isOneDriveWorkspaceAllowlisted(resolvedTarget, env, platform);
  const policyScopes = founderOneDriveAllowlisted
    ? [...requiredScopes, "founder_cloud_reparse_allowlisted"]
    : requiredScopes;

  const authority = Option.getOrUndefined(yield* Effect.serviceOption(CoreCallerAuthority));
  return yield* mediateServerEffect({
    capturedCoreBridge,
    capturedEventStore,
    capturedProjectStore,
    capturedProjectionStore,
    projectId: resolvedWorkspace,
    cwd: resolvedWorkspace,
    streamId: resolvedWorkspace,
    operationPrefix: "z19-delete",
    effectClass:
      bulkThresholdEntryCount > BULK_DELETE_ENTRY_THRESHOLD ? "fs.delete.bulk" : "fs.delete",
    exactTarget: resolvedTarget,
    inputPayload: buildQuarantineDeleteInputPayload({
      resolvedTarget,
      entryCount: collected.entryCount,
      requiredScopes,
      trackedRelativePathCount: input.trackedRelativePaths?.length ?? 0,
    }),
    scopes: policyScopes,
    ...(requiredScopes.length > 0 ? { requireExplicitGrant: true } : {}),
    ...(input.explicitApprovalGrantId !== undefined
      ? { authorizationGrantId: input.explicitApprovalGrantId }
      : {}),
    mapMediationError: (reason, cause) =>
      new DestructiveGuardError({
        reason:
          classification.kind === "onedrive_synced"
            ? "onedrive_synced_path"
            : requiredScopes.length > 0
              ? "approval_required"
              : "protected_path",
        operation: "quarantineAndDeletePath.coreMediation",
        targetPath: resolvedTarget,
        requiredScopes,
        detail: reason,
        ...(cause !== undefined ? { cause } : {}),
      }),
    run: () =>
      authority !== undefined
        ? executeQuarantinedDelete.pipe(Effect.provideService(CoreCallerAuthority, authority))
        : executeQuarantinedDelete,
  });
});

/** Round-trip restore every file recorded in a `quarantineAndDeletePath` manifest (`Z-19`). */
export const restoreQuarantinedDeletion = Effect.fn(
  "DestructiveOperationGuards.restoreQuarantinedDeletion",
)(function* (input: {
  readonly workspaceCwd: string;
  readonly quarantineDirectory: string;
  readonly gitCommonDir?: string | undefined;
  readonly knownWorkspaceRoots?: ReadonlyArray<string> | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathApi = yield* Path.Path;
  const platform = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Platform), () =>
    HostProcess.Platform.defaultValue(),
  );
  const env = Option.getOrElse(yield* Effect.serviceOption(HostProcess.Environment), () =>
    HostProcess.Environment.defaultValue(),
  );
  const homeDirectory = Option.getOrElse(
    yield* Effect.serviceOption(HostProcess.HomeDirectory),
    () => HostProcess.HomeDirectory.defaultValue(),
  );
  const capturedCoreBridge = yield* Effect.serviceOption(CoreBridgeService);
  const dataRoot = Option.isSome(capturedCoreBridge)
    ? capturedCoreBridge.value.dataRoot
    : undefined;

  const resolvedQuarantineDir = pathApi.resolve(input.quarantineDirectory);
  const qDirVariants = comparablePathVariants(resolvedQuarantineDir, platform);
  const manifestPath = pathApi.join(resolvedQuarantineDir, "manifest.json");
  const raw = yield* fileSystem.readFileString(manifestPath);
  const parsed = decodeDeleteQuarantineManifest(raw);
  if (Result.isFailure(parsed)) {
    return yield* new DestructiveGuardError({
      reason: "quarantine_failed",
      operation: "restoreQuarantinedDeletion",
      targetPath: input.quarantineDirectory,
      detail: "Invalid quarantine manifest JSON",
    });
  }
  const restored: Array<string> = [];
  for (const entry of parsed.success.entries) {
    if (entry.symlinkTarget !== undefined) {
      // Never materialize symlink/junction targets back out of quarantine manifests.
      continue;
    }
    if (entry.originalAbsolutePath !== undefined) {
      const quarantinedSource = pathApi.resolve(entry.quarantinePath);
      const qSrcVariants = comparablePathVariants(quarantinedSource, platform);
      const insideQuarantine = qSrcVariants.every((srcNorm) =>
        qDirVariants.some((dirNorm) => isEqualOrNested(dirNorm, srcNorm)),
      );
      if (!insideQuarantine) {
        return yield* new DestructiveGuardError({
          reason: "quarantine_failed",
          operation: "restoreQuarantinedDeletion",
          targetPath: quarantinedSource,
          detail: `Quarantine source '${entry.quarantinePath}' escapes quarantine directory '${resolvedQuarantineDir}'.`,
        });
      }
      const sourceStat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(quarantinedSource),
        catch: (cause) =>
          new DestructiveGuardError({
            reason: "quarantine_failed",
            operation: "restoreQuarantinedDeletion",
            targetPath: quarantinedSource,
            detail: `Failed to inspect quarantine source '${quarantinedSource}': ${String(cause)}`,
            cause,
          }),
      });
      if (sourceStat.isSymbolicLink()) {
        return yield* new DestructiveGuardError({
          reason: "quarantine_failed",
          operation: "restoreQuarantinedDeletion",
          targetPath: quarantinedSource,
          detail: `Refusing symlink quarantine source '${quarantinedSource}'.`,
        });
      }
      const restoreDest = pathApi.resolve(entry.originalAbsolutePath);
      const restoreClassification = classifyProtectedTargetPath({
        targetPath: restoreDest,
        activeWorkspaceRoot: input.workspaceCwd,
        knownWorkspaceRoots: input.knownWorkspaceRoots,
        dataRoot,
        pathApi,
        platform,
        env,
        homeDirectory,
      });
      if (restoreClassification.kind !== "allowed") {
        return yield* new DestructiveGuardError({
          reason:
            restoreClassification.kind === "data_root"
              ? "data_root"
              : restoreClassification.kind === "onedrive_synced"
                ? "onedrive_synced_path"
                : restoreClassification.kind === "sibling_workspace"
                  ? "sibling_workspace"
                  : "protected_path",
          operation: "restoreQuarantinedDeletion",
          targetPath: restoreDest,
          detail: `Refusing quarantine restore into protected destination '${restoreDest}': ${restoreClassification.reason}`,
        });
      }
      yield* fileSystem.makeDirectory(pathApi.dirname(restoreDest), { recursive: true });
      yield* fileSystem.copyFile(quarantinedSource, restoreDest);
      restored.push(entry.originalAbsolutePath);
    } else {
      yield* restoreCheckpointQuarantineEntry({
        workspaceCwd: input.workspaceCwd,
        quarantineDirectory: resolvedQuarantineDir,
        relativePath: entry.relativePath,
        ...(input.gitCommonDir !== undefined ? { gitCommonDir: input.gitCommonDir } : {}),
      });
      restored.push(entry.relativePath);
    }
  }
  return restored;
});
