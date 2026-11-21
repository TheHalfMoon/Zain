import type { CheckpointQuarantineListing, EnvironmentId } from "@thehalfmoon/contracts";

export type QuarantineEntrySelection = {
  readonly quarantineDirectory: string;
  readonly relativePath: string;
};

/** Workspace the Settings quarantine list/restore RPCs target. */
export type QuarantineWorkspaceTarget = {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
};

/**
 * Settings is a sibling of the thread URL, so the active-thread target is often null.
 * Prefer the open thread, then an explicit settings project/checkout scope, then the sole project.
 */
export function resolveQuarantineWorkspaceTarget(input: {
  readonly active: QuarantineWorkspaceTarget | null;
  readonly scopedMember: QuarantineWorkspaceTarget | null;
  readonly soleProject: QuarantineWorkspaceTarget | null;
}): QuarantineWorkspaceTarget | null {
  return input.active ?? input.scopedMember ?? input.soleProject;
}

export function quarantineEntryKey(quarantineDirectory: string, relativePath: string): string {
  return `${quarantineDirectory}\0${relativePath}`;
}

export function parseQuarantineEntryKey(key: string): QuarantineEntrySelection | null {
  const separator = key.indexOf("\0");
  if (separator <= 0 || separator === key.length - 1) return null;
  return {
    quarantineDirectory: key.slice(0, separator),
    relativePath: key.slice(separator + 1),
  };
}

export function quarantineListingSummary(listing: CheckpointQuarantineListing): string {
  const count = listing.entries.length;
  const files = count === 1 ? "1 file" : `${count} files`;
  return `${files} · ${listing.createdAt}`;
}

export function totalQuarantineEntryCount(
  quarantines: ReadonlyArray<CheckpointQuarantineListing>,
): number {
  return quarantines.reduce((sum, listing) => sum + listing.entries.length, 0);
}
