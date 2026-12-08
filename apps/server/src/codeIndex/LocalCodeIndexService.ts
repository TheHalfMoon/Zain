// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  type CodeIndexBuildInput,
  type CodeIndexBuildResult,
  type CodeIndexContextChunk,
  type CodeIndexFileSymbolsInput,
  type CodeIndexFileSymbolsResult,
  type CodeIndexImpactInput,
  type CodeIndexImpactResult,
  type CodeIndexIncrementalUpdateInput,
  type CodeIndexIncrementalUpdateResult,
  type CodeIndexRepoMapInput,
  type CodeIndexRepoMapResult,
  type CodeIndexRetrieveContextInput,
  type CodeIndexRetrieveContextResult,
  type CodeIndexStatusResult,
  type CodeIndexSymbol,
  type CodeIndexSymbolKind,
  type CodeIndexSymbolSearchInput,
  type CodeIndexSymbolSearchResult,
  type CodeIndexTextSearchInput,
  type CodeIndexTextSearchResult,
  type CodeIndexLanguage,
} from "@thehalfmoon/contracts";
import { redactStructuredCredentials } from "@thehalfmoon/shared/observability";
import { isNetworkPath } from "@thehalfmoon/shared/path";
import * as HostProcess from "@thehalfmoon/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { ModelRouteRegistry } from "../modelGateway/ModelRouteRegistry.ts";
import { sharedModelRouteRegistry } from "../modelGateway/ModelRouteGate.ts";
import { isWithinRoot, KnownWorkspaces } from "../workspace/KnownWorkspaces.ts";
import { isFilesystemRoot } from "../worktreesDirectory.ts";
import { CodeIndexError } from "./CodeIndexErrors.ts";
import {
  filterGitIgnoredBatch,
  isSafeConfinedFile,
  loadWorkspaceIgnorePolicy,
  normalizeWorkspaceRelativePath,
  validateAndResolveWorkspaceRoot,
  type WorkspaceIgnorePolicy,
} from "./CodeIndexIgnorePolicy.ts";
import {
  makeCodeIndexProcessExecutor,
  type CodeIndexProcessExecutor,
} from "./CodeIndexProcessExecutor.ts";
import {
  buildResolvedDependencyGraph,
  computeImpactGraphFromGraph,
  computeRepoMapFromGraph,
  type IndexedEdgeRecord,
  type IndexedFileRecord,
  type IndexedSymbolNameRecord,
  type ResolvedDependencyGraph,
} from "./RepoMapRanker.ts";
import {
  enumerateWorkspaceFilesWithRipgrep,
  resolveRipgrepBinary,
  searchWorkspaceTextWithRipgrep,
} from "./RipgrepTextSearch.ts";
import {
  detectCodeIndexLanguage,
  MAX_TRIGRAM_TEXT_BYTES,
  TreeSitterSymbolExtractor,
  type FileFingerprintHint,
  type ParsedWorkspaceFile,
} from "./TreeSitterSymbolExtractor.ts";

const DB_COMMIT_BATCH_SIZE = 5_000;
const WATCHER_DEBOUNCE_MS = 80;
const WATCHER_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_SYMBOL_SEARCH_LIMIT = 50;
const MAX_SYMBOL_SEARCH_LIMIT = 200;
const DEFAULT_CONTEXT_CHUNKS = 6;
const MAX_CONTEXT_CHUNKS = 16;
const MAX_CHUNK_LINES = 35;
const MAX_CHUNK_CHARS = 1_400;

const QUERY_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "where",
  "when",
  "what",
  "how",
  "why",
  "find",
  "show",
  "code",
  "file",
  "files",
  "function",
  "class",
  "method",
  "search",
  "look",
]);

export interface LocalCodeIndexOptions {
  readonly storageRoot?: string;
  readonly defaultCwd?: string;
  readonly rgBinaryPath?: string;
  readonly registry?: ModelRouteRegistry;
  readonly processExecutor?: CodeIndexProcessExecutor;
  readonly pathService?: Path.Path;
  readonly assertAllowedWorkspace?: (realRoot: string) => Promise<boolean>;
  readonly enableWatcher?: boolean;
  /** Test-only mutation-control switches for negative guard verification. */
  readonly bypassForTest?: {
    readonly disableIgnoreFilterGuard?: boolean;
    readonly disableWorkspaceBoundaryGuard?: boolean;
  };
}

export interface LocalCodeIndexServiceShape {
  readonly getStatus: (cwd?: string) => Promise<CodeIndexStatusResult>;
  readonly hasBuiltIndex: (cwd: string) => boolean;
  readonly buildIndex: (input?: CodeIndexBuildInput) => Promise<CodeIndexBuildResult>;
  readonly updatePaths: (
    input: CodeIndexIncrementalUpdateInput,
  ) => Promise<CodeIndexIncrementalUpdateResult>;
  readonly searchText: (input: CodeIndexTextSearchInput) => Promise<CodeIndexTextSearchResult>;
  readonly searchSymbols: (
    input: CodeIndexSymbolSearchInput,
  ) => Promise<CodeIndexSymbolSearchResult>;
  readonly getFileSymbols: (
    input: CodeIndexFileSymbolsInput,
  ) => Promise<CodeIndexFileSymbolsResult>;
  readonly retrieveContext: (
    input: CodeIndexRetrieveContextInput,
  ) => Promise<CodeIndexRetrieveContextResult>;
  readonly getRepoMap: (input?: CodeIndexRepoMapInput) => Promise<CodeIndexRepoMapResult>;
  readonly analyzeImpact: (input: CodeIndexImpactInput) => Promise<CodeIndexImpactResult>;
  readonly watchNextUpdate: (cwd: string) => Promise<() => Promise<void>>;
  readonly dispose: () => Promise<void>;
}

export class LocalCodeIndexService extends Context.Service<
  LocalCodeIndexService,
  LocalCodeIndexServiceShape
>()("zain/codeIndex/LocalCodeIndexService") {}

interface WorkspaceIndexState {
  readonly realRoot: string;
  readonly dbPath: string;
  readonly db: NodeSqlite.DatabaseSync;
  policy: WorkspaceIgnorePolicy;
  ignoreMtimeSignature: string;
  policyMtimeSignature: string;
  watcher: NodeFS.FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  pendingPaths: Set<string>;
  writeQueue: Promise<unknown>;
  indexingInProgress: boolean;
  candidateFileCount: number;
  parseableFileCount: number;
  lastFullBuildMs: number | null;
  lastIncrementalUpdateMs: number | null;
  lastUpdatedAtIso: string | null;
  cachedGraph:
    | { readonly policyMtimeSignature: string; readonly graph: ResolvedDependencyGraph }
    | undefined;
  readonly watcherWaiters: Set<() => void>;
}

const CODE_INDEX_SCHEMA_VERSION = "3";
const TEXT_UNINDEXED_BINARY_PROBE_BYTES = 4_096;

function computeIgnoreMtimeSignature(realRoot: string): string {
  const parts: Array<string> = [];
  for (const name of [".gitignore", ".zainignore"]) {
    try {
      const stat = NodeFS.lstatSync(NodePath.join(realRoot, name));
      parts.push(`${name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
    } catch {
      parts.push(`${name}:absent`);
    }
  }
  return parts.join("|");
}

function readCandidateTrigramText(
  fullPath: string,
  sizeBytes: number,
  maxBytes: number,
): string | undefined {
  if (sizeBytes === 0) return "";
  if (sizeBytes > maxBytes) return undefined;
  try {
    const buf = NodeFS.readFileSync(fullPath);
    if (buf.length > maxBytes) return undefined;
    const probeLen = Math.min(buf.length, TEXT_UNINDEXED_BINARY_PROBE_BYTES);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) return undefined;
    }
    return buf.toString("utf8");
  } catch {
    return undefined;
  }
}

interface SqliteSymbolRow {
  readonly rel_path: string;
  readonly language: CodeIndexLanguage;
  readonly name: string;
  readonly kind: CodeIndexSymbolKind;
  readonly start_line: number;
  readonly end_line: number;
  readonly start_column: number;
  readonly end_column: number;
  readonly signature: string;
  readonly container_name: string | null;
}

function mapSymbolRow(row: SqliteSymbolRow): CodeIndexSymbol {
  return {
    relativePath: row.rel_path,
    language: row.language,
    name: row.name,
    kind: row.kind,
    startLine: row.start_line,
    endLine: row.end_line,
    startColumn: row.start_column,
    endColumn: row.end_column,
    signature: row.signature,
    containerName: row.container_name,
  };
}

function escapeSqlLike(input: string): string {
  return input.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function workspaceStoragePath(storageRoot: string, realRoot: string): string {
  const hash = NodeCrypto.createHash("sha256").update(realRoot).digest("hex").slice(0, 24);
  return NodePath.join(storageRoot, hash, "index.sqlite");
}

function openWorkspaceSqlite(dbPath: string): NodeSqlite.DatabaseSync {
  NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const schemaRow = db
    .prepare("SELECT value FROM index_meta WHERE key = 'schema_version'")
    .get() as { readonly value?: string } | undefined;
  if (schemaRow?.value !== CODE_INDEX_SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS file_edges;
      DROP TABLE IF EXISTS file_text_fts;
      DROP TABLE IF EXISTS symbols_fts;
      DROP TABLE IF EXISTS symbols;
      DROP TABLE IF EXISTS indexed_files;
      DELETE FROM index_meta;
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS indexed_files (
      rel_path TEXT PRIMARY KEY,
      language TEXT,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      content_sha256 TEXT NOT NULL,
      candidate_only INTEGER NOT NULL DEFAULT 0,
      text_unindexed INTEGER NOT NULL DEFAULT 1,
      indexed_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_indexed_files_unindexed
      ON indexed_files(text_unindexed)
      WHERE text_unindexed = 1;

    CREATE TABLE IF NOT EXISTS symbols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT NOT NULL REFERENCES indexed_files(rel_path) ON DELETE CASCADE,
      language TEXT NOT NULL,
      name TEXT NOT NULL,
      name_lower TEXT NOT NULL,
      kind TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      start_column INTEGER NOT NULL,
      end_column INTEGER NOT NULL,
      signature TEXT NOT NULL,
      container_name TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_symbols_name_lower ON symbols(name_lower);
    CREATE INDEX IF NOT EXISTS idx_symbols_rel_path ON symbols(rel_path);
    CREATE INDEX IF NOT EXISTS idx_symbols_kind_lang ON symbols(kind, language);

    CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
      symbol_id UNINDEXED,
      name,
      container_name,
      signature,
      rel_path,
      tokenize = 'unicode61 tokenchars ''_'''
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS file_text_fts USING fts5(
      content,
      tokenize = 'trigram',
      content = '',
      contentless_delete = 1
    );

    CREATE TABLE IF NOT EXISTS file_edges (
      source_path TEXT NOT NULL REFERENCES indexed_files(rel_path) ON DELETE CASCADE,
      target_spec TEXT NOT NULL,
      edge_kind TEXT NOT NULL,
      PRIMARY KEY (source_path, target_spec, edge_kind)
    );

    CREATE INDEX IF NOT EXISTS idx_file_edges_target ON file_edges(target_spec, edge_kind);
  `);

  if (schemaRow?.value !== CODE_INDEX_SCHEMA_VERSION) {
    db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)").run(
      "schema_version",
      CODE_INDEX_SCHEMA_VERSION,
    );
  }
  return db;
}

