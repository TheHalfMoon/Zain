import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** GATE-CTX-01 provisional 50k-file initial build limit (10 minutes, CPU-only). */
export const GATE_CTX_01_INITIAL_BUILD_MAX_MS = 600_000;

/** GATE-CTX-01 provisional incremental update median limit (2 seconds). */
export const GATE_CTX_01_INCREMENTAL_UPDATE_MAX_MS = 2_000;

/** GATE-CTX-01 provisional text and symbol query median limit (300 milliseconds). */
export const GATE_CTX_01_QUERY_MEDIAN_MAX_MS = 300;

export const CODE_INDEX_LANGUAGES = [
  "typescript",
  "tsx",
  "javascript",
  "python",
  "rust",
  "go",
  "csharp",
] as const;

export const CodeIndexLanguage = Schema.Literals(CODE_INDEX_LANGUAGES);
export type CodeIndexLanguage = typeof CodeIndexLanguage.Type;

export const CODE_INDEX_SYMBOL_KINDS = [
  "function",
  "method",
  "class",
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "impl",
  "module",
  "namespace",
  "variable",
  "constant",
] as const;

export const CodeIndexSymbolKind = Schema.Literals(CODE_INDEX_SYMBOL_KINDS);
export type CodeIndexSymbolKind = typeof CodeIndexSymbolKind.Type;

/** Embeddings remain explicitly deferred for v1 until V3 ADR-006 is amended. */
export const CodeIndexEmbeddingsStatus = Schema.Literal("deferred_adr_006");
export type CodeIndexEmbeddingsStatus = typeof CodeIndexEmbeddingsStatus.Type;

export const CodeIndexSymbol = Schema.Struct({
  name: Schema.String,
  kind: CodeIndexSymbolKind,
  language: CodeIndexLanguage,
  relativePath: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
  startColumn: Schema.Number,
  endColumn: Schema.Number,
  signature: Schema.String,
  containerName: Schema.NullOr(Schema.String),
});
export type CodeIndexSymbol = typeof CodeIndexSymbol.Type;

export const CodeIndexTextSubmatch = Schema.Struct({
  start: Schema.Number,
  end: Schema.Number,
});
export type CodeIndexTextSubmatch = typeof CodeIndexTextSubmatch.Type;

export const CodeIndexTextMatch = Schema.Struct({
  relativePath: Schema.String,
  lineNumber: Schema.Number,
  columnStart: Schema.Number,
  columnEnd: Schema.Number,
  lineText: Schema.String,
  submatches: Schema.Array(CodeIndexTextSubmatch),
});
export type CodeIndexTextMatch = typeof CodeIndexTextMatch.Type;

export const CodeIndexStatusResult = Schema.Struct({
  cwd: Schema.NullOr(Schema.String),
  indexed: Schema.Boolean,
  indexingInProgress: Schema.Boolean,
  candidateFileCount: Schema.Number,
  parseableFileCount: Schema.Number,
  indexedFileCount: Schema.Number,
  symbolCount: Schema.Number,
  watcherActive: Schema.Boolean,
  ripgrepAvailable: Schema.Boolean,
  lastFullBuildMs: Schema.NullOr(Schema.Number),
  lastIncrementalUpdateMs: Schema.NullOr(Schema.Number),
  lastUpdatedAtIso: Schema.NullOr(Schema.String),
  embeddingsStatus: CodeIndexEmbeddingsStatus,
});
export type CodeIndexStatusResult = typeof CodeIndexStatusResult.Type;

export const CodeIndexBuildInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  forceRebuild: Schema.optionalKey(Schema.Boolean),
});
export type CodeIndexBuildInput = typeof CodeIndexBuildInput.Type;

export const CodeIndexBuildResult = Schema.Struct({
  cwd: Schema.String,
  candidateFileCount: Schema.Number,
  parseableFileCount: Schema.Number,
  indexedFileCount: Schema.Number,
  symbolCount: Schema.Number,
  skippedUnchangedCount: Schema.Number,
  excludedIgnoredCount: Schema.Number,
  elapsedMs: Schema.Number,
  embeddingsStatus: CodeIndexEmbeddingsStatus,
});
export type CodeIndexBuildResult = typeof CodeIndexBuildResult.Type;

export const CodeIndexIncrementalUpdateInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  relativePaths: Schema.Array(Schema.String),
});
export type CodeIndexIncrementalUpdateInput = typeof CodeIndexIncrementalUpdateInput.Type;

export const CodeIndexIncrementalUpdateResult = Schema.Struct({
  cwd: Schema.String,
  updatedFileCount: Schema.Number,
  removedFileCount: Schema.Number,
  symbolCount: Schema.Number,
  elapsedMs: Schema.Number,
});
export type CodeIndexIncrementalUpdateResult = typeof CodeIndexIncrementalUpdateResult.Type;

export const CodeIndexTextSearchInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  query: TrimmedNonEmptyString,
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  useRegex: Schema.optionalKey(Schema.Boolean),
  wholeWord: Schema.optionalKey(Schema.Boolean),
  pathGlob: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
});
export type CodeIndexTextSearchInput = typeof CodeIndexTextSearchInput.Type;

export const CodeIndexTextSearchResult = Schema.Struct({
  matches: Schema.Array(CodeIndexTextMatch),
  truncated: Schema.Boolean,
  elapsedMs: Schema.Number,
});
export type CodeIndexTextSearchResult = typeof CodeIndexTextSearchResult.Type;

export const CodeIndexSymbolSearchInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  query: Schema.String,
  kind: Schema.optionalKey(CodeIndexSymbolKind),
  language: Schema.optionalKey(CodeIndexLanguage),
  pathPrefix: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
});
export type CodeIndexSymbolSearchInput = typeof CodeIndexSymbolSearchInput.Type;

export const CodeIndexSymbolSearchResult = Schema.Struct({
  symbols: Schema.Array(CodeIndexSymbol),
  truncated: Schema.Boolean,
  elapsedMs: Schema.Number,
});
export type CodeIndexSymbolSearchResult = typeof CodeIndexSymbolSearchResult.Type;

export const CodeIndexFileSymbolsInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  relativePath: TrimmedNonEmptyString,
});
export type CodeIndexFileSymbolsInput = typeof CodeIndexFileSymbolsInput.Type;

export const CodeIndexFileSymbolsResult = Schema.Struct({
  relativePath: Schema.String,
  language: Schema.NullOr(CodeIndexLanguage),
  symbols: Schema.Array(CodeIndexSymbol),
  elapsedMs: Schema.Number,
});
export type CodeIndexFileSymbolsResult = typeof CodeIndexFileSymbolsResult.Type;

export const CodeIndexContextChunkReason = Schema.Literals([
  "symbol_match",
  "text_match",
  "active_file_symbol",
]);
export type CodeIndexContextChunkReason = typeof CodeIndexContextChunkReason.Type;

export const CodeIndexContextChunk = Schema.Struct({
  relativePath: Schema.String,
  startLine: Schema.Number,
  endLine: Schema.Number,
  symbolName: Schema.NullOr(Schema.String),
  symbolKind: Schema.NullOr(CodeIndexSymbolKind),
  snippet: Schema.String,
  estimatedTokens: Schema.Number,
  reason: CodeIndexContextChunkReason,
});
export type CodeIndexContextChunk = typeof CodeIndexContextChunk.Type;

export const CodeIndexRetrieveContextInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  query: TrimmedNonEmptyString,
  activeFilePath: Schema.optionalKey(Schema.String),
  routeId: Schema.optionalKey(Schema.String),
  contextTokensBudget: Schema.optionalKey(Schema.Number),
  maxChunks: Schema.optionalKey(Schema.Number),
});
export type CodeIndexRetrieveContextInput = typeof CodeIndexRetrieveContextInput.Type;

export const CodeIndexRetrieveContextResult = Schema.Struct({
  cwd: Schema.String,
  chunks: Schema.Array(CodeIndexContextChunk),
  formattedPromptBlock: Schema.String,
  budgetTokensUsed: Schema.Number,
  budgetTokensLimit: Schema.Number,
  elapsedMs: Schema.Number,
  embeddingsStatus: CodeIndexEmbeddingsStatus,
});
export type CodeIndexRetrieveContextResult = typeof CodeIndexRetrieveContextResult.Type;

export const CodeIndexRepoMapInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
  focusPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  maxFiles: Schema.optionalKey(Schema.Number),
  maxSymbolsPerFile: Schema.optionalKey(Schema.Number),
  maxChars: Schema.optionalKey(Schema.Number),
});
export type CodeIndexRepoMapInput = typeof CodeIndexRepoMapInput.Type;

export const CodeIndexRepoMapSymbolSummary = Schema.Struct({
  name: Schema.String,
  kind: CodeIndexSymbolKind,
  startLine: Schema.Number,
  signature: Schema.String,
});
export type CodeIndexRepoMapSymbolSummary = typeof CodeIndexRepoMapSymbolSummary.Type;

export const CodeIndexRepoMapEntry = Schema.Struct({
  relativePath: Schema.String,
  language: Schema.NullOr(CodeIndexLanguage),
  rankScore: Schema.Number,
  incomingEdges: Schema.Number,
  outgoingEdges: Schema.Number,
  symbols: Schema.Array(CodeIndexRepoMapSymbolSummary),
});
export type CodeIndexRepoMapEntry = typeof CodeIndexRepoMapEntry.Type;

export const CodeIndexRepoMapResult = Schema.Struct({
  rootPath: Schema.String,
  totalFilesIndexed: Schema.Number,
  totalEdges: Schema.Number,
  rankedFiles: Schema.Array(CodeIndexRepoMapEntry),
  renderedMap: Schema.String,
  elapsedMs: Schema.Number,
});
export type CodeIndexRepoMapResult = typeof CodeIndexRepoMapResult.Type;

export const CodeIndexImpactReason = Schema.Literals([
  "direct_import",
  "transitive_import",
  "symbol_reference",
]);
export type CodeIndexImpactReason = typeof CodeIndexImpactReason.Type;

export const CodeIndexImpactInput = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  targetPath: Schema.optionalKey(TrimmedNonEmptyString),
  symbolName: Schema.optionalKey(TrimmedNonEmptyString),
  maxDepth: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Number),
});
export type CodeIndexImpactInput = typeof CodeIndexImpactInput.Type;

export const CodeIndexImpactNode = Schema.Struct({
  relativePath: Schema.String,
  depth: Schema.Number,
  reason: CodeIndexImpactReason,
  matchedEdges: Schema.Array(Schema.String),
});
export type CodeIndexImpactNode = typeof CodeIndexImpactNode.Type;

export const CodeIndexImpactResult = Schema.Struct({
  rootPath: Schema.String,
  targetPath: Schema.NullOr(Schema.String),
  symbolName: Schema.NullOr(Schema.String),
  definitions: Schema.Array(CodeIndexSymbol),
  impactedFiles: Schema.Array(CodeIndexImpactNode),
  elapsedMs: Schema.Number,
});
export type CodeIndexImpactResult = typeof CodeIndexImpactResult.Type;
