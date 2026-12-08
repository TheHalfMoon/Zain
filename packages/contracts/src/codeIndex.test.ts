import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CODE_INDEX_LANGUAGES,
  CodeIndexBuildResult,
  CodeIndexImpactInput,
  CodeIndexImpactResult,
  CodeIndexRepoMapInput,
  CodeIndexRepoMapResult,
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
const decodeRepoMapInput = Schema.decodeSync(CodeIndexRepoMapInput);
const decodeRepoMapResult = Schema.decodeSync(CodeIndexRepoMapResult);
const decodeImpactInput = Schema.decodeSync(CodeIndexImpactInput);
const decodeImpactResult = Schema.decodeSync(CodeIndexImpactResult);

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

  it("round-trips Repo-Map and Impact schemas", () => {
    const repoMapIn = decodeRepoMapInput({
      cwd: "D:/repo",
      query: "router",
      focusPaths: ["src/core.ts"],
      maxFiles: 15,
      maxSymbolsPerFile: 8,
      maxChars: 8000,
    });
    expect(repoMapIn.focusPaths).toEqual(["src/core.ts"]);

    const repoMapOut = decodeRepoMapResult({
      rootPath: "D:/repo",
      totalFilesIndexed: 12,
      totalEdges: 18,
      rankedFiles: [
        {
          relativePath: "src/core.ts",
          language: "typescript",
          rankScore: 0.42,
          incomingEdges: 4,
          outgoingEdges: 1,
          symbols: [
            {
              name: "CoreRouter",
              kind: "class",
              startLine: 10,
              signature: "export class CoreRouter",
            },
          ],
        },
      ],
      renderedMap: "src/core.ts (rank=0.420, in=4)\n  L10 class CoreRouter",
      elapsedMs: 3.5,
    });
    expect(repoMapOut.rankedFiles[0]?.incomingEdges).toBe(4);

    const impactIn = decodeImpactInput({
      targetPath: "src/core.ts",
      symbolName: "CoreRouter",
      maxDepth: 2,
      limit: 25,
    });
    expect(impactIn.maxDepth).toBe(2);

    const impactOut = decodeImpactResult({
      rootPath: "D:/repo",
      targetPath: "src/core.ts",
      symbolName: "CoreRouter",
      definitions: [],
      impactedFiles: [
        {
          relativePath: "src/handler.ts",
          depth: 1,
          reason: "direct_import",
          matchedEdges: ["./core.ts"],
        },
      ],
      elapsedMs: 1.8,
    });
    expect(impactOut.impactedFiles[0]?.reason).toBe("direct_import");
  });
});