function readMetaValue(db: NodeSqlite.DatabaseSync, key: string): string | null {
  const row = db.prepare("SELECT value FROM index_meta WHERE key = ?").get(key) as
    | { readonly value?: string }
    | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

function writeMetaValue(db: NodeSqlite.DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)").run(key, value);
}

function roundMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function extractQueryKeywords(query: string): ReadonlyArray<string> {
  const matches = query.match(/[A-Za-z_][A-Za-z0-9_]{1,64}/gu) ?? [];
  const seen = new Set<string>();
  const tokens: Array<string> = [];
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (QUERY_STOP_WORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    tokens.push(token);
  }
  tokens.sort((a, b) => b.length - a.length);
  return tokens.slice(0, 8);
}

function buildFtsMatchExpression(query: string): string | null {
  const tokens = query.match(/[A-Za-z0-9_]+/gu) ?? [];
  const clean = tokens.filter((t) => t.length >= 2).slice(0, 5);
  if (clean.length === 0) return null;
  return clean.map((t) => `"${t}"*`).join(" OR ");
}

function readBoundedSnippetWindow(input: {
  readonly realRoot: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly pathService?: Path.Path;
}): { readonly startLine: number; readonly endLine: number; readonly snippet: string } | null {
  if (!isSafeConfinedFile(input.realRoot, input.relativePath, input.pathService)) {
    return null;
  }
  const fullPath = NodePath.join(input.realRoot, ...input.relativePath.split("/"));
  let content: string;
  try {
    const stat = NodeFS.lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 512 * 1024) {
      return null;
    }
    const buf = NodeFS.readFileSync(fullPath);
    if (buf.subarray(0, Math.min(buf.length, 2048)).includes(0)) return null;
    content = buf.toString("utf8");
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/u);
  const winStart = Math.max(1, input.startLine - 1);
  const targetEnd = Math.max(input.endLine + 2, winStart + 18);
  const winEnd = Math.min(lines.length, winStart + MAX_CHUNK_LINES - 1, targetEnd);
  let snippet = lines.slice(winStart - 1, winEnd).join("\n");
  if (snippet.length > MAX_CHUNK_CHARS) {
    snippet = `${snippet.slice(0, MAX_CHUNK_CHARS - 3)}...`;
  }
  const redacted = redactStructuredCredentials(snippet);
  return {
    startLine: winStart,
    endLine: Math.max(winStart, winEnd),
    snippet: typeof redacted === "string" ? redacted : String(redacted),
  };
}

