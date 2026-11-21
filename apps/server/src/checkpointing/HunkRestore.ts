/**
 * Z-31: reject a single unified-diff hunk or a whole file by restoring from the
 * pre-turn checkpoint content. Accept is a no-op on disk (leave current bytes).
 */

/** jsdiff StructuredPatchHunk shape with readonly lines (contracts / Effect Schema). */
export type DiffHunk = {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: ReadonlyArray<string>;
};

export type HunkRestoreOk = {
  readonly ok: true;
  readonly content: string;
  /** 1-based start of the replaced new-side span in the input. */
  readonly replacedNewStart: number;
  readonly replacedNewCount: number;
};

export type HunkRestoreErr = {
  readonly ok: false;
  readonly reason: string;
};

export type HunkRestoreResult = HunkRestoreOk | HunkRestoreErr;

/** Content lines from a unified hunk (no leading space/+/-). */
export function hunkSideLines(
  hunk: DiffHunk,
  side: "old" | "new",
): { readonly lines: ReadonlyArray<string>; readonly start: number; readonly count: number } {
  const start = side === "old" ? hunk.oldStart : hunk.newStart;
  const count = side === "old" ? hunk.oldLines : hunk.newLines;
  const lines: string[] = [];
  for (const raw of hunk.lines) {
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const mark = raw[0];
    if (side === "old") {
      if (mark === " " || mark === "-") lines.push(raw.slice(1));
    } else if (mark === " " || mark === "+") {
      lines.push(raw.slice(1));
    }
  }
  return { lines, start, count };
}

/**
 * Reject one hunk in `content` by replacing the new-side span with the old-side lines.
 * Refuses when the current file does not still contain the hunk's new side at `newStart`.
 */
export function rejectHunkInContent(content: string, hunk: DiffHunk): HunkRestoreResult {
  const trailingNewline = content.endsWith("\n");
  const current = splitLines(content);
  const neu = hunkSideLines(hunk, "new");
  const old = hunkSideLines(hunk, "old");

  const startIdx = Math.max(0, neu.start - 1);
  if (neu.count === 0) {
    // Pure deletion in the forward patch: insert old lines at newStart.
    if (startIdx > current.length) {
      return { ok: false, reason: "Hunk insertion point is past the end of the file." };
    }
  } else {
    if (startIdx + neu.count > current.length) {
      return { ok: false, reason: "Hunk no longer applies to the current file contents." };
    }
    for (let i = 0; i < neu.count; i++) {
      if (current[startIdx + i] !== neu.lines[i]) {
        return { ok: false, reason: "Hunk no longer applies to the current file contents." };
      }
    }
  }

  const next = [
    ...current.slice(0, startIdx),
    ...old.lines,
    ...current.slice(startIdx + neu.count),
  ];
  const restored = joinLines(next, trailingNewline || content.length === 0);

  const guard = assertChangeConfinedToHunk(content, restored, hunk);
  if (!guard.ok) return guard;

  return {
    ok: true,
    content: restored,
    replacedNewStart: neu.start,
    replacedNewCount: neu.count,
  };
}

/**
 * Whole-file reject: restore checkpoint bytes, or `null` when the file did not exist
 * before the turn (caller deletes).
 */
export function rejectFileContent(
  checkpointContent: string | null,
): { readonly action: "write"; readonly content: string } | { readonly action: "delete" } {
  if (checkpointContent === null) return { action: "delete" };
  return { action: "write", content: checkpointContent };
}

/**
 * Negative-test / safety postcondition: every line that differs between `before` and
 * `after` must fall inside the hunk's new-side span (accounting for net line delta).
 */
export function assertChangeConfinedToHunk(
  before: string,
  after: string,
  hunk: DiffHunk,
): HunkRestoreResult {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const start = Math.max(1, hunk.newStart);
  const removeCount = hunk.newLines;
  const insertCount = hunk.oldLines;
  const expectedLength = beforeLines.length - removeCount + insertCount;
  if (afterLines.length !== expectedLength) {
    return {
      ok: false,
      reason: `Restore changed line count outside the hunk (expected ${expectedLength}, got ${afterLines.length}).`,
    };
  }

  for (let i = 0; i < start - 1; i++) {
    if (beforeLines[i] !== afterLines[i]) {
      return {
        ok: false,
        reason: `Restore wrote outside the hunk (line ${i + 1} before the hunk changed).`,
      };
    }
  }

  const beforeSuffixStart = start - 1 + removeCount;
  const afterSuffixStart = start - 1 + insertCount;
  const suffixLen = beforeLines.length - beforeSuffixStart;
  for (let i = 0; i < suffixLen; i++) {
    if (beforeLines[beforeSuffixStart + i] !== afterLines[afterSuffixStart + i]) {
      return {
        ok: false,
        reason: `Restore wrote outside the hunk (line ${beforeSuffixStart + i + 1} after the hunk changed).`,
      };
    }
  }

  return {
    ok: true,
    content: after,
    replacedNewStart: start,
    replacedNewCount: removeCount,
  };
}

/** Split preserving a trailing empty slot only when the text ends with a newline. */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

export function joinLines(lines: ReadonlyArray<string>, trailingNewline: boolean): string {
  if (lines.length === 0) return trailingNewline ? "\n" : "";
  return `${lines.join("\n")}${trailingNewline ? "\n" : ""}`;
}

/**
 * Deliberately-buggy helper used by the negative test: rewrites a line outside the
 * hunk while also undoing it. Production code must never call this.
 */
export function buggyRejectHunkWritingOutside(content: string, hunk: DiffHunk): string {
  const result = rejectHunkInContent(content, hunk);
  if (!result.ok) return content;
  const lines = splitLines(result.content);
  const trailing = result.content.endsWith("\n");
  const poisonAt = Math.min(lines.length - 1, Math.max(0, hunk.newStart + hunk.newLines + 2));
  if (lines.length > 0) {
    lines[poisonAt] = `${lines[poisonAt] ?? ""}/*OUTSIDE*/`;
  }
  return joinLines(lines, trailing);
}
