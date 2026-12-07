// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

export interface FuzzyMatchResult {
  readonly value: string;
  readonly distance: number;
  readonly similarity: number;
  readonly startIndex: number;
  readonly endIndex: number;
}

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[n]!;
}

/** Recursive closest-window fuzzy search adapted from Desktop Commander without disk logging. */
export function recursiveFuzzyIndexOf(
  text: string,
  query: string,
  start = 0,
  end = text.length,
): FuzzyMatchResult {
  if (query.length === 0 || text.length === 0) {
    return { value: "", distance: query.length, similarity: 0, startIndex: start, endIndex: start };
  }
  const boundedStart = Math.max(0, start);
  const boundedEnd = Math.min(text.length, end);
  if (boundedEnd - boundedStart <= Math.max(64, query.length * 2)) {
    const windowSize = Math.max(1, query.length);
    let best: FuzzyMatchResult = {
      value: text.slice(boundedStart, Math.min(boundedEnd, boundedStart + windowSize)),
      distance: Number.MAX_SAFE_INTEGER,
      similarity: 0,
      startIndex: boundedStart,
      endIndex: Math.min(boundedEnd, boundedStart + windowSize),
    };
    const step = Math.max(1, Math.floor(windowSize / 8));
    for (let idx = boundedStart; idx <= Math.max(boundedStart, boundedEnd - 1); idx += step) {
      for (const lenDelta of [0, -Math.floor(windowSize * 0.1), Math.floor(windowSize * 0.1)]) {
        const len = Math.max(1, Math.min(boundedEnd - idx, windowSize + lenDelta));
        const candidate = text.slice(idx, idx + len);
        const distance = levenshteinDistance(candidate, query);
        const maxLen = Math.max(candidate.length, query.length);
        const similarity = maxLen === 0 ? 1 : 1 - distance / maxLen;
        if (distance < best.distance) {
          best = { value: candidate, distance, similarity, startIndex: idx, endIndex: idx + len };
        }
      }
    }
    return best;
  }

  const mid = boundedStart + Math.floor((boundedEnd - boundedStart) / 2);
  const overlap = Math.min(boundedEnd - boundedStart, query.length * 2);
  const left = recursiveFuzzyIndexOf(
    text,
    query,
    boundedStart,
    Math.min(boundedEnd, mid + overlap),
  );
  const right = recursiveFuzzyIndexOf(
    text,
    query,
    Math.max(boundedStart, mid - overlap),
    boundedEnd,
  );
  return left.distance <= right.distance ? left : right;
}

export function formatInlineCharacterDiff(expected: string, actual: string): string {
  let prefix = 0;
  while (
    prefix < expected.length &&
    prefix < actual.length &&
    expected.charCodeAt(prefix) === actual.charCodeAt(prefix)
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < expected.length - prefix &&
    suffix < actual.length - prefix &&
    expected.charCodeAt(expected.length - 1 - suffix) ===
      actual.charCodeAt(actual.length - 1 - suffix)
  ) {
    suffix++;
  }
  const head = expected.slice(0, prefix);
  const removed = expected.slice(prefix, expected.length - suffix);
  const added = actual.slice(prefix, actual.length - suffix);
  const tail = suffix > 0 ? expected.slice(expected.length - suffix) : "";
  return `${head}{-}${removed}{/-}{+}${added}{/+}${tail}`
    .replace("{-}", "{-")
    .replace("{/-}", "-}")
    .replace("{+}", "{+")
    .replace("{/+}", "+}");
}