export function createLocalCodeIndexService(
  options: LocalCodeIndexOptions = {},
): LocalCodeIndexServiceShape {
  const storageRoot =
    options.storageRoot?.trim() || NodePath.join(NodeOS.tmpdir(), "zain-code-index");
  const registry = options.registry ?? sharedModelRouteRegistry;
  const executor = options.processExecutor ?? makeCodeIndexProcessExecutor();
  const extractor = new TreeSitterSymbolExtractor();
  const workspaces = new Map<string, WorkspaceIndexState>();
  const disableIgnore = options.bypassForTest?.disableIgnoreFilterGuard === true;
  const disableBoundary = options.bypassForTest?.disableWorkspaceBoundaryGuard === true;
  let disposed = false;

  const resolveRoot = (rawCwd: string | undefined) =>
    validateAndResolveWorkspaceRoot({
      rawCwd,
      ...(options.defaultCwd !== undefined ? { defaultCwd: options.defaultCwd } : {}),
      ...(options.assertAllowedWorkspace !== undefined
        ? { assertAllowedWorkspace: options.assertAllowedWorkspace }
        : {}),
      ...(options.pathService !== undefined ? { pathService: options.pathService } : {}),
      disableBoundaryGuard: disableBoundary,
    });

  const requireRipgrep = (realRoot: string): string => {
    const resolved = resolveRipgrepBinary({
      ...(options.rgBinaryPath !== undefined ? { explicitPath: options.rgBinaryPath } : {}),
      realWorkspaceRoot: realRoot,
    });
    if (resolved === null) {
      throw new CodeIndexError({
        code: "RIPGREP_UNAVAILABLE",
        detail: "Ripgrep (rg) executable could not be resolved outside the workspace.",
        httpStatus: 500,
      });
    }
    return resolved;
  };

  const getOrOpenWorkspace = (realRoot: string): WorkspaceIndexState => {
    const existing = workspaces.get(realRoot);
    if (existing) {
      return existing;
    }
    const dbPath = workspaceStoragePath(storageRoot, realRoot);
    const db = openWorkspaceSqlite(dbPath);
    const countRow = db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN candidate_only = 0 THEN 1 ELSE 0 END) AS parsed FROM indexed_files",
      )
      .get() as { readonly total?: number; readonly parsed?: number | null } | undefined;
    const savedCandidateCount = Number(readMetaValue(db, "candidate_file_count") ?? "0");
    const savedLastBuildMs = readMetaValue(db, "last_full_build_ms");
    const savedLastUpdatedIso = readMetaValue(db, "last_updated_at_iso");
    const state: WorkspaceIndexState = {
      realRoot,
      dbPath,
      db,
      policy: loadWorkspaceIgnorePolicy(realRoot, { disableIgnoreFilterGuard: disableIgnore }),
      ignoreMtimeSignature: computeIgnoreMtimeSignature(realRoot),
      policyMtimeSignature: computeIgnoreMtimeSignature(realRoot),
      watcher: null,
      debounceTimer: null,
      pendingPaths: new Set<string>(),
      writeQueue: Promise.resolve(),
      indexingInProgress: false,
      candidateFileCount: savedCandidateCount || Number(countRow?.total ?? 0),
      parseableFileCount: Number(countRow?.parsed ?? 0),
      lastFullBuildMs: savedLastBuildMs !== null ? Number(savedLastBuildMs) : null,
      lastIncrementalUpdateMs: null,
      lastUpdatedAtIso: savedLastUpdatedIso,
      cachedGraph: undefined,
      watcherWaiters: new Set<() => void>(),
    };
    workspaces.set(realRoot, state);
    return state;
  };

  const enqueueWrite = <T>(state: WorkspaceIndexState, task: () => Promise<T>): Promise<T> => {
    const next = state.writeQueue.then(task);
    state.writeQueue = next.catch(() => undefined);
    return next;
  };

  const notifyWatcherWaiters = (state: WorkspaceIndexState) => {
    for (const resolve of state.watcherWaiters) {
      state.watcherWaiters.delete(resolve);
      resolve();
    }
  };

  const flushWatcherPending = (state: WorkspaceIndexState) => {
    if (disposed || state.pendingPaths.size === 0) return;
    const paths = [...state.pendingPaths];
    state.pendingPaths.clear();
    void updatePathsInternal(state, paths)
      .catch(() => undefined)
      .finally(() => {
        notifyWatcherWaiters(state);
      });
  };

  const ensureWatcherStarted = (state: WorkspaceIndexState) => {
    if (options.enableWatcher === false || state.watcher !== null || disposed) {
      return;
    }
    try {
      state.watcher = NodeFS.watch(
        state.realRoot,
        { recursive: true },
        (_eventType, rawFilename) => {
          if (disposed || typeof rawFilename !== "string" || rawFilename.length === 0) {
            return;
          }
          const normalized = normalizeWorkspaceRelativePath(rawFilename);
          if (normalized === null) return;
          if (
            normalized === ".git" ||
            normalized.startsWith(".git/") ||
            normalized.includes("/.git/")
          ) {
            return;
          }
          state.pendingPaths.add(normalized);
          if (state.debounceTimer !== null) {
            clearTimeout(state.debounceTimer);
          }
          state.debounceTimer = setTimeout(() => {
            state.debounceTimer = null;
            flushWatcherPending(state);
          }, WATCHER_DEBOUNCE_MS);
        },
      );
    } catch {
      state.watcher = null;
    }
  };

  const purgeExcludedRowsFromDb = async (state: WorkspaceIndexState): Promise<number> => {
    const allRows = state.db.prepare("SELECT rel_path FROM indexed_files").all() as Array<{
      readonly rel_path: string;
    }>;
    const allPaths = allRows.map((row) => row.rel_path);
    const gitIgnored = await filterGitIgnoredBatch(state.realRoot, allPaths, executor, {
      disableIgnoreFilterGuard: disableIgnore,
    });
    const toRemove = allPaths.filter(
      (relPath) =>
        (disableIgnore !== true &&
          (state.policy.isPathExcludedSync(relPath) || gitIgnored.has(relPath))) ||
        !isSafeConfinedFile(state.realRoot, relPath, options.pathService),
    );
    if (toRemove.length === 0) return 0;

    const selectFileRowIdStmt = state.db.prepare(
      "SELECT rowid FROM indexed_files WHERE rel_path = ?",
    );
    const delTextFtsStmt = state.db.prepare("DELETE FROM file_text_fts WHERE rowid = ?");
    const delFtsStmt = state.db.prepare(
      "DELETE FROM symbols_fts WHERE rowid IN (SELECT id FROM symbols WHERE rel_path = ?)",
    );
    const delFileStmt = state.db.prepare("DELETE FROM indexed_files WHERE rel_path = ?");
    for (let offset = 0; offset < toRemove.length; offset += DB_COMMIT_BATCH_SIZE) {
      const slice = toRemove.slice(offset, offset + DB_COMMIT_BATCH_SIZE);
      state.db.exec("BEGIN IMMEDIATE;");
      try {
        for (const relPath of slice) {
          const oldFile = selectFileRowIdStmt.get(relPath) as
            | { readonly rowid?: number }
            | undefined;
          if (oldFile?.rowid !== undefined) {
            delTextFtsStmt.run(Number(oldFile.rowid));
          }
          delFtsStmt.run(relPath);
          delFileStmt.run(relPath);
        }
        state.db.exec("COMMIT;");
      } catch (err) {
        state.db.exec("ROLLBACK;");
        throw err;
      }
    }
    state.cachedGraph = undefined;
    return toRemove.length;
  };

  const commitParsedBatch = (input: {
    readonly state: WorkspaceIndexState;
    readonly parsedFiles: ReadonlyArray<ParsedWorkspaceFile>;
    readonly candidateOnlyFiles: ReadonlyArray<{
      readonly relPath: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
      readonly trigramText?: string | undefined;
    }>;
    readonly deletedPaths: ReadonlyArray<string>;
    readonly existingPaths?: ReadonlySet<string> | undefined;
    readonly nowMs: number;
  }): number => {
    const { state, parsedFiles, candidateOnlyFiles, deletedPaths, existingPaths, nowMs } = input;
    const shouldDeleteBeforeUpsert = (relPath: string): boolean =>
      existingPaths === undefined || existingPaths.has(relPath);
    const selectFileRowIdStmt = state.db.prepare(
      "SELECT rowid FROM indexed_files WHERE rel_path = ?",
    );
    const delTextFtsStmt = state.db.prepare("DELETE FROM file_text_fts WHERE rowid = ?");
    const delFtsStmt = state.db.prepare(
      "DELETE FROM symbols_fts WHERE rowid IN (SELECT id FROM symbols WHERE rel_path = ?)",
    );
    const delFileStmt = state.db.prepare("DELETE FROM indexed_files WHERE rel_path = ?");
    const upsertFileStmt = state.db.prepare(`
      INSERT OR REPLACE INTO indexed_files
        (rel_path, language, size_bytes, mtime_ms, content_sha256, candidate_only, text_unindexed, indexed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertTextFtsStmt = state.db.prepare(
      "INSERT INTO file_text_fts (rowid, content) VALUES (?, ?)",
    );
    const insertSymStmt = state.db.prepare(`
      INSERT INTO symbols
        (rel_path, language, name, name_lower, kind, start_line, end_line, start_column, end_column, signature, container_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFtsStmt = state.db.prepare(`
      INSERT INTO symbols_fts (rowid, symbol_id, name, container_name, signature, rel_path)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertEdgeStmt = state.db.prepare(`
      INSERT OR IGNORE INTO file_edges (source_path, target_spec, edge_kind)
      VALUES (?, ?, ?)
    `);

    const deleteExistingFileRows = (relPath: string): void => {
      const oldFile = selectFileRowIdStmt.get(relPath) as { readonly rowid?: number } | undefined;
      if (oldFile?.rowid !== undefined) {
        delTextFtsStmt.run(Number(oldFile.rowid));
      }
      delFtsStmt.run(relPath);
      delFileStmt.run(relPath);
    };

    const ops: Array<() => void> = [];
    for (const relPath of deletedPaths) {
      ops.push(() => {
        deleteExistingFileRows(relPath);
      });
    }
    for (const file of parsedFiles) {
      if (file.unchanged) continue;
      if (file.skipped) {
        if (file.oversized === true) {
          const needsDelete = shouldDeleteBeforeUpsert(file.relativePath);
          ops.push(() => {
            if (needsDelete) {
              deleteExistingFileRows(file.relativePath);
            }
            upsertFileStmt.run(
              file.relativePath,
              file.language,
              file.sizeBytes,
              file.mtimeMs,
              "",
              1,
              1,
              nowMs,
            );
          });
          continue;
        }
        if (shouldDeleteBeforeUpsert(file.relativePath)) {
          ops.push(() => {
            deleteExistingFileRows(file.relativePath);
          });
        }
        continue;
      }
      const needsDelete = shouldDeleteBeforeUpsert(file.relativePath);
      ops.push(() => {
        if (needsDelete) {
          deleteExistingFileRows(file.relativePath);
        }
        const textUnindexed = file.trigramText !== undefined ? 0 : 1;
        const fileInfo = upsertFileStmt.run(
          file.relativePath,
          file.language,
          file.sizeBytes,
          file.mtimeMs,
          file.sha256,
          0,
          textUnindexed,
          nowMs,
        );
        if (file.trigramText !== undefined && file.trigramText.length >= 3) {
          insertTextFtsStmt.run(Number(fileInfo.lastInsertRowid), file.trigramText);
        }
        for (const sym of file.symbols) {
          const info = insertSymStmt.run(
            sym.relativePath,
            sym.language,
            sym.name,
            sym.name.toLowerCase(),
            sym.kind,
            sym.startLine,
            sym.endLine,
            sym.startColumn,
            sym.endColumn,
            sym.signature,
            sym.containerName,
          );
          const symId = Number(info.lastInsertRowid);
          insertFtsStmt.run(
            symId,
            symId,
            sym.name,
            sym.containerName ?? "",
            sym.signature,
            sym.relativePath,
          );
        }
        if (file.imports) {
          for (const spec of file.imports) {
            insertEdgeStmt.run(file.relativePath, spec, "import");
          }
        }
        if (file.references) {
          for (const symRef of file.references) {
            insertEdgeStmt.run(file.relativePath, symRef, "ref");
          }
        }
      });
    }
    for (const c of candidateOnlyFiles) {
      const needsDelete = shouldDeleteBeforeUpsert(c.relPath);
      ops.push(() => {
        if (needsDelete) {
          deleteExistingFileRows(c.relPath);
        }
        const textUnindexed = c.trigramText !== undefined ? 0 : 1;
        const fileInfo = upsertFileStmt.run(
          c.relPath,
          null,
          c.sizeBytes,
          c.mtimeMs,
          "",
          1,
          textUnindexed,
          nowMs,
        );
        if (c.trigramText !== undefined && c.trigramText.length >= 3) {
          insertTextFtsStmt.run(Number(fileInfo.lastInsertRowid), c.trigramText);
        }
      });
    }

    for (let offset = 0; offset < ops.length; offset += DB_COMMIT_BATCH_SIZE) {
      const slice = ops.slice(offset, offset + DB_COMMIT_BATCH_SIZE);
      state.db.exec("BEGIN IMMEDIATE;");
      try {
        for (const op of slice) op();
        state.db.exec("COMMIT;");
      } catch (err) {
        state.db.exec("ROLLBACK;");
        throw err;
      }
    }
    state.cachedGraph = undefined;

    return (
      parsedFiles.filter((f) => !f.unchanged && (!f.skipped || f.oversized === true)).length +
      candidateOnlyFiles.length
    );
  };

  const updatePathsInternal = async (
    state: WorkspaceIndexState,
    rawPaths: ReadonlyArray<string>,
  ): Promise<CodeIndexIncrementalUpdateResult> =>
    enqueueWrite(state, async () => {
      const started = performance.now();
      let ignoreRulesChanged = false;
      const normalizedSet = new Set<string>();
      for (const raw of rawPaths) {
        const normalized = normalizeWorkspaceRelativePath(raw);
        if (normalized === null) continue;
        if (normalized === ".gitignore" || normalized === ".zainignore") {
          ignoreRulesChanged = true;
        }
        normalizedSet.add(normalized);
      }

      if (ignoreRulesChanged) {
        state.policy = loadWorkspaceIgnorePolicy(state.realRoot, {
          disableIgnoreFilterGuard: disableIgnore,
        });
        const sig = computeIgnoreMtimeSignature(state.realRoot);
        state.ignoreMtimeSignature = sig;
        state.policyMtimeSignature = sig;
        state.cachedGraph = undefined;
      }

      const candidates = [...normalizedSet];
      const gitIgnored = await filterGitIgnoredBatch(state.realRoot, candidates, executor, {
        disableIgnoreFilterGuard: disableIgnore,
      });

      const deletedPaths: Array<string> = [];
      const parseEntries: Array<{
        readonly relativePath: string;
        readonly language: CodeIndexLanguage;
      }> = [];
      const candidateOnlyFiles: Array<{
        readonly relPath: string;
        readonly sizeBytes: number;
        readonly mtimeMs: number;
        readonly trigramText?: string | undefined;
      }> = [];

      for (const relPath of candidates) {
        const excluded =
          disableIgnore !== true &&
          (state.policy.isPathExcludedSync(relPath) || gitIgnored.has(relPath));
        const confined = isSafeConfinedFile(state.realRoot, relPath, options.pathService);
        if (excluded || !confined) {
          deletedPaths.push(relPath);
          continue;
        }
        const language = detectCodeIndexLanguage(relPath);
        if (language !== null) {
          parseEntries.push({ relativePath: relPath, language });
        } else {
          try {
            const fullPath = NodePath.join(state.realRoot, ...relPath.split("/"));
            const stat = NodeFS.lstatSync(fullPath);
            candidateOnlyFiles.push({
              relPath,
              sizeBytes: stat.size,
              mtimeMs: Math.trunc(stat.mtimeMs),
              trigramText: readCandidateTrigramText(fullPath, stat.size, MAX_TRIGRAM_TEXT_BYTES),
            });
          } catch {
            deletedPaths.push(relPath);
          }
        }
      }

      let purgedByRuleChange = 0;
      if (ignoreRulesChanged) {
        purgedByRuleChange = await purgeExcludedRowsFromDb(state);
      }

      const parsedFiles =
        parseEntries.length > 0
          ? await extractor.extractBatchFromWorkspace({
              realRoot: state.realRoot,
              alreadyConfined: true,
              entries: parseEntries,
            })
          : [];

      const nowUtc = DateTime.nowUnsafe();
      const nowMs = DateTime.toEpochMillis(nowUtc);
      const updatedCount = commitParsedBatch({
        state,
        parsedFiles,
        candidateOnlyFiles,
        deletedPaths,
        nowMs,
      });

      const counts = state.db
        .prepare(
          "SELECT COUNT(*) AS files, (SELECT COUNT(*) FROM symbols) AS symbols FROM indexed_files",
        )
        .get() as { readonly files?: number; readonly symbols?: number } | undefined;
      const elapsedMs = roundMs(performance.now() - started);
      state.lastIncrementalUpdateMs = elapsedMs;
      state.lastUpdatedAtIso = DateTime.formatIso(nowUtc);
      writeMetaValue(state.db, "last_updated_at_iso", state.lastUpdatedAtIso);
      state.candidateFileCount = Number(counts?.files ?? 0);

      return {
        cwd: state.realRoot,
        updatedFileCount: updatedCount,
        removedFileCount:
          deletedPaths.length +
          parsedFiles.filter((f) => f.skipped && f.oversized !== true).length +
          purgedByRuleChange,
        symbolCount: Number(counts?.symbols ?? 0),
        elapsedMs,
      };
    });

  const buildIndex: LocalCodeIndexServiceShape["buildIndex"] = async (input = {}) => {
    const realRoot = await resolveRoot(input.cwd);
    const rgBinary = requireRipgrep(realRoot);
    const state = getOrOpenWorkspace(realRoot);

    return enqueueWrite(state, async () => {
      const started = performance.now();
      state.indexingInProgress = true;
      try {
        state.policy = loadWorkspaceIgnorePolicy(realRoot, {
          disableIgnoreFilterGuard: disableIgnore,
        });
        const buildIgnoreSig = computeIgnoreMtimeSignature(realRoot);
        state.ignoreMtimeSignature = buildIgnoreSig;
        state.policyMtimeSignature = buildIgnoreSig;
        const rgFiles = await enumerateWorkspaceFilesWithRipgrep({
          rgBinary,
          policy: state.policy,
          executor,
          disableIgnoreFilterGuard: disableIgnore,
        });

        let excludedIgnoredCount = 0;
        const candidateSet = new Set<string>();
        const realDirCache = new Map<string, boolean>();
        for (const relPath of rgFiles) {
          if (disableIgnore !== true && state.policy.isPathExcludedSync(relPath)) {
            excludedIgnoredCount += 1;
            continue;
          }
          if (!isSafeConfinedFile(realRoot, relPath, options.pathService, realDirCache)) {
            excludedIgnoredCount += 1;
            continue;
          }
          candidateSet.add(relPath);
        }

        const existingRows = state.db
          .prepare("SELECT rel_path, size_bytes, mtime_ms, candidate_only FROM indexed_files")
          .all() as Array<{
          readonly rel_path: string;
          readonly size_bytes: number;
          readonly mtime_ms: number;
          readonly candidate_only: number;
        }>;
        const existingMap = new Map<
          string,
          FileFingerprintHint & { readonly candidateOnly: number }
        >();
        for (const row of existingRows) {
          existingMap.set(row.rel_path, {
            sizeBytes: row.size_bytes,
            mtimeMs: row.mtime_ms,
            candidateOnly: row.candidate_only,
          });
        }

        const deletedPaths = existingRows
          .map((r) => r.rel_path)
          .filter((relPath) => !candidateSet.has(relPath));

        const parseEntries: Array<{
          readonly relativePath: string;
          readonly language: CodeIndexLanguage;
          readonly previous?: FileFingerprintHint | undefined;
        }> = [];
        const candidateOnlyFiles: Array<{
          readonly relPath: string;
          readonly sizeBytes: number;
          readonly mtimeMs: number;
          readonly trigramText?: string | undefined;
        }> = [];
        let skippedUnchangedCount = 0;

        for (const relPath of candidateSet) {
          const prev = input.forceRebuild === true ? undefined : existingMap.get(relPath);
          const language = detectCodeIndexLanguage(relPath);
          if (language !== null) {
            parseEntries.push({
              relativePath: relPath,
              language,
              previous: prev && prev.candidateOnly === 0 ? prev : undefined,
            });
          } else {
            try {
              const fullPath = NodePath.join(realRoot, ...relPath.split("/"));
              const stat = NodeFS.lstatSync(fullPath);
              const mtimeTrunc = Math.trunc(stat.mtimeMs);
              if (
                prev &&
                prev.candidateOnly === 1 &&
                prev.sizeBytes === stat.size &&
                prev.mtimeMs === mtimeTrunc
              ) {
                skippedUnchangedCount += 1;
              } else {
                candidateOnlyFiles.push({
                  relPath,
                  sizeBytes: stat.size,
                  mtimeMs: mtimeTrunc,
                  trigramText: readCandidateTrigramText(
                    fullPath,
                    stat.size,
                    MAX_TRIGRAM_TEXT_BYTES,
                  ),
                });
              }
            } catch {
              excludedIgnoredCount += 1;
            }
          }
        }

        const BUILD_PARSE_WAVE_SIZE = 15_000;
        const existingPathSet = new Set(existingMap.keys());
        const buildNow = DateTime.nowUnsafe();
        const buildNowMs = DateTime.toEpochMillis(buildNow);
        if (parseEntries.length === 0) {
          if (candidateOnlyFiles.length > 0 || deletedPaths.length > 0) {
            commitParsedBatch({
              state,
              parsedFiles: [],
              candidateOnlyFiles,
              deletedPaths,
              existingPaths: existingPathSet,
              nowMs: buildNowMs,
            });
          }
        } else {
          for (
            let waveStart = 0;
            waveStart < parseEntries.length;
            waveStart += BUILD_PARSE_WAVE_SIZE
          ) {
            const entryWave = parseEntries.slice(waveStart, waveStart + BUILD_PARSE_WAVE_SIZE);
            const parsedWave = await extractor.extractBatchFromWorkspace({
              realRoot,
              alreadyConfined: true,
              entries: entryWave,
            });
            skippedUnchangedCount += parsedWave.filter((f) => f.unchanged).length;
            excludedIgnoredCount += parsedWave.filter(
              (f) => f.skipped && f.oversized !== true,
            ).length;
            commitParsedBatch({
              state,
              parsedFiles: parsedWave,
              candidateOnlyFiles: waveStart === 0 ? candidateOnlyFiles : [],
              deletedPaths: waveStart === 0 ? deletedPaths : [],
              existingPaths: existingPathSet,
              nowMs: buildNowMs,
            });
          }
        }

        const summary = state.db
          .prepare(
            "SELECT COUNT(*) AS indexed_files, (SELECT COUNT(*) FROM symbols) AS symbols FROM indexed_files",
          )
          .get() as { readonly indexed_files?: number; readonly symbols?: number } | undefined;

        const elapsedMs = roundMs(performance.now() - started);
        state.candidateFileCount = candidateSet.size;
        state.parseableFileCount = parseEntries.length;
        state.lastFullBuildMs = elapsedMs;
        state.lastUpdatedAtIso = DateTime.formatIso(buildNow);
        writeMetaValue(state.db, "candidate_file_count", String(state.candidateFileCount));
        writeMetaValue(state.db, "last_full_build_ms", String(elapsedMs));
        writeMetaValue(state.db, "last_updated_at_iso", state.lastUpdatedAtIso);
        ensureWatcherStarted(state);

        return {
          cwd: realRoot,
          candidateFileCount: candidateSet.size,
          parseableFileCount: parseEntries.length,
          indexedFileCount: Number(summary?.indexed_files ?? 0),
          symbolCount: Number(summary?.symbols ?? 0),
          skippedUnchangedCount,
          excludedIgnoredCount,
          elapsedMs,
          embeddingsStatus: "deferred_adr_006",
        };
      } finally {
        state.indexingInProgress = false;
      }
    });
  };

  const hasBuiltIndex: LocalCodeIndexServiceShape["hasBuiltIndex"] = (cwd) => {
    const trimmed = cwd.trim();
    if (trimmed.length === 0 || isNetworkPath(trimmed) || !NodePath.isAbsolute(trimmed)) {
      return false;
    }
    try {
      const realRoot = NodeFS.realpathSync(trimmed);
      if (workspaces.has(realRoot)) {
        const state = workspaces.get(realRoot)!;
        return state.lastFullBuildMs !== null || state.candidateFileCount > 0;
      }
      return NodeFS.existsSync(workspaceStoragePath(storageRoot, realRoot));
    } catch {
      return false;
    }
  };

  const getStatus: LocalCodeIndexServiceShape["getStatus"] = async (cwd) => {
    const effective = cwd?.trim() || options.defaultCwd?.trim();
    if (!effective) {
      return {
        cwd: null,
        indexed: false,
        indexingInProgress: false,
        candidateFileCount: 0,
        parseableFileCount: 0,
        indexedFileCount: 0,
        symbolCount: 0,
        watcherActive: false,
        ripgrepAvailable:
          resolveRipgrepBinary(
            options.rgBinaryPath !== undefined ? { explicitPath: options.rgBinaryPath } : {},
          ) !== null,
        lastFullBuildMs: null,
        lastIncrementalUpdateMs: null,
        lastUpdatedAtIso: null,
        embeddingsStatus: "deferred_adr_006",
      };
    }
    const realRoot = await resolveRoot(effective);
    const rgAvailable =
      resolveRipgrepBinary({
        ...(options.rgBinaryPath !== undefined ? { explicitPath: options.rgBinaryPath } : {}),
        realWorkspaceRoot: realRoot,
      }) !== null;
    const state = workspaces.get(realRoot);
    if (!state) {
      const dbPath = workspaceStoragePath(storageRoot, realRoot);
      if (!NodeFS.existsSync(dbPath)) {
        return {
          cwd: realRoot,
          indexed: false,
          indexingInProgress: false,
          candidateFileCount: 0,
          parseableFileCount: 0,
          indexedFileCount: 0,
          symbolCount: 0,
          watcherActive: false,
          ripgrepAvailable: rgAvailable,
          lastFullBuildMs: null,
          lastIncrementalUpdateMs: null,
          lastUpdatedAtIso: null,
          embeddingsStatus: "deferred_adr_006",
        };
      }
    }
    const openState = getOrOpenWorkspace(realRoot);
    const counts = openState.db
      .prepare(
        "SELECT COUNT(*) AS files, SUM(CASE WHEN candidate_only = 0 THEN 1 ELSE 0 END) AS parsed, (SELECT COUNT(*) FROM symbols) AS symbols FROM indexed_files",
      )
      .get() as
      | { readonly files?: number; readonly parsed?: number | null; readonly symbols?: number }
      | undefined;
    const indexedFileCount = Number(counts?.files ?? 0);
    return {
      cwd: realRoot,
      indexed: openState.lastFullBuildMs !== null || indexedFileCount > 0,
      indexingInProgress: openState.indexingInProgress,
      candidateFileCount: openState.candidateFileCount || indexedFileCount,
      parseableFileCount: openState.parseableFileCount || Number(counts?.parsed ?? 0),
      indexedFileCount,
      symbolCount: Number(counts?.symbols ?? 0),
      watcherActive: openState.watcher !== null,
      ripgrepAvailable: rgAvailable,
      lastFullBuildMs: openState.lastFullBuildMs,
      lastIncrementalUpdateMs: openState.lastIncrementalUpdateMs,
      lastUpdatedAtIso: openState.lastUpdatedAtIso,
      embeddingsStatus: "deferred_adr_006",
    };
  };

  const updatePaths: LocalCodeIndexServiceShape["updatePaths"] = async (input) => {
    const realRoot = await resolveRoot(input.cwd);
    const state = getOrOpenWorkspace(realRoot);
    return await updatePathsInternal(state, input.relativePaths);
  };

  const refreshIgnorePolicyIfChanged = (
    state: WorkspaceIndexState,
  ): { readonly policy: WorkspaceIgnorePolicy; readonly indexAligned: boolean } => {
    const currentSig = computeIgnoreMtimeSignature(state.realRoot);
    if (currentSig !== state.policyMtimeSignature) {
      state.policy = loadWorkspaceIgnorePolicy(state.realRoot, {
        disableIgnoreFilterGuard: disableIgnore,
      });
      state.policyMtimeSignature = currentSig;
      state.cachedGraph = undefined;
    }
    return { policy: state.policy, indexAligned: currentSig === state.ignoreMtimeSignature };
  };

  const searchText: LocalCodeIndexServiceShape["searchText"] = async (input) => {
    const started = performance.now();
    const realRoot = await resolveRoot(input.cwd);
    const rgBinary = requireRipgrep(realRoot);
    const state =
      workspaces.get(realRoot) ??
      (hasBuiltIndex(realRoot) ? getOrOpenWorkspace(realRoot) : undefined);
    const policyState = state
      ? refreshIgnorePolicyIfChanged(state)
      : {
          policy: loadWorkspaceIgnorePolicy(realRoot, { disableIgnoreFilterGuard: disableIgnore }),
          indexAligned: false,
        };
    const policy = policyState.policy;

    const trimmedQuery = input.query.trim();
    const canPrefilter =
      state !== undefined &&
      (state.lastFullBuildMs !== null || state.candidateFileCount > 0) &&
      !state.indexingInProgress &&
      policyState.indexAligned &&
      disableIgnore !== true &&
      input.useRegex !== true &&
      (input.pathGlob === undefined || input.pathGlob.trim() === "") &&
      [...input.query].length >= 3 &&
      [...trimmedQuery].length >= 3 &&
      !input.query.includes("\0");

    const queryInput = {
      query: input.query,
      ...(input.caseSensitive !== undefined ? { caseSensitive: input.caseSensitive } : {}),
      ...(input.useRegex !== undefined ? { useRegex: input.useRegex } : {}),
      ...(input.wholeWord !== undefined ? { wholeWord: input.wholeWord } : {}),
      ...(input.pathGlob !== undefined ? { pathGlob: input.pathGlob } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    };

    if (canPrefilter) {
      const MAX_PREFILTER_TARGET_PATHS = 200;
      let prefilterTargets: ReadonlyArray<string> | null = null;
      try {
        const ftsPhrase = `"${input.query.replaceAll('"', '""')}"`;
        const trigramRows = state.db
          .prepare(
            "SELECT i.rel_path FROM file_text_fts t JOIN indexed_files i ON i.rowid = t.rowid WHERE file_text_fts MATCH ? LIMIT ?",
          )
          .all(ftsPhrase, MAX_PREFILTER_TARGET_PATHS + 1) as Array<{
          readonly rel_path: string;
        }>;
        const unindexedRows = state.db
          .prepare("SELECT rel_path FROM indexed_files WHERE text_unindexed = 1 LIMIT ?")
          .all(MAX_PREFILTER_TARGET_PATHS + 1) as Array<{ readonly rel_path: string }>;

        if (
          trigramRows.length <= MAX_PREFILTER_TARGET_PATHS &&
          unindexedRows.length <= MAX_PREFILTER_TARGET_PATHS
        ) {
          const candidateSet = new Set<string>();
          for (const row of trigramRows) candidateSet.add(row.rel_path);
          for (const row of unindexedRows) candidateSet.add(row.rel_path);
          for (const pending of state.pendingPaths) candidateSet.add(pending);

          if (candidateSet.size <= MAX_PREFILTER_TARGET_PATHS) {
            let candidateTargets = [...candidateSet].filter(
              (rel) =>
                !policy.isPathExcludedSync(rel) &&
                isSafeConfinedFile(realRoot, rel, options.pathService),
            );
            if (state.pendingPaths.size > 0 && candidateTargets.length > 0) {
              const gitIgnoredPending = await filterGitIgnoredBatch(
                realRoot,
                candidateTargets,
                executor,
              );
              candidateTargets = candidateTargets.filter((rel) => !gitIgnoredPending.has(rel));
            }
            prefilterTargets = candidateTargets;
          }
        }
      } catch {
        prefilterTargets = null;
      }

      if (prefilterTargets !== null) {
        if (prefilterTargets.length === 0) {
          return {
            matches: [],
            truncated: false,
            elapsedMs: roundMs(performance.now() - started),
          };
        }
        const scopedRes = await searchWorkspaceTextWithRipgrep({
          rgBinary,
          policy,
          queryInput,
          executor,
          ...(options.pathService !== undefined ? { pathService: options.pathService } : {}),
          disableIgnoreFilterGuard: disableIgnore,
          targetPaths: prefilterTargets,
        });
        return {
          ...scopedRes,
          elapsedMs: roundMs(performance.now() - started),
        };
      }
    }

    const res = await searchWorkspaceTextWithRipgrep({
      rgBinary,
      policy,
      queryInput,
      executor,
      ...(options.pathService !== undefined ? { pathService: options.pathService } : {}),
      disableIgnoreFilterGuard: disableIgnore,
    });
    return {
      ...res,
      elapsedMs: roundMs(performance.now() - started),
    };
  };

  const searchSymbols: LocalCodeIndexServiceShape["searchSymbols"] = async (input) => {
    const started = performance.now();
    const realRoot = await resolveRoot(input.cwd);
    if (
      !workspaces.has(realRoot) &&
      !NodeFS.existsSync(workspaceStoragePath(storageRoot, realRoot))
    ) {
      return {
        symbols: [],
        truncated: false,
        elapsedMs: roundMs(performance.now() - started),
      };
    }
    const state = getOrOpenWorkspace(realRoot);
    const activePolicy = refreshIgnorePolicyIfChanged(state).policy;
    const limit = Math.max(
      1,
      Math.min(MAX_SYMBOL_SEARCH_LIMIT, Math.floor(input.limit ?? DEFAULT_SYMBOL_SEARCH_LIMIT)),
    );
    const cleanPrefix =
      input.pathPrefix !== undefined
        ? normalizeWorkspaceRelativePath(input.pathPrefix.replace(/\/+$/u, ""))
        : null;
    if (
      input.pathPrefix !== undefined &&
      input.pathPrefix.trim().length > 0 &&
      cleanPrefix === null
    ) {
      throw new CodeIndexError({
        code: "INVALID_PATH_PREFIX",
        detail: `Rejected invalid pathPrefix '${input.pathPrefix}'.`,
        httpStatus: 400,
      });
    }

    const filterClauses: Array<string> = [];
    const filterParams: Array<string> = [];
    if (input.kind !== undefined) {
      filterClauses.push("s.kind = ?");
      filterParams.push(input.kind);
    }
    if (input.language !== undefined) {
      filterClauses.push("s.language = ?");
      filterParams.push(input.language);
    }
    if (cleanPrefix !== null) {
      filterClauses.push("(s.rel_path = ? OR s.rel_path LIKE ? ESCAPE '\\')");
      filterParams.push(cleanPrefix, `${escapeSqlLike(cleanPrefix)}/%`);
    }
    const filterSql = filterClauses.length > 0 ? ` AND ${filterClauses.join(" AND ")}` : "";
    const trimmedQuery = input.query.trim();
    const collectLimit = limit + 25;

    const results: Array<CodeIndexSymbol> = [];
    const seenKeys = new Set<string>();
    const pushIfAllowed = (row: SqliteSymbolRow): boolean => {
      if (disableIgnore !== true && activePolicy.isPathExcludedSync(row.rel_path)) {
        return true;
      }
      const key = `${row.rel_path}\0${row.name}\0${row.kind}\0${row.start_line}\0${row.start_column}`;
      if (seenKeys.has(key)) return true;
      seenKeys.add(key);
      if (results.length >= limit) {
        return false;
      }
      results.push(mapSymbolRow(row));
      return true;
    };

    let hasMore = false;
    if (trimmedQuery.length === 0) {
      const rows = state.db
        .prepare(
          `SELECT s.rel_path, s.language, s.name, s.kind, s.start_line, s.end_line, s.start_column, s.end_column, s.signature, s.container_name
           FROM symbols s WHERE 1=1${filterSql} ORDER BY s.rel_path, s.start_line LIMIT ?`,
        )
        .all(...filterParams, collectLimit) as unknown as Array<SqliteSymbolRow>;
      for (const row of rows) {
        if (!pushIfAllowed(row)) {
          hasMore = true;
          break;
        }
      }
    } else {
      const qLower = trimmedQuery.toLowerCase();
      const prefixRows = state.db
        .prepare(
          `SELECT s.rel_path, s.language, s.name, s.kind, s.start_line, s.end_line, s.start_column, s.end_column, s.signature, s.container_name
           FROM symbols s
           WHERE s.name_lower >= ? AND s.name_lower < ?${filterSql}
           ORDER BY CASE WHEN s.name_lower = ? THEN 0 ELSE 1 END, LENGTH(s.name_lower), s.rel_path, s.start_line
           LIMIT ?`,
        )
        .all(
          qLower,
          `${qLower}\uffff`,
          ...filterParams,
          qLower,
          collectLimit,
        ) as unknown as Array<SqliteSymbolRow>;
      for (const row of prefixRows) {
        if (!pushIfAllowed(row)) {
          hasMore = true;
          break;
        }
      }

      if (!hasMore && results.length < limit) {
        const ftsExpr = buildFtsMatchExpression(trimmedQuery);
        if (ftsExpr !== null) {
          const ftsRows = state.db
            .prepare(
              `SELECT s.rel_path, s.language, s.name, s.kind, s.start_line, s.end_line, s.start_column, s.end_column, s.signature, s.container_name
               FROM symbols_fts f
               JOIN symbols s ON s.id = f.rowid
               WHERE symbols_fts MATCH ?${filterSql}
               LIMIT ?`,
            )
            .all(ftsExpr, ...filterParams, collectLimit) as unknown as Array<SqliteSymbolRow>;
          for (const row of ftsRows) {
            if (!pushIfAllowed(row)) {
              hasMore = true;
              break;
            }
          }
        }
      }

      if (!hasMore && results.length < limit) {
        const likeRows = state.db
          .prepare(
            `SELECT s.rel_path, s.language, s.name, s.kind, s.start_line, s.end_line, s.start_column, s.end_column, s.signature, s.container_name
             FROM symbols s
             WHERE s.name_lower LIKE ? ESCAPE '\\'${filterSql}
             LIMIT ?`,
          )
          .all(
            `%${escapeSqlLike(qLower)}%`,
            ...filterParams,
            collectLimit,
          ) as unknown as Array<SqliteSymbolRow>;
        for (const row of likeRows) {
          if (!pushIfAllowed(row)) {
            hasMore = true;
            break;
          }
        }
      }
    }

    return {
      symbols: results,
      truncated: hasMore,
      elapsedMs: roundMs(performance.now() - started),
    };
  };

  const getFileSymbols: LocalCodeIndexServiceShape["getFileSymbols"] = async (input) => {
    const started = performance.now();
    const realRoot = await resolveRoot(input.cwd);
    const relativePath = normalizeWorkspaceRelativePath(input.relativePath);
    if (relativePath === null) {
      throw new CodeIndexError({
        code: "INVALID_RELATIVE_PATH",
        detail: `Rejected invalid relative path '${input.relativePath}'.`,
        httpStatus: 400,
      });
    }
    const language = detectCodeIndexLanguage(relativePath);
    const state = workspaces.get(realRoot);
    const policy = state
      ? refreshIgnorePolicyIfChanged(state).policy
      : loadWorkspaceIgnorePolicy(realRoot, { disableIgnoreFilterGuard: disableIgnore });
    const gitIgnored = await filterGitIgnoredBatch(realRoot, [relativePath], executor, {
      disableIgnoreFilterGuard: disableIgnore,
    });
    if (
      language === null ||
      (disableIgnore !== true &&
        (policy.isPathExcludedSync(relativePath) || gitIgnored.has(relativePath))) ||
      !isSafeConfinedFile(realRoot, relativePath, options.pathService)
    ) {
      return {
        relativePath,
        language: null,
        symbols: [],
        elapsedMs: roundMs(performance.now() - started),
      };
    }

    const fullPath = NodePath.join(realRoot, ...relativePath.split("/"));
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(fullPath);
    } catch {
      return {
        relativePath,
        language: null,
        symbols: [],
        elapsedMs: roundMs(performance.now() - started),
      };
    }

    if (state) {
      const cachedFile = state.db
        .prepare("SELECT size_bytes, mtime_ms FROM indexed_files WHERE rel_path = ?")
        .get(relativePath) as
        | { readonly size_bytes?: number; readonly mtime_ms?: number }
        | undefined;
      if (
        cachedFile &&
        cachedFile.size_bytes === stat.size &&
        cachedFile.mtime_ms === Math.trunc(stat.mtimeMs)
      ) {
        const rows = state.db
          .prepare(
            "SELECT rel_path, language, name, kind, start_line, end_line, start_column, end_column, signature, container_name FROM symbols WHERE rel_path = ? ORDER BY start_line, start_column",
          )
          .all(relativePath) as unknown as Array<SqliteSymbolRow>;
        return {
          relativePath,
          language,
          symbols: rows.map(mapSymbolRow),
          elapsedMs: roundMs(performance.now() - started),
        };
      }
    }

    const parsed = await extractor.extractBatchFromWorkspace({
      realRoot,
      entries: [{ relativePath, language }],
    });
    return {
      relativePath,
      language,
      symbols: parsed[0]?.symbols ?? [],
      elapsedMs: roundMs(performance.now() - started),
    };
  };

  const retrieveContext: LocalCodeIndexServiceShape["retrieveContext"] = async (input) => {
    const started = performance.now();
    const realRoot = await resolveRoot(input.cwd);
    const state = getOrOpenWorkspace(realRoot);
    if (state.lastFullBuildMs === null && state.candidateFileCount === 0) {
      await buildIndex({ cwd: realRoot });
    } else {
      refreshIgnorePolicyIfChanged(state);
    }

    let budgetTokensLimit: number;
    if (
      typeof input.contextTokensBudget === "number" &&
      Number.isFinite(input.contextTokensBudget)
    ) {
      budgetTokensLimit = Math.max(100, Math.min(8_000, Math.floor(input.contextTokensBudget)));
    } else {
      const route = input.routeId ? registry.get(input.routeId) : undefined;
      const routeContext = route?.probe.context_tokens ?? 8_192;
      budgetTokensLimit = Math.min(2_000, Math.max(400, Math.floor(routeContext * 0.12)));
    }
    const maxChunks = Math.max(
      1,
      Math.min(MAX_CONTEXT_CHUNKS, Math.floor(input.maxChunks ?? DEFAULT_CONTEXT_CHUNKS)),
    );

    const chunks: Array<CodeIndexContextChunk> = [];
    const seenRanges = new Set<string>();
    let budgetTokensUsed = 0;

    const addCandidateChunk = (candidate: {
      readonly relativePath: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly symbolName: string | null;
      readonly symbolKind: CodeIndexSymbolKind | null;
      readonly reason: CodeIndexContextChunk["reason"];
    }) => {
      if (chunks.length >= maxChunks || budgetTokensUsed >= budgetTokensLimit) return;
      if (disableIgnore !== true && state.policy.isPathExcludedSync(candidate.relativePath)) return;
      const rangeKey = `${candidate.relativePath}:${Math.floor(candidate.startLine / 10)}`;
      if (seenRanges.has(rangeKey)) return;

      const win = readBoundedSnippetWindow({
        realRoot,
        relativePath: candidate.relativePath,
        startLine: candidate.startLine,
        endLine: candidate.endLine,
        ...(options.pathService !== undefined ? { pathService: options.pathService } : {}),
      });
      if (!win || win.snippet.trim().length === 0) return;

      const header = candidate.symbolName
        ? `// [${candidate.relativePath}:${win.startLine}-${win.endLine}] ${candidate.symbolKind ?? "symbol"} ${candidate.symbolName}`
        : `// [${candidate.relativePath}:${win.startLine}-${win.endLine}]`;
      const estimatedTokens = Math.max(1, Math.ceil((header.length + 1 + win.snippet.length) / 4));
      if (budgetTokensUsed + estimatedTokens > budgetTokensLimit && chunks.length > 0) return;

      seenRanges.add(rangeKey);
      budgetTokensUsed += estimatedTokens;
      chunks.push({
        relativePath: candidate.relativePath,
        startLine: win.startLine,
        endLine: win.endLine,
        symbolName: candidate.symbolName,
        symbolKind: candidate.symbolKind,
        snippet: win.snippet,
        estimatedTokens,
        reason: candidate.reason,
      });
    };

    const keywords = extractQueryKeywords(input.query);
    for (const kw of keywords.slice(0, 4)) {
      if (chunks.length >= maxChunks || budgetTokensUsed >= budgetTokensLimit) break;
      const symRes = await searchSymbols({ cwd: realRoot, query: kw, limit: 4 });
      for (const sym of symRes.symbols) {
        addCandidateChunk({
          relativePath: sym.relativePath,
          startLine: sym.startLine,
          endLine: sym.endLine,
          symbolName: sym.name,
          symbolKind: sym.kind,
          reason: "symbol_match",
        });
      }
    }

    if (input.activeFilePath) {
      const normalizedActive = normalizeWorkspaceRelativePath(input.activeFilePath);
      if (normalizedActive !== null) {
        const activeSyms = await getFileSymbols({ cwd: realRoot, relativePath: normalizedActive });
        for (const sym of activeSyms.symbols.slice(0, 2)) {
          addCandidateChunk({
            relativePath: sym.relativePath,
            startLine: sym.startLine,
            endLine: sym.endLine,
            symbolName: sym.name,
            symbolKind: sym.kind,
            reason: "active_file_symbol",
          });
        }
      }
    }

    if (chunks.length < maxChunks && budgetTokensUsed < budgetTokensLimit) {
      const searchNeedle = keywords[0] ?? input.query.trim().slice(0, 80);
      if (searchNeedle.length >= 2) {
        try {
          const textRes = await searchText({ cwd: realRoot, query: searchNeedle, limit: 6 });
          for (const m of textRes.matches) {
            addCandidateChunk({
              relativePath: m.relativePath,
              startLine: Math.max(1, m.lineNumber - 2),
              endLine: m.lineNumber + 8,
              symbolName: null,
              symbolKind: null,
              reason: "text_match",
            });
          }
        } catch {
          // Ignore text search fallback errors (for instance when rg regex fails).
        }
      }
    }

    const formattedPromptBlock =
      chunks.length === 0
        ? ""
        : [
            "[Local Code Index Context | embeddings=deferred_adr_006]",
            ...chunks.map((chunk) => {
              const label = chunk.symbolName
                ? `// [${chunk.relativePath}:${chunk.startLine}-${chunk.endLine}] ${chunk.symbolKind ?? "symbol"} ${chunk.symbolName}`
                : `// [${chunk.relativePath}:${chunk.startLine}-${chunk.endLine}]`;
              return `${label}\n${chunk.snippet}`;
            }),
          ].join("\n\n");

    return {
      cwd: realRoot,
      chunks,
      formattedPromptBlock,
      budgetTokensUsed,
      budgetTokensLimit,
      elapsedMs: roundMs(performance.now() - started),
      embeddingsStatus: "deferred_adr_006",
    };
  };

  const loadOrGetCachedGraph = (
    state: WorkspaceIndexState,
    activePolicy: WorkspaceIgnorePolicy,
  ): ResolvedDependencyGraph => {
    if (
      state.cachedGraph !== undefined &&
      state.cachedGraph.policyMtimeSignature === state.policyMtimeSignature
    ) {
      return state.cachedGraph.graph;
    }

    const fileRows = state.db
      .prepare("SELECT rel_path, language FROM indexed_files")
      .all() as Array<{ readonly rel_path: string; readonly language: CodeIndexLanguage | null }>;
    const allowedPaths = new Set<string>();
    const files: Array<IndexedFileRecord> = [];
    for (const row of fileRows) {
      if (disableIgnore !== true && activePolicy.isPathExcludedSync(row.rel_path)) continue;
      allowedPaths.add(row.rel_path);
      files.push({
        relativePath: row.rel_path,
        language: row.language,
      });
    }

    const symNameRows = state.db.prepare("SELECT rel_path, name FROM symbols").all() as Array<{
      readonly rel_path: string;
      readonly name: string;
    }>;
    const symbolNames: Array<IndexedSymbolNameRecord> = [];
    for (const row of symNameRows) {
      if (!allowedPaths.has(row.rel_path)) continue;
      symbolNames.push({ relativePath: row.rel_path, name: row.name });
    }

    const edgeRows = state.db
      .prepare("SELECT source_path, target_spec, edge_kind FROM file_edges")
      .all() as Array<{
      readonly source_path: string;
      readonly target_spec: string;
      readonly edge_kind: string;
    }>;
    const edges: Array<IndexedEdgeRecord> = [];
    for (const row of edgeRows) {
      if (!allowedPaths.has(row.source_path)) continue;
      if (row.edge_kind !== "import" && row.edge_kind !== "ref") continue;
      edges.push({
        sourcePath: row.source_path,
        targetSpec: row.target_spec,
        edgeKind: row.edge_kind,
      });
    }

    const graph = buildResolvedDependencyGraph(files, symbolNames, edges);
    state.cachedGraph = {
      policyMtimeSignature: state.policyMtimeSignature,
      graph,
    };
    return graph;
  };

  const loadSymbolsForPaths = (
    state: WorkspaceIndexState,
    paths: ReadonlyArray<string>,
  ): ReadonlyMap<string, ReadonlyArray<CodeIndexSymbol>> => {
    const out = new Map<string, Array<CodeIndexSymbol>>();
    if (paths.length === 0) return out;
    const placeholders = paths.map(() => "?").join(", ");
    const rows = state.db
      .prepare(
        `SELECT rel_path, language, name, kind, start_line, end_line, start_column, end_column, signature, container_name FROM symbols WHERE rel_path IN (${placeholders})`,
      )
      .all(...paths) as unknown as Array<SqliteSymbolRow>;
    for (const row of rows) {
      let list = out.get(row.rel_path);
      if (!list) {
        list = [];
        out.set(row.rel_path, list);
      }
      list.push(mapSymbolRow(row));
    }
    return out;
  };

  const getRepoMap: LocalCodeIndexServiceShape["getRepoMap"] = async (input) => {
    const realRoot = await resolveRoot(input?.cwd);
    if (
      !workspaces.has(realRoot) &&
      !NodeFS.existsSync(workspaceStoragePath(storageRoot, realRoot))
    ) {
      return {
        rootPath: realRoot,
        totalFilesIndexed: 0,
        totalEdges: 0,
        rankedFiles: [],
        renderedMap: "",
        elapsedMs: 0,
      };
    }
    const state = getOrOpenWorkspace(realRoot);
    const activePolicy = refreshIgnorePolicyIfChanged(state).policy;
    const graph = loadOrGetCachedGraph(state, activePolicy);
    return computeRepoMapFromGraph({
      rootPath: realRoot,
      graph,
      loadSymbolsForPaths: (selectedPaths) => loadSymbolsForPaths(state, selectedPaths),
      query: input?.query,
      focusPaths: input?.focusPaths,
      maxFiles: input?.maxFiles,
      maxSymbolsPerFile: input?.maxSymbolsPerFile,
      maxChars: input?.maxChars,
    });
  };

  const analyzeImpact: LocalCodeIndexServiceShape["analyzeImpact"] = async (input) => {
    const realRoot = await resolveRoot(input.cwd);
    const normalizedTarget =
      input.targetPath !== undefined ? normalizeWorkspaceRelativePath(input.targetPath) : null;
    if (input.targetPath !== undefined && normalizedTarget === null) {
      throw new CodeIndexError({
        code: "INVALID_RELATIVE_PATH",
        detail: `Rejected invalid relative path '${input.targetPath}'.`,
        httpStatus: 400,
      });
    }
    const trimmedSymbol = input.symbolName?.trim() || null;
    if (normalizedTarget === null && trimmedSymbol === null) {
      throw new CodeIndexError({
        code: "INVALID_IMPACT_QUERY",
        detail: "Impact analysis requires targetPath and/or symbolName.",
        httpStatus: 400,
      });
    }
    if (
      !workspaces.has(realRoot) &&
      !NodeFS.existsSync(workspaceStoragePath(storageRoot, realRoot))
    ) {
      return {
        rootPath: realRoot,
        targetPath: normalizedTarget,
        symbolName: trimmedSymbol,
        definitions: [],
        impactedFiles: [],
        elapsedMs: 0,
      };
    }
    const state = getOrOpenWorkspace(realRoot);
    const activePolicy = refreshIgnorePolicyIfChanged(state).policy;
    const graph = loadOrGetCachedGraph(state, activePolicy);

    const defRows: Array<SqliteSymbolRow> = [];
    if (trimmedSymbol !== null) {
      const symLower = trimmedSymbol.toLowerCase();
      const sql =
        normalizedTarget !== null
          ? "SELECT rel_path, language, name, kind, start_line, end_line, start_column, end_column, signature, container_name FROM symbols WHERE rel_path = ? AND name_lower = ? ORDER BY start_line ASC LIMIT 50"
          : "SELECT rel_path, language, name, kind, start_line, end_line, start_column, end_column, signature, container_name FROM symbols WHERE name_lower = ? ORDER BY rel_path ASC, start_line ASC LIMIT 50";
      const rows = (normalizedTarget !== null
        ? state.db.prepare(sql).all(normalizedTarget, symLower)
        : state.db.prepare(sql).all(symLower)) as unknown as Array<SqliteSymbolRow>;
      defRows.push(...rows);
    } else if (normalizedTarget !== null && graph.indexedPaths.has(normalizedTarget)) {
      const rows = state.db
        .prepare(
          "SELECT rel_path, language, name, kind, start_line, end_line, start_column, end_column, signature, container_name FROM symbols WHERE rel_path = ? ORDER BY start_line ASC LIMIT 25",
        )
        .all(normalizedTarget) as unknown as Array<SqliteSymbolRow>;
      defRows.push(...rows);
    }

    const definitions = defRows
      .filter((row) => disableIgnore === true || !activePolicy.isPathExcludedSync(row.rel_path))
      .map(mapSymbolRow);

    return computeImpactGraphFromGraph({
      rootPath: realRoot,
      graph,
      definitions,
      targetPath: normalizedTarget ?? undefined,
      symbolName: trimmedSymbol ?? undefined,
      maxDepth: input.maxDepth,
      limit: input.limit,
    });
  };

  const watchNextUpdate: LocalCodeIndexServiceShape["watchNextUpdate"] = async (cwd) => {
    const realRoot = await resolveRoot(cwd);
    const state = getOrOpenWorkspace(realRoot);
    ensureWatcherStarted(state);
    return () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          state.watcherWaiters.delete(onDone);
          reject(new Error(`Timed out waiting for code index watcher update on '${realRoot}'.`));
        }, WATCHER_WAIT_TIMEOUT_MS);
        const onDone = () => {
          clearTimeout(timer);
          resolve();
        };
        state.watcherWaiters.add(onDone);
      });
  };

  const dispose: LocalCodeIndexServiceShape["dispose"] = async () => {
    disposed = true;
    for (const state of workspaces.values()) {
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      if (state.watcher !== null) {
        state.watcher.close();
        state.watcher = null;
      }
      notifyWatcherWaiters(state);
      await state.writeQueue.catch(() => undefined);
      try {
        state.db.close();
      } catch {
        // Ignore duplicate close during teardown.
      }
    }
    workspaces.clear();
    await extractor.dispose();
  };

  return {
    getStatus,
    hasBuiltIndex,
    buildIndex,
    updatePaths,
    searchText,
    searchSymbols,
    getFileSymbols,
    retrieveContext,
    getRepoMap,
    analyzeImpact,
    watchNextUpdate,
    dispose,
  };
}

