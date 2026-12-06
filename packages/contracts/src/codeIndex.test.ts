import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CODE_INDEX_LANGUAGES,
  CodeIndexBuildResult,
  CodeIndexRetrieveContextInput,
  CodeIndexRetrieveContextResult,
  CodeIndexStatusResult,
  CodeIndexSymbolSearchInput,
  CodeIndexTextSearchInput,
  GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS,
  GATE_CTX_01_INITIAL_BUILD_MAX_MS,
  GATE_CTX_01_QUERY_MEDIAN_MAX_MS,
} from "./codeIndex.ts";

const encodeStatusJson = Schema.encodeSync(Schema.fromJsonString(CodeIndexStatusResult));
const decodeStatusJson = Schema.decodeSync(Schema.fromJsonString(CodeIndexStatusResult));
const decodeBuildResult = Schema.decodeSync(CodeIndexBuildResult);
const decodeContextResult = Schema.decodeSync(CodeIndexRetrieveContextResult);
const decodeTextSearchInput = Schema.decodeSync(CodeIndexTextSearchInput);
const decodeContextInput = Schema.decodeSync(CodeIndexRetrieveContextInput);
const decodeSymbolSearchInput = Schema.decodeSync(CodeIndexSymbolSearchInput);

describe("codeIndex contracts (Z-28 / GATE-CTX-01)", () => {
  it("exposes provisional GATE-CTX-01 thresholds and all 6 language targets (TS/TSX/JS, Py, Rs, Go, C#)", () => {
    expect(GATE_CTX_01_INITIAL_BUILD_MAX_MS).toBe(600_000);
    expect(GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS).toBe(2_000);
    expect(GATE_CTX_01_QUERY_MEDIAN_MAX_MS).toBe(300);
    expect(CODE_INDEX_LANGUAGES).toEqual([
      "typescript",
      "tsx",
      "javascript",
      "python",
      "rust",
      "go",
      "csharp",
    ]);
  });

  it("round-trips status, build, search, and retrieveContext schemas with deferred ADR-006 embeddings status", () => {
    const statusJson = encodeStatusJson({
      cwd: "D:/repo",
      indexed: true,
      indexingInProgress: false,
      candidateFileCount: 120,
      parseableFileCount: 95,
      indexedFileCount: 95,
      symbolCount: 412,
      watcherActive: true,
      ripgrepAvailable: true,
      lastFullBuildMs: 420,
      lastIncrementalUpdateMs: 12,
      lastUpdatedAtIso: "2026-12-04T12:00:00.000Z",
      embeddingsStatus: "deferred_adr_006",
    });
    expect(decodeStatusJson(statusJson)).toEqual({
      cwd: "D:/repo",
      indexed: true,
      indexingInProgress: false,
      candidateFileCount: 120,
      parseableFileCount: 95,
      indexedFileCount: 95,
      symbolCount: 412,
      watcherActive: true,
      ripgrepAvailable: true,
      lastFullBuildMs: 420,
      lastIncrementalUpdateMs: 12,
      lastUpdatedAtIso: "2026-12-04T12:00:00.000Z",
      embeddingsStatus: "deferred_adr_006",
    });

    const buildDecoded = decodeBuildResult({
      cwd: "D:/repo",
      candidateFileCount: 10,
      parseableFileCount: 8,
      indexedFileCount: 8,
      symbolCount: 24,
      skippedUnchangedCount: 0,
      excludedIgnoredCount: 2,
      elapsedMs: 18,
      embeddingsStatus: "deferred_adr_006",
    });
    expect(buildDecoded.embeddingsStatus).toBe("deferred_adr_006");

    const contextResult = decodeContextResult({
      cwd: "D:/repo",
      chunks: [
        {
          relativePath: "src/index.ts",
          startLine: 1,
          endLine: 12,
          symbolName: "buildIndex",
          symbolKind: "function",
          snippet: "export function buildIndex() {}",
          estimatedTokens: 8,
          reason: "symbol_match",
        },
      ],
      formattedPromptBlock:
        "// [src/index.ts:1-12] function buildIndex\nexport function buildIndex() {}",
      budgetTokensUsed: 20,
      budgetTokensLimit: 800,
      elapsedMs: 4,
      embeddingsStatus: "deferred_adr_006",
    });
    expect(contextResult.chunks).toHaveLength(1);
  });

  it("rejects whitespace-only queries for text search and context retrieval while allowing empty symbol filter", () => {
    expect(() =>
      decodeTextSearchInput({
        query: "   ",
      }),
    ).toThrow();
    expect(() =>
      decodeContextInput({
        query: "\t\n",
      }),
    ).toThrow();
    expect(
      decodeSymbolSearchInput({
        query: "",
        language: "rust",
        kind: "struct",
      }),
    ).toEqual({
      query: "",
      language: "rust",
      kind: "struct",
    });
  });
});
