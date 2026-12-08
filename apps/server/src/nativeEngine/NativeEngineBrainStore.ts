// @effect-diagnostics nodeBuiltinImport:off globalDate:off - NativeEngineBrainStore uses node:sqlite FTS5 locally with secret redaction and strict (project_id, id) tenant isolation.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { redactSensitiveCredentials } from "@thehalfmoon/shared/observability";
import * as Schema from "effect/Schema";

const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeStringArrayJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

export interface BrainMemoryInput {
  readonly id: string;
  readonly projectId: string;
  readonly scope?: string | undefined;
  readonly category: string;
  readonly trust: string;
  readonly content: string;
  readonly tags: ReadonlyArray<string>;
  readonly searchText?: string | undefined;
  readonly source?: string | undefined;
  readonly createdAtMs?: number | undefined;
  readonly updatedAtMs?: number | undefined;
}

export interface BrainSearchHit {
  readonly id: string;
  readonly projectId: string;
  readonly scope: string;
  readonly category: string;
  readonly trust: string;
  readonly content: string;
  readonly tags: ReadonlyArray<string>;
  readonly source: string | null;
  readonly rank: number;
  readonly updatedAtMs: number;
}

export interface BrainSearchResult {
  readonly hits: ReadonlyArray<BrainSearchHit>;
  readonly elapsedMs: number;
  readonly sanitizedQuery: string | null;
}

const TOKEN_SCRUB_PATTERNS: ReadonlyArray<RegExp> = [
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/gi,
];

export function scrubSecretsForBrain(raw: string): string {
  let cleaned = redactSensitiveCredentials(raw);
  for (const pattern of TOKEN_SCRUB_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED]");
  }
  return cleaned;
}

