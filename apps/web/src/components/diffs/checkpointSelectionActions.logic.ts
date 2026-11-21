/**
 * Z-31 DiffPanel helpers: build reject RPC payloads and local accept (leave-bytes) keys.
 *
 * Reject restores from the *pre-turn* checkpoint (diff `fromTurnCount`).
 * Accept never writes — it only records viewed/leave-bytes state in the UI.
 */

export type CheckpointRejectSelection =
  | { readonly kind: "file" }
  | { readonly kind: "hunkIndex"; readonly hunkIndex: number };

export type CheckpointRejectRequest = {
  readonly cwd: string;
  readonly relativePath: string;
  readonly checkpointRef: string;
  readonly selection: CheckpointRejectSelection;
};

export type CheckpointAcceptKey =
  | { readonly kind: "file"; readonly relativePath: string }
  | { readonly kind: "hunk"; readonly relativePath: string; readonly hunkIndex: number };

/** Derive the pre-turn checkpoint ref from a post-turn `.../ordinal/N` ref. */
export function resolvePreTurnCheckpointRef(
  selectedCheckpointRef: string,
  fromTurnCount: number,
): string | null {
  if (!Number.isInteger(fromTurnCount) || fromTurnCount < 0) return null;
  const match = /^(.*\/ordinal\/)\d+$/.exec(selectedCheckpointRef);
  if (match === null) return null;
  return `${match[1]}${fromTurnCount}`;
}

/**
 * Prefer an explicit previous-turn summary ref when available; otherwise rewrite
 * the selected turn's ordinal ref to `fromTurnCount`.
 */
export function resolveRejectCheckpointRef(input: {
  readonly selectedCheckpointRef: string;
  readonly fromTurnCount: number;
  readonly previousCheckpointRef?: string | null;
}): string | null {
  if (
    typeof input.previousCheckpointRef === "string" &&
    input.previousCheckpointRef.trim().length > 0
  ) {
    return input.previousCheckpointRef;
  }
  return resolvePreTurnCheckpointRef(input.selectedCheckpointRef, input.fromTurnCount);
}

export function buildRejectCheckpointRequest(input: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly checkpointRef: string;
  readonly selection: CheckpointRejectSelection;
}): CheckpointRejectRequest | null {
  const cwd = input.cwd.trim();
  const relativePath = input.relativePath.trim();
  const checkpointRef = input.checkpointRef.trim();
  if (cwd.length === 0 || relativePath.length === 0 || checkpointRef.length === 0) return null;
  if (
    relativePath.includes("..") ||
    relativePath.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(relativePath)
  ) {
    return null;
  }
  if (input.selection.kind === "hunkIndex") {
    if (!Number.isInteger(input.selection.hunkIndex) || input.selection.hunkIndex < 0) return null;
  }
  return {
    cwd,
    relativePath,
    checkpointRef,
    selection: input.selection,
  };
}

export function acceptSelectionKey(selection: CheckpointAcceptKey): string {
  return selection.kind === "file"
    ? `file:${selection.relativePath}`
    : `hunk:${selection.relativePath}:${selection.hunkIndex}`;
}

export function isAccepted(accepted: ReadonlySet<string>, selection: CheckpointAcceptKey): boolean {
  if (accepted.has(acceptSelectionKey(selection))) return true;
  if (selection.kind === "hunk") {
    return accepted.has(acceptSelectionKey({ kind: "file", relativePath: selection.relativePath }));
  }
  return false;
}

export function withAccepted(
  accepted: ReadonlySet<string>,
  selection: CheckpointAcceptKey,
): ReadonlySet<string> {
  const next = new Set(accepted);
  next.add(acceptSelectionKey(selection));
  return next;
}

export function hunkActionLabels(hunkCount: number): ReadonlyArray<{
  readonly hunkIndex: number;
  readonly label: string;
}> {
  if (!Number.isInteger(hunkCount) || hunkCount <= 0) return [];
  return Array.from({ length: hunkCount }, (_, hunkIndex) => ({
    hunkIndex,
    label: hunkCount === 1 ? "Reject hunk" : `Reject hunk ${hunkIndex + 1}`,
  }));
}
