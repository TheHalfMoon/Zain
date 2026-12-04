import type { CodeReviewFindingAnchor } from "@thehalfmoon/contracts";

export function splitContentLines(content: string): ReadonlyArray<string> {
  const normalized = content.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function buildFindingAnchor(
  blobOid: string,
  content: string,
  startLine: number,
  endLine: number,
): CodeReviewFindingAnchor {
  const lines = splitContentLines(content);
  const safeStart = Math.max(1, Math.min(startLine, Math.max(1, lines.length)));
  const safeEnd = Math.max(safeStart, Math.min(endLine, Math.max(safeStart, lines.length)));
  const targetLines = lines.slice(safeStart - 1, safeEnd);
  const contextBefore = lines.slice(Math.max(0, safeStart - 4), safeStart - 1);
  const contextAfter = lines.slice(safeEnd, safeEnd + 3);
  return {
    blobOid,
    startLine: safeStart,
    endLine: safeEnd,
    targetLines: [...targetLines],
    contextBefore: [...contextBefore],
    contextAfter: [...contextAfter],
  };
}

function matchesLinesAt(
  lines: ReadonlyArray<string>,
  startIdx: number,
  targetLines: ReadonlyArray<string>,
): boolean {
  if (startIdx < 0 || startIdx + targetLines.length > lines.length) {
    return false;
  }
  for (let i = 0; i < targetLines.length; i++) {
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
  for (let i = 0; i < beforeLen; i++) {
    const lineIdx = startIdx - beforeLen + i;
    if (lineIdx >= 0 && lines[lineIdx] === anchor.contextBefore[i]) {
      score += 1;
    }
  }
  const afterStart = startIdx + anchor.targetLines.length;
  for (let i = 0; i < anchor.contextAfter.length; i++) {
    const lineIdx = afterStart + i;
    if (lineIdx < lines.length && lines[lineIdx] === anchor.contextAfter[i]) {
      score += 1;
    }
  }
  return score;
}

export function relocateFindingAnchor(
  anchor: CodeReviewFindingAnchor,
  updatedBlobOid: string,
  updatedContent: string,
): {
  readonly status: "exact" | "relocated" | "stale";
  readonly startLine: number;
  readonly endLine: number;
} {
  if (updatedBlobOid === anchor.blobOid) {
    return {
      status: "exact",
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }
  if (anchor.targetLines.length === 0) {
    return {
      status: "stale",
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }
  const lines = splitContentLines(updatedContent);
  const maxStart = lines.length - anchor.targetLines.length;
  if (maxStart < 0) {
    return {
      status: "stale",
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }

  const pickBest = (candidates: ReadonlyArray<number>): number | null => {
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
  };

  const zeroAnchor = anchor.startLine - 1;
  const windowLow = Math.max(0, zeroAnchor - 50);
  const windowHigh = Math.min(maxStart, zeroAnchor + 50);
  const windowMatches: Array<number> = [];
  for (let idx = windowLow; idx <= windowHigh; idx++) {
    if (matchesLinesAt(lines, idx, anchor.targetLines)) {
      windowMatches.push(idx);
    }
  }
  const bestWindow = pickBest(windowMatches);
  if (bestWindow !== null) {
    return {
      status: "relocated",
      startLine: bestWindow + 1,
      endLine: bestWindow + anchor.targetLines.length,
    };
  }

  const wholeMatches: Array<number> = [];
  for (let idx = 0; idx <= maxStart; idx++) {
    if (matchesLinesAt(lines, idx, anchor.targetLines)) {
      wholeMatches.push(idx);
    }
  }
  const bestWhole = pickBest(wholeMatches);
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
