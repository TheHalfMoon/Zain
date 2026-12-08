// @effect-diagnostics nodeBuiltinImport:off
/**
 * Bridges `zain-engine` compaction & fuzzy rerank commands with DeskGate H-04 search and SQLite Brain FTS5.
 */

import * as NodePath from "node:path";
import { DeskGateHost, type DeskGateCaller, type DeskGateReceipt } from "@thehalfmoon/deskgate";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CodeIndexError } from "../codeIndex/CodeIndexErrors.ts";
import { LocalCodeIndexService } from "../codeIndex/LocalCodeIndexService.ts";
import { NativeEngineBrainService } from "./NativeEngineBrainService.ts";
import type { BrainSearchHit, NativeEngineBrainStore } from "./NativeEngineBrainStore.ts";
import { wrapUntrustedData } from "./NativeEnginePromptIsolation.ts";
import { NativeEngineService } from "./NativeEngineService.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface CompactSessionContextInput {
  readonly sessionId: string;
  readonly keepRecent?: number | undefined;
}

export interface CompactSessionContextResult {
  readonly compacted: boolean;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly droppedMessages: number;
  readonly keptMessages: number;
  readonly preservedAnchors: number;
  readonly durationMs: number;
  readonly summaryPreview: string;
}

export interface FuzzyCandidate {
  readonly id: string;
  readonly text: string;
  readonly secondary?: string | undefined;
  readonly baseScore?: number | undefined;
}

export interface FuzzyRankedResult {
  readonly id: string;
  readonly text: string;
  readonly fuzzyScore: number;
  readonly combinedScore: number;
  readonly positions: ReadonlyArray<number>;
}

export interface OptionalCodeIndexAdapter {
  readonly searchSymbols?: (input: {
    readonly cwd: string;
    readonly projectId: string;
    readonly query: string;
    readonly limit: number;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly relPath: string;
      readonly name: string;
      readonly line: number;
      readonly signature: string;
    }>,
    CodeIndexError | Error
  >;
}

function isConfinedRelativePath(rawPath: string): boolean {
  const normalized = rawPath.trim().replaceAll("\\", "/");
  if (normalized.length === 0) return false;
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) return false;
  if (NodePath.isAbsolute(rawPath)) return false;
  return !normalized.split("/").includes("..");
}

export interface RetrieveEngineContextInput {
  readonly sessionId: string;
  readonly caller: DeskGateCaller;
  readonly query: string;
  readonly searchPath?: string | undefined;
  readonly filePattern?: string | undefined;
  readonly brainStore?: NativeEngineBrainStore | undefined;
  readonly codeIndex?: OptionalCodeIndexAdapter | undefined;
  readonly limit?: number | undefined;
  readonly isolationNonce?: string | undefined;
}

export const compactSessionContext = Effect.fn("NativeEngineContextSearch.compactSessionContext")(
  function* (input: CompactSessionContextInput) {
    const engine = yield* NativeEngineService;
    const args: string[] = ["compact"];
    if (input.keepRecent !== undefined) {
      args.push(encodeUnknownJson({ keep_recent: input.keepRecent }));
    }
    const res = yield* engine.runtimeCommand({
      sessionId: input.sessionId,
      command: "context",
      args,
    });
    return {
      compacted: res.data.compacted === true,
      tokensBefore: Number(res.data.tokens_before ?? 0),
      tokensAfter: Number(res.data.tokens_after ?? 0),
      droppedMessages: Number(res.data.dropped_messages ?? 0),
      keptMessages: Number(res.data.kept_messages ?? 0),
      preservedAnchors: Number(res.data.preserved_anchors ?? 0),
      durationMs: Number(res.data.duration_ms ?? 0),
      summaryPreview: typeof res.data.summary_preview === "string" ? res.data.summary_preview : "",
    } satisfies CompactSessionContextResult;
  },
);

export const fuzzyRankCandidates = Effect.fn("NativeEngineContextSearch.fuzzyRankCandidates")(
  function* (input: {
    readonly sessionId: string;
    readonly query: string;
    readonly candidates: ReadonlyArray<FuzzyCandidate>;
    readonly limit?: number | undefined;
  }) {
    const engine = yield* NativeEngineService;
    const payload = encodeUnknownJson({
      query: input.query,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      candidates: input.candidates.map((c) => ({
        id: c.id,
        text: c.text,
        ...(c.secondary !== undefined ? { secondary: c.secondary } : {}),
        ...(c.baseScore !== undefined ? { base_score: c.baseScore } : {}),
      })),
    });
    const res = yield* engine.runtimeCommand({
      sessionId: input.sessionId,
      command: "context",
      args: ["fuzzy_rank", payload],
    });
    const rawHits = Array.isArray(res.data.hits) ? res.data.hits : [];
    const hits: FuzzyRankedResult[] = [];
    for (const entry of rawHits) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as Record<string, unknown>;
      const positions = Array.isArray(rec.positions)
        ? rec.positions.filter((n): n is number => typeof n === "number")
        : [];
      hits.push({
        id: String(rec.id ?? ""),
        text: String(rec.text ?? ""),
        fuzzyScore: Number(rec.fuzzy_score ?? 0),
        combinedScore: Number(rec.combined_score ?? 0),
        positions,
      });
    }
    return hits;
  },
);

