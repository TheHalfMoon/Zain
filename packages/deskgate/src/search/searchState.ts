// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

export const MAX_SEARCH_PAGE_RESULTS = 500;
export const DEFAULT_SEARCH_MAX_RESULTS = 1000;
export const MAX_SEARCH_TOTAL_RESULTS = 5000;

export type DeskGateSearchType = "files" | "content";

export interface DeskGateSearchResultEntry {
  readonly file: string;
  readonly line?: number | undefined;
  readonly match?: string | undefined;
}

/** Validates a ripgrep file-glob filter against CLI flag injection and traversal (`H-04`). */
export function validateSearchFilePattern(filePattern: string | undefined): string | null {
  if (filePattern === undefined) return null;
  const trimmed = filePattern.trim();
  if (trimmed.length === 0) return null;
  if (
    trimmed.length > 256 ||
    /[\u0000-\u001f]/u.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..")
  ) {
    throw new Error(`Rejected unsafe or invalid filePattern '${trimmed}'.`);
  }
  return trimmed;
}

/** Slices buffered search results with bounded page size and optional negative tail offset. */
export function paginateSearchResults<T>(
  allResults: ReadonlyArray<T>,
  offset = 0,
  length = 100,
): {
  readonly results: ReadonlyArray<T>;
  readonly totalResults: number;
  readonly hasMore: boolean;
} {
  const totalResults = allResults.length;
  const rawOffset = Number.isFinite(offset) ? Math.floor(offset) : 0;
  const rawLength = Number.isFinite(length) ? Math.floor(length) : 100;
  const safeLength = Math.max(1, Math.min(MAX_SEARCH_PAGE_RESULTS, rawLength));
  let start: number;
  if (rawOffset < 0) {
    start = Math.max(0, totalResults + rawOffset);
  } else {
    start = Math.min(totalResults, rawOffset);
  }
  const end = Math.min(totalResults, start + safeLength);
  return {
    results: allResults.slice(start, end),
    totalResults,
    hasMore: end < totalResults,
  };
}

/** Extracts text or UTF-8 lossy base64 preview from a ripgrep `--json` field without node imports. */
function decodeRipgrepJsonField(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as { readonly text?: unknown; readonly bytes?: unknown };
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.bytes === "string") {
    try {
      const binary = globalThis.atob(obj.bytes);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return null;
    }
  }
  return null;
}

/** Parses one NDJSON line from `rg --json` into a content match, ignoring non-match events. */
export function parseRipgrepJsonLine(rawLine: string): DeskGateSearchResultEntry | null {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as {
    readonly type?: unknown;
    readonly data?: {
      readonly path?: unknown;
      readonly line_number?: unknown;
      readonly lines?: unknown;
    };
  };
  if ((record.type !== "match" && record.type !== "context") || !record.data) return null;
  const file = decodeRipgrepJsonField(record.data.path);
  if (file === null || file.length === 0) return null;
  const lineNumber =
    typeof record.data.line_number === "number" && Number.isInteger(record.data.line_number)
      ? record.data.line_number
      : undefined;
  const lineText = decodeRipgrepJsonField(record.data.lines);
  return {
    file,
    ...(lineNumber !== undefined ? { line: lineNumber } : {}),
    ...(lineText !== null ? { match: lineText.replace(/[\r\n]+$/u, "").slice(0, 500) } : {}),
  };
}

type GlobToken =
  | { readonly kind: "globstar_seg" }
  | { readonly kind: "globstar" }
  | { readonly kind: "star" }
  | { readonly kind: "q" }
  | { readonly kind: "lit"; readonly ch: string };

function tokenizeGlobPattern(pattern: string): ReadonlyArray<GlobToken> {
  const tokens: Array<GlobToken> = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      let end = i + 1;
      while (end < pattern.length && pattern[end] === "*") {
        end += 1;
      }
      const isDouble = end - i >= 2;
      if (isDouble && pattern[end] === "/") {
        if (tokens[tokens.length - 1]?.kind !== "globstar_seg") {
          tokens.push({ kind: "globstar_seg" });
        }
        i = end + 1;
      } else if (isDouble) {
        if (tokens[tokens.length - 1]?.kind !== "globstar") {
          tokens.push({ kind: "globstar" });
        }
        i = end;
      } else {
        if (tokens[tokens.length - 1]?.kind !== "star") {
          tokens.push({ kind: "star" });
        }
        i = end;
      }
    } else if (ch === "?") {
      tokens.push({ kind: "q" });
      i += 1;
    } else {
      tokens.push({ kind: "lit", ch });
      i += 1;
    }
  }
  return tokens;
}

function matchGlobFromOffset(
  path: string,
  startOffset: number,
  tokens: ReadonlyArray<GlobToken>,
): boolean {
  const m = tokens.length;
  let cur = new Uint8Array(m + 1);
  let nxt = new Uint8Array(m + 1);
  cur[0] = 1;

  const propagateEpsilons = (state: Uint8Array, pos: number) => {
    const atBoundary = pos === startOffset || path[pos - 1] === "/";
    for (let k = 0; k < m; k += 1) {
      if (!state[k]) continue;
      const tok = tokens[k]!;
      if (tok.kind === "globstar" || tok.kind === "star") {
        state[k + 1] = 1;
      } else if (tok.kind === "globstar_seg" && atBoundary) {
        state[k + 1] = 1;
      }
    }
  };

  propagateEpsilons(cur, startOffset);

  for (let i = startOffset; i < path.length; i += 1) {
    const ch = path[i]!;
    nxt.fill(0);
    for (let k = 0; k < m; k += 1) {
      if (!cur[k]) continue;
      const tok = tokens[k]!;
      switch (tok.kind) {
        case "globstar_seg":
          nxt[k] = 1;
          break;
        case "globstar":
          nxt[k] = 1;
          break;
        case "star":
          if (ch !== "/") nxt[k] = 1;
          break;
        case "q":
          if (ch !== "/") nxt[k + 1] = 1;
          break;
        case "lit":
          if (ch === tok.ch) nxt[k + 1] = 1;
          break;
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
    propagateEpsilons(cur, i + 1);
  }

  return cur[m] === 1;
}

/**
 * Linear-time deterministic glob/substring matcher for `files` search mode (`H-04`).
 * Avoids `RegExp` construction to prevent ReDoS while handling `**`, `*`, and `?`.
 */
export function matchesSearchFilePattern(relPath: string, rawPattern: string): boolean {
  const normalizedRel = relPath.replace(/\\/gu, "/").toLowerCase().replace(/^\/+/u, "");
  const trimmed = rawPattern.trim().replace(/\\/gu, "/").toLowerCase().replace(/^\/+/u, "");
  if (trimmed.length === 0 || trimmed === "*" || trimmed === "**") {
    return true;
  }
  if (!trimmed.includes("*") && !trimmed.includes("?")) {
    return normalizedRel.includes(trimmed);
  }
  if (trimmed.length > 512) {
    return false;
  }
  const tokens = tokenizeGlobPattern(trimmed);
  if (matchGlobFromOffset(normalizedRel, 0, tokens)) {
    return true;
  }
  for (let i = 0; i < normalizedRel.length; i += 1) {
    if (normalizedRel[i] === "/" && matchGlobFromOffset(normalizedRel, i + 1, tokens)) {
      return true;
    }
  }
  return false;
}
