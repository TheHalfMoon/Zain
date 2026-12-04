import type { CodeReviewFindingAnchor } from "@thehalfmoon/contracts";

export interface RelocatedFindingSpan {
  readonly status: "exact" | "relocated" | "stale";
  readonly startLine: number;
  readonly endLine: number;
}

function splitBufferLines(content: string): ReadonlyArray<string> {
  const normalized = content.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function matchesLinesAt(
  lines: ReadonlyArray<string>,
  startIdx: number,
  targetLines: ReadonlyArray<string>,
): boolean {
  if (startIdx < 0 || startIdx + targetLines.length > lines.length) {
    return false;
  }
  for (let i = 0; i < targetLines.length; i += 1) {
    if (lines[startIdx + i] !== targetLines[i]) {
      return false;
    }
  }
  return true;
}

function scoreContextAt(
  lines: ReadonlyArray<string>,
  startIdx: number,
  anchor: CodeReviewFindingAnchor,
): number {
  let score = 0;
  const beforeLen = anchor.contextBefore.length;
  for (let i = 0; i < beforeLen; i += 1) {
    const lineIdx = startIdx - beforeLen + i;
    if (lineIdx >= 0 && lines[lineIdx] === anchor.contextBefore[i]) {
      score += 1;
    }
  }
  const afterStart = startIdx + anchor.targetLines.length;
  for (let i = 0; i < anchor.contextAfter.length; i += 1) {
    const lineIdx = afterStart + i;
    if (lineIdx < lines.length && lines[lineIdx] === anchor.contextAfter[i]) {
      score += 1;
    }
  }
  return score;
}

function pickUniqueContextWinner(
  lines: ReadonlyArray<string>,
  candidates: ReadonlyArray<number>,
  anchor: CodeReviewFindingAnchor,
): number | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0] ?? null;

  let bestScore = -1;
  let bestIdx: number | null = null;
  let tied = false;
  for (const idx of candidates) {
    const score = scoreContextAt(lines, idx, anchor);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return !tied && bestScore > 0 ? bestIdx : null;
}

/**
 * Re-anchors a persisted code-review finding inside a live or freshly loaded buffer
 * so line insertions/deletions above the finding shift markers smoothly even before editing.
 */
export function relocateFindingInBuffer(
  anchor: CodeReviewFindingAnchor,
  currentContent: string,
  _isDirty: boolean,
): RelocatedFindingSpan {
  if (anchor.targetLines.length === 0) {
    return {
      status: "exact",
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }

  const lines = splitBufferLines(currentContent);
  const maxStart = lines.length - anchor.targetLines.length;
  if (maxStart < 0) {
    return {
      status: "stale",
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }

  const exactIdx = anchor.startLine - 1;
  if (
    exactIdx >= 0 &&
    exactIdx <= maxStart &&
    matchesLinesAt(lines, exactIdx, anchor.targetLines)
  ) {
    return {
      status: "exact",
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }
  const zeroAnchor = Math.max(0, Math.min(exactIdx, maxStart));

  const windowLow = Math.max(0, zeroAnchor - 50);
  const windowHigh = Math.min(maxStart, zeroAnchor + 50);
  const windowMatches: Array<number> = [];
  for (let idx = windowLow; idx <= windowHigh; idx += 1) {
    if (matchesLinesAt(lines, idx, anchor.targetLines)) {
      windowMatches.push(idx);
    }
  }
  const bestWindow = pickUniqueContextWinner(lines, windowMatches, anchor);
  if (bestWindow !== null) {
    return {
      status: "relocated",
      startLine: bestWindow + 1,
      endLine: bestWindow + anchor.targetLines.length,
    };
  }

  const wholeMatches: Array<number> = [];
  for (let idx = 0; idx <= maxStart; idx += 1) {
    if (matchesLinesAt(lines, idx, anchor.targetLines)) {
      wholeMatches.push(idx);
    }
  }
  const bestWhole = pickUniqueContextWinner(lines, wholeMatches, anchor);
  if (bestWhole !== null) {
    return {
      status: "relocated",
      startLine: bestWhole + 1,
      endLine: bestWhole + anchor.targetLines.length,
    };
  }

  return {
    status: "stale",
    startLine: anchor.startLine,
    endLine: anchor.endLine,
  };
}