export const retrieveEngineContext = Effect.fn("NativeEngineContextSearch.retrieveEngineContext")(
  function* (input: RetrieveEngineContextInput) {
    const deskGate = yield* DeskGateHost;
    const rawLimit =
      typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 10;
    const limit = Math.max(1, Math.min(50, Math.floor(rawLimit)));

    // Step 1: Prefilter workspace files through H-04 Core-mediated DeskGate search.
    const searchRes = yield* deskGate.startSearch(input.caller, {
      path: input.searchPath ?? ".",
      pattern: "",
      searchType: "files",
      ...(input.filePattern !== undefined ? { filePattern: input.filePattern } : {}),
      maxResults: 200,
      ignoreCase: true,
      literalSearch: true,
    });

    const candidateMap = new Map<string, FuzzyCandidate>();
    for (const entry of searchRes.results) {
      const file = entry.file;
      if (!candidateMap.has(file)) {
        candidateMap.set(file, {
          id: file,
          text: file,
          ...(entry.match !== undefined ? { secondary: entry.match } : {}),
          baseScore: 10,
        });
      }
    }

    // Optional workspace-scoped Z-28 local code-index symbol augmentation.
    if (input.codeIndex?.searchSymbols !== undefined) {
      const symResult = yield* Effect.result(
        input.codeIndex.searchSymbols({
          cwd: input.caller.workspaceRoot,
          projectId: input.caller.projectId,
          query: input.query,
          limit: 25,
        }),
      );
      if (symResult._tag === "Success") {
        for (const sym of symResult.success) {
          if (!isConfinedRelativePath(sym.relPath)) continue;
          const key = `${sym.relPath}:${sym.line}:${sym.name}`;
          if (!candidateMap.has(key)) {
            candidateMap.set(key, {
              id: key,
              text: `${sym.relPath} (${sym.name})`,
              secondary: sym.signature,
              baseScore: 15,
            });
          }
        }
      }
    }

    // Step 2: Rank prefiltered candidates via Rust zain-fuzzy inside zain-engine.
    const candidates = Array.from(candidateMap.values());
    const codeHits =
      candidates.length > 0
        ? yield* fuzzyRankCandidates({
            sessionId: input.sessionId,
            query: input.query,
            candidates,
            limit,
          })
        : [];

    // Step 3: Query project-isolated Brain FTS5 memories if provided (or mounted NativeEngineBrainService).
    const mountedBrain =
      input.brainStore !== undefined
        ? Option.some(input.brainStore)
        : Option.map(yield* Effect.serviceOption(NativeEngineBrainService), (s) => s.store);
    const memorySearch = Option.isSome(mountedBrain)
      ? mountedBrain.value.search({
          projectId: input.caller.projectId,
          query: input.query,
          limit,
        })
      : null;

    // Optional PageRank Repo-Map enrichment when LocalCodeIndexService is already built.
    const mountedCodeIndex = yield* Effect.serviceOption(LocalCodeIndexService);
    let repoMapRendered = "";
    let repoMapFiles: ReadonlyArray<string> = [];
    if (
      Option.isSome(mountedCodeIndex) &&
      mountedCodeIndex.value.hasBuiltIndex(input.caller.workspaceRoot)
    ) {
      const repoMapRes = yield* Effect.tryPromise(() =>
        mountedCodeIndex.value.getRepoMap({
          cwd: input.caller.workspaceRoot,
          query: input.query,
          maxFiles: Math.min(10, limit),
          maxChars: 4_000,
        }),
      ).pipe(Effect.option);
      if (Option.isSome(repoMapRes)) {
        repoMapRendered = repoMapRes.value.renderedMap;
        repoMapFiles = repoMapRes.value.rankedFiles.map((f) => f.relativePath);
      }
    }

    const memoryHits: ReadonlyArray<BrainSearchHit> = memorySearch?.hits ?? [];
    const searchReceipt: DeskGateReceipt = searchRes.receipt;
    const isolatedRepoMapRendered =
      input.isolationNonce !== undefined && repoMapRendered.length > 0
        ? wrapUntrustedData({
            source: "repo_map",
            content: repoMapRendered,
            nonce: input.isolationNonce,
          }).wrapped
        : undefined;

    return {
      codeHits,
      memoryHits,
      searchReceipt,
      brainElapsedMs: memorySearch?.elapsedMs ?? 0,
      ...(repoMapFiles.length > 0 ? { repoMapFiles, repoMapRendered } : {}),
      ...(isolatedRepoMapRendered !== undefined ? { isolatedRepoMapRendered } : {}),
    };
  },
);