export const layer = Layer.effect(
  LocalCodeIndexService,
  Effect.gen(function* () {
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const knownWorkspacesOpt = yield* Effect.serviceOption(KnownWorkspaces);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    const homeOpt = yield* Effect.serviceOption(HostProcess.HomeDirectory);
    const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const services = yield* Effect.context<never>();
    const runWithContext = Effect.runPromiseWith(services);

    const configuredCwd = Option.isSome(serverConfigOpt) ? serverConfigOpt.value.cwd : undefined;
    const realHomeDir =
      Option.isSome(homeOpt) && !isNetworkPath(homeOpt.value) && NodeFS.existsSync(homeOpt.value)
        ? NodeFS.realpathSync(homeOpt.value)
        : undefined;
    const realServerCwd =
      configuredCwd && !isNetworkPath(configuredCwd) && NodeFS.existsSync(configuredCwd)
        ? NodeFS.realpathSync(configuredCwd)
        : undefined;
    const canUseServerCwdFallback =
      Option.isSome(serverConfigOpt) &&
      Option.isSome(pathOpt) &&
      serverConfigOpt.value.mode !== "desktop" &&
      realServerCwd !== undefined &&
      !isFilesystemRoot(realServerCwd, pathOpt.value) &&
      realServerCwd !== realHomeDir;

    const assertAllowedWorkspace = async (realRoot: string): Promise<boolean> => {
      if (isNetworkPath(realRoot)) return false;
      if (Option.isSome(knownWorkspacesOpt)) {
        const containsEffect = Option.isSome(homeOpt)
          ? knownWorkspacesOpt.value
              .contains(realRoot)
              .pipe(Effect.provideService(HostProcess.HomeDirectory, homeOpt.value))
          : knownWorkspacesOpt.value.contains(realRoot).pipe(Effect.orElseSucceed(() => false));
        const known = await runWithContext(containsEffect).catch(() => false);
        if (known) return true;
      }
      if (canUseServerCwdFallback && realServerCwd && Option.isSome(pathOpt)) {
        return isWithinRoot(pathOpt.value, realRoot, realServerCwd);
      }
      return false;
    };

    const storageRoot = Option.isSome(serverConfigOpt)
      ? NodePath.join(serverConfigOpt.value.stateDir, "code-index")
      : NodePath.join(NodeOS.tmpdir(), "zain-code-index");
    const service = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createLocalCodeIndexService({
          storageRoot,
          ...(canUseServerCwdFallback && realServerCwd !== undefined
            ? { defaultCwd: realServerCwd }
            : {}),
          ...(Option.isSome(pathOpt) ? { pathService: pathOpt.value } : {}),
          processExecutor: makeCodeIndexProcessExecutor(
            Option.isSome(spawnerOpt) ? spawnerOpt.value : undefined,
          ),
          assertAllowedWorkspace,
        }),
      ),
      (created) => Effect.promise(() => created.dispose()).pipe(Effect.orDie),
    );

    return LocalCodeIndexService.of(service);
  }),
);

export function layerFromOptions(
  options: LocalCodeIndexOptions,
): Layer.Layer<LocalCodeIndexService> {
  return Layer.effect(
    LocalCodeIndexService,
    Effect.acquireRelease(
      Effect.sync(() => LocalCodeIndexService.of(createLocalCodeIndexService(options))),
      (service) => Effect.promise(() => service.dispose()).pipe(Effect.orDie),
    ),
  );
}
