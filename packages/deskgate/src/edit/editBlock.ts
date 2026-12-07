// Adapted from wonderwhy-er/DesktopCommanderMCP@db3430f23c1fd487f66412e93f7022b8c34ccd6f (MIT).
// SPDX-License-Identifier: MIT

import {
  applyLineEnding,
  detectLineEnding,
  type LineEndingStyle,
  normalizeLineEndingsToLf,
} from "../fs/lineEndings.ts";
import { formatInlineCharacterDiff, recursiveFuzzyIndexOf } from "./fuzzy.ts";

export interface EditBlockOutcome {
  readonly applied: boolean;
  readonly replacements: number;
  readonly lineEnding: LineEndingStyle;
  readonly nextContent?: string | undefined;
  readonly fuzzyDiff?: string | undefined;
  readonly similarity?: number | undefined;
  readonly message: string;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

export function applyEditBlock(input: {
  readonly originalContent: string;
  readonly oldString: string;
  readonly newString: string;
  readonly expectedReplacements?: number | undefined;
}): EditBlockOutcome {
  const lineEnding = detectLineEnding(input.originalContent);
  if (input.oldString.length === 0) {
    return {
      applied: false,
      replacements: 0,
      lineEnding,
      message: "old_string must be non-empty for edit_block.",
    };
  }

  const expectedCount = input.expectedReplacements ?? 1;
  if (!Number.isInteger(expectedCount) || expectedCount < 1) {
    return {
      applied: false,
      replacements: 0,
      lineEnding,
      message: "expected_replacements must be a positive integer.",
    };
  }

  const normalizedOriginal = normalizeLineEndingsToLf(input.originalContent);
  const normalizedOld = normalizeLineEndingsToLf(input.oldString);
  const normalizedNew = normalizeLineEndingsToLf(input.newString);
  const matches = countOccurrences(normalizedOriginal, normalizedOld);

  if (matches === 0) {
    const fuzzy = recursiveFuzzyIndexOf(normalizedOriginal, normalizedOld);
    const fuzzyDiff =
      fuzzy.value.length > 0 ? formatInlineCharacterDiff(normalizedOld, fuzzy.value) : undefined;
    return {
      applied: false,
      replacements: 0,
      lineEnding,
      fuzzyDiff,
      similarity: Number(fuzzy.similarity.toFixed(4)),
      message:
        fuzzyDiff !== undefined
          ? `Exact match not found (closest similarity ${(fuzzy.similarity * 100).toFixed(1)}%). Diff: ${fuzzyDiff}`
          : "Exact match not found in file.",
    };
  }

  if (matches !== expectedCount) {
    return {
      applied: false,
      replacements: matches,
      lineEnding,
      message: `Expected ${expectedCount} occurrence(s), found ${matches}. Refinement required before writing.`,
    };
  }

  const replacedLf = normalizedOriginal.split(normalizedOld).join(normalizedNew);
  const nextContent = lineEnding === "NONE" ? replacedLf : applyLineEnding(replacedLf, lineEnding);

  return {
    applied: true,
    replacements: matches,
    lineEnding,
    nextContent,
    message: `Applied ${matches} replacement(s) preserving ${lineEnding} line endings.`,
  };
}