/** Build a safe FTS5 MATCH query expression from untrusted user input. */
export function buildSafeFtsQuery(raw: string): string | null {
  const tokens = raw.match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (tokens.length === 0) return null;
  const limited = tokens.slice(0, 12);
  return limited.map((tok) => `"${tok}"`).join(" ");
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function nowMs(): number {
  return Date.now();
}

export class NativeEngineBrainStore {
  readonly #db: NodeSqlite.DatabaseSync;
  readonly #upsertStmt: NodeSqlite.StatementSync;
  readonly #checkMemoryExistsStmt: NodeSqlite.StatementSync;
  readonly #linkStmt: NodeSqlite.StatementSync;
  readonly #searchStmt: NodeSqlite.StatementSync;
  readonly #searchCatStmt: NodeSqlite.StatementSync;
  readonly #listRecentStmt: NodeSqlite.StatementSync;
  readonly #listRecentCatStmt: NodeSqlite.StatementSync;
  readonly #deleteStmt: NodeSqlite.StatementSync;

  private constructor(db: NodeSqlite.DatabaseSync) {
    this.#db = db;
    this.#upsertStmt = db.prepare(`
      INSERT INTO memories (
        id, project_id, scope, category, trust, content, tags_json, search_text,
        source, access_count, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(project_id, id) DO UPDATE SET
        scope = excluded.scope,
        category = excluded.category,
        trust = excluded.trust,
        content = excluded.content,
        tags_json = excluded.tags_json,
        search_text = excluded.search_text,
        source = excluded.source,
        updated_at_ms = excluded.updated_at_ms
    `);
    this.#checkMemoryExistsStmt = db.prepare(`
      SELECT 1 AS found FROM memories WHERE project_id = ? AND id = ? LIMIT 1
    `);
    this.#linkStmt = db.prepare(`
      INSERT OR REPLACE INTO memory_edges (project_id, from_id, to_id, kind, weight, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    this.#searchStmt = db.prepare(`
      SELECT m.id, m.project_id, m.scope, m.category, m.trust, m.content,
             m.tags_json, m.source, memories_fts.rank AS rank, m.updated_at_ms
      FROM memories_fts
      JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ? AND m.project_id = ?
      ORDER BY rank
      LIMIT ?
    `);
    this.#searchCatStmt = db.prepare(`
      SELECT m.id, m.project_id, m.scope, m.category, m.trust, m.content,
             m.tags_json, m.source, memories_fts.rank AS rank, m.updated_at_ms
      FROM memories_fts
      JOIN memories m ON m.rowid = memories_fts.rowid
      WHERE memories_fts MATCH ? AND m.project_id = ? AND m.category = ?
      ORDER BY rank
      LIMIT ?
    `);
    this.#listRecentStmt = db.prepare(`
      SELECT id, project_id, scope, category, trust, content, tags_json, source, 0.0 AS rank, updated_at_ms
      FROM memories
      WHERE project_id = ?
      ORDER BY updated_at_ms DESC, rowid DESC
      LIMIT ?
    `);
    this.#listRecentCatStmt = db.prepare(`
      SELECT id, project_id, scope, category, trust, content, tags_json, source, 0.0 AS rank, updated_at_ms
      FROM memories
      WHERE project_id = ? AND category = ?
      ORDER BY updated_at_ms DESC, rowid DESC
      LIMIT ?
    `);
    this.#deleteStmt = db.prepare(`
      DELETE FROM memories WHERE project_id = ? AND id = ?
    `);
  }

  static open(dbPath: string): NativeEngineBrainStore {
    const resolved = NodePath.resolve(dbPath);
    NodeFS.mkdirSync(NodePath.dirname(resolved), { recursive: true });
    const db = new NodeSqlite.DatabaseSync(resolved);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16384;
      PRAGMA mmap_size = 67108864;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS memories (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        category TEXT NOT NULL,
        trust TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        search_text TEXT NOT NULL,
        source TEXT,
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE(project_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_memories_project_updated
        ON memories(project_id, updated_at_ms DESC);

      CREATE INDEX IF NOT EXISTS idx_memories_project_category
        ON memories(project_id, category);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        content,
        tags_json,
        search_text,
        content = 'memories',
        content_rowid = 'rowid',
        tokenize = 'unicode61 tokenchars ''_'''
      );

      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, tags_json, search_text)
        VALUES (new.rowid, new.content, new.tags_json, new.search_text);
      END;

      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, tags_json, search_text)
        VALUES ('delete', old.rowid, old.content, old.tags_json, old.search_text);
      END;

      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, tags_json, search_text)
        VALUES ('delete', old.rowid, old.content, old.tags_json, old.search_text);
        INSERT INTO memories_fts(rowid, content, tags_json, search_text)
        VALUES (new.rowid, new.content, new.tags_json, new.search_text);
      END;

      CREATE TABLE IF NOT EXISTS memory_edges (
        project_id TEXT NOT NULL,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (project_id, from_id, to_id, kind),
        FOREIGN KEY (project_id, from_id) REFERENCES memories(project_id, id) ON DELETE CASCADE,
        FOREIGN KEY (project_id, to_id) REFERENCES memories(project_id, id) ON DELETE CASCADE
      );
    `);
    return new NativeEngineBrainStore(db);
  }

  #bindUpsert(entry: BrainMemoryInput): void {
    const id = entry.id.trim();
    const projectId = entry.projectId.trim();
    if (id.length === 0) {
      throw new Error("BrainMemoryInput.id must be non-empty");
    }
    if (projectId.length === 0) {
      throw new Error("BrainMemoryInput.projectId must be non-empty");
    }
    const cleanContent = scrubSecretsForBrain(entry.content);
    const cleanTags = entry.tags
      .map((t) => scrubSecretsForBrain(t).trim().toLowerCase())
      .filter(Boolean);
    const cleanSearch = scrubSecretsForBrain(
      entry.searchText ?? `${cleanContent} ${cleanTags.join(" ")}`.toLowerCase(),
    );
    const cleanSource = entry.source !== undefined ? scrubSecretsForBrain(entry.source) : null;
    const createdAt = entry.createdAtMs ?? nowMs();
    const updatedAt = entry.updatedAtMs ?? createdAt;

    this.#upsertStmt.run(
      id,
      projectId,
      entry.scope ?? "project",
      entry.category,
      entry.trust,
      cleanContent,
      encodeStringArrayJson(cleanTags),
      cleanSearch,
      cleanSource,
      createdAt,
      updatedAt,
    );
  }

  upsert(entry: BrainMemoryInput): void {
    this.#bindUpsert(entry);
  }

  upsertBatch(entries: ReadonlyArray<BrainMemoryInput>): void {
    this.#db.exec("BEGIN IMMEDIATE TRANSACTION");
    let committed = false;
    try {
      for (const entry of entries) {
        this.#bindUpsert(entry);
      }
      if (entries.length >= 1_000) {
        this.#db.exec("INSERT INTO memories_fts(memories_fts) VALUES('optimize')");
      }
      this.#db.exec("COMMIT");
      committed = true;
    } finally {
      if (!committed) {
        try {
          this.#db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure if transaction never opened.
        }
      }
    }
  }

  search(input: {
    readonly projectId: string;
    readonly query: string;
    readonly limit?: number | undefined;
    readonly category?: string | undefined;
  }): BrainSearchResult {
    const started = performance.now();
    const projectId = input.projectId.trim();
    if (projectId.length === 0) {
      return { hits: [], elapsedMs: performance.now() - started, sanitizedQuery: null };
    }
    const ftsQuery = buildSafeFtsQuery(input.query);
    if (ftsQuery === null) {
      return { hits: [], elapsedMs: performance.now() - started, sanitizedQuery: null };
    }

    const rawLimit =
      typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 20;
    const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));
    const category = input.category?.trim();

    const rows = (
      category && category.length > 0
        ? this.#searchCatStmt.all(ftsQuery, projectId, category, limit)
        : this.#searchStmt.all(ftsQuery, projectId, limit)
    ) as Array<{
      readonly id: string;
      readonly project_id: string;
      readonly scope: string;
      readonly category: string;
      readonly trust: string;
      readonly content: string;
      readonly tags_json: string;
      readonly source: string | null;
      readonly rank: number;
      readonly updated_at_ms: number;
    }>;

    const hits: BrainSearchHit[] = rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      scope: row.scope,
      category: row.category,
      trust: row.trust,
      content: row.content,
      tags: decodeStringArrayJson(row.tags_json),
      source: row.source,
      rank: Number(row.rank),
      updatedAtMs: Number(row.updated_at_ms),
    }));

    return {
      hits,
      elapsedMs: performance.now() - started,
      sanitizedQuery: ftsQuery,
    };
  }

  listRecent(input: {
    readonly projectId: string;
    readonly limit?: number | undefined;
    readonly category?: string | undefined;
  }): ReadonlyArray<BrainSearchHit> {
    const projectId = input.projectId.trim();
    if (projectId.length === 0) return [];
    const rawLimit =
      typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 20;
    const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));
    const category = input.category?.trim();

    const rows = (
      category && category.length > 0
        ? this.#listRecentCatStmt.all(projectId, category, limit)
        : this.#listRecentStmt.all(projectId, limit)
    ) as Array<{
      readonly id: string;
      readonly project_id: string;
      readonly scope: string;
      readonly category: string;
      readonly trust: string;
      readonly content: string;
      readonly tags_json: string;
      readonly source: string | null;
      readonly rank: number;
      readonly updated_at_ms: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      scope: row.scope,
      category: row.category,
      trust: row.trust,
      content: row.content,
      tags: decodeStringArrayJson(row.tags_json),
      source: row.source,
      rank: Number(row.rank),
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  deleteMemory(projectIdRaw: string, idRaw: string): boolean {
    const projectId = projectIdRaw.trim();
    const id = idRaw.trim();
    if (projectId.length === 0 || id.length === 0) {
      throw new Error("deleteMemory requires non-empty projectId and id");
    }
    const result = this.#deleteStmt.run(projectId, id);
    return Number(result.changes ?? 0) > 0;
  }

  link(
    projectIdRaw: string,
    fromId: string,
    toId: string,
    kind: string,
    weight: number = 1.0,
  ): void {
    const projectId = projectIdRaw.trim();
    if (projectId.length === 0) {
      throw new Error("Brain edge link requires non-empty projectId");
    }
    const fromOwned = this.#checkMemoryExistsStmt.get(projectId, fromId.trim());
    const toOwned = this.#checkMemoryExistsStmt.get(projectId, toId.trim());
    if (fromOwned === undefined || toOwned === undefined) {
      throw new Error(
        `Refused cross-tenant or missing Brain edge link (${fromId} -> ${toId}) in project "${projectId}"`,
      );
    }
    this.#linkStmt.run(projectId, fromId.trim(), toId.trim(), kind, weight, nowMs());
  }

  count(projectIdRaw: string): number {
    const projectId = projectIdRaw.trim();
    if (projectId.length === 0) {
      throw new Error("count requires non-empty projectId");
    }
    const row = this.#db
      .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE project_id = ?")
      .get(projectId) as { readonly cnt?: number };
    return Number(row?.cnt ?? 0);
  }

  rawCountMatchingSubstring(projectIdRaw: string, substring: string): number {
    const projectId = projectIdRaw.trim();
    if (projectId.length === 0) {
      throw new Error("rawCountMatchingSubstring requires non-empty projectId");
    }
    const likePattern = `%${escapeSqlLikePattern(substring)}%`;
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memories
         WHERE project_id = ?
           AND (content LIKE ? ESCAPE '\\'
             OR search_text LIKE ? ESCAPE '\\'
             OR tags_json LIKE ? ESCAPE '\\'
             OR COALESCE(source, '') LIKE ? ESCAPE '\\')`,
      )
      .get(projectId, likePattern, likePattern, likePattern, likePattern) as {
      readonly cnt?: number;
    };
    return Number(row?.cnt ?? 0);
  }

  close(): void {
    this.#db.close();
  }
}
