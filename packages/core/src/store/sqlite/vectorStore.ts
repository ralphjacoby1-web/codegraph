/**
 * `VectorStore` on SQLite (phase 11): chunks, their keyword index (FTS5) and their vectors.
 *
 * It is a SEPARATE file from the index (`<index>.semantic.db`, see `semanticDbPath`), for two reasons:
 * - the index is rewritten with a shadow copy on every `codegraph index`; copying 100+ MB of vectors
 *   each time would make indexing slow for no reason;
 * - the index's schema version recreates the database when it changes: vectors that cost money to
 *   compute should not be thrown away because a table of the index changed.
 *
 * Vectors are blobs of Float32 (unit length) and the search is brute force in memory (`fusion.ts`).
 * `node-sqlite3-wasm` cannot load extensions (sqlite-vec), and at this size none is needed.
 *
 * Tables:
 * - `semantic_snapshots`: one per index snapshot that was embedded, identified by the fingerprint of
 *   its files (path + content hash) and the chunker/embed versions.
 * - `chunks`: the chunks of each snapshot (location, definition, hash of the text). No text: code is
 *   read from disk when shown, like every other tool.
 * - `chunk_fts`: FTS5 table with the text for BM25 (Porter stemmer, Unicode tokenizer).
 * - `embeddings`: the vector CACHE, by (hash of the text, model). Shared by every snapshot: a chunk
 *   whose text did not change is never embedded again, whatever commit or path it is in.
 *
 * Writes are small transactions (the snapshot's chunks, then one per batch of vectors), so a crash
 * loses at most the batch in progress, and the next run resumes. Like the index, the database is
 * derived data; if it is ever found damaged it is moved aside (not deleted) and rebuilt.
 */
import fs from "node:fs";
import { CHUNKER_VERSION, EMBED_VERSION } from "../../semantic/chunks.ts";
import { normalize } from "../../semantic/fusion.ts";
import { keywordBody } from "../../semantic/keywords.ts";
import type {
  ChunkKind,
  ModelCoverage,
  SemanticSnapshotInfo,
  SemanticSnapshotWrite,
  StoredChunk,
  VectorMatrix,
  VectorStore,
} from "../../semantic/types.ts";
import { isCorruptionError, openDatabase, type SqlDriver, type SqlRow } from "./driver.ts";

/** Bump when the tables change; older semantic databases are dropped and recreated (derived data). */
export const SEMANTIC_SCHEMA_VERSION = "1";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS semantic_snapshots (
  id              INTEGER PRIMARY KEY,
  repo_id         TEXT NOT NULL,
  commit_sha      TEXT NOT NULL,
  fingerprint     TEXT NOT NULL,
  chunker_version TEXT NOT NULL,
  embed_version   TEXT NOT NULL,
  chunk_count     INTEGER NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (repo_id, fingerprint, chunker_version, embed_version)
);

CREATE TABLE IF NOT EXISTS chunks (
  snapshot_id INTEGER NOT NULL,
  chunk_id    INTEGER NOT NULL,
  path        TEXT NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  symbol_id   TEXT,
  name        TEXT,
  kind        TEXT NOT NULL,
  part        INTEGER NOT NULL,
  parts       INTEGER NOT NULL,
  text_hash   TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, chunk_id)
);
CREATE INDEX IF NOT EXISTS chunks_hash ON chunks (text_hash);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  body, snapshot_id UNINDEXED, chunk_id UNINDEXED, tokenize = 'porter unicode61'
);

CREATE TABLE IF NOT EXISTS embeddings (
  text_hash  TEXT NOT NULL,
  model      TEXT NOT NULL,
  dims       INTEGER NOT NULL,
  vector     BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (text_hash, model)
);
`;

/** The semantic database next to an index database: "x.db" → "x.semantic.db". */
export function semanticDbPath(indexDbPath: string): string {
  return indexDbPath.replace(/\.db$/, "") + ".semantic.db";
}

/** Opens (or, for writing, creates) the semantic database. */
export function openSqliteVectorStore(file: string, mode: "read" | "write"): SqliteVectorStore {
  if (mode === "read" && !fs.existsSync(file)) throw new Error(`no existe ${file}`);
  let db: SqlDriver;
  try {
    db = open(file);
    prepare(db, mode);
  } catch (err) {
    if (mode === "write" && isCorruptionError(err)) {
      // Never delete: vectors may have cost money. Move it aside and start a new one.
      fs.renameSync(file, `${file}.damaged-${Date.now()}`);
      db = open(file);
      prepare(db, mode);
    } else {
      throw err;
    }
  }
  return new SqliteVectorStore(file, db);
}

function open(file: string): SqlDriver {
  const db = openDatabase(file);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function prepare(db: SqlDriver, mode: "read" | "write"): void {
  const hasMeta = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'") !== null;
  const version = hasMeta ? db.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value : undefined;
  if (version === SEMANTIC_SCHEMA_VERSION) return;
  if (mode === "read") throw new Error(`el índice semántico tiene un formato viejo (schema ${String(version ?? "?")}, hace falta ${SEMANTIC_SCHEMA_VERSION})`);
  db.exec("DROP TABLE IF EXISTS chunk_fts; DROP TABLE IF EXISTS embeddings; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS semantic_snapshots; DROP TABLE IF EXISTS meta;");
  db.exec(SCHEMA_SQL);
  db.run("INSERT INTO meta (key, value) VALUES ('schema_version', ?)", [SEMANTIC_SCHEMA_VERSION]);
}

function snapshotInfo(row: SqlRow): SemanticSnapshotInfo {
  return {
    snapshotId: Number(row.id),
    repoId: String(row.repo_id),
    commit: String(row.commit_sha),
    fingerprint: String(row.fingerprint),
    chunkerVersion: String(row.chunker_version),
    embedVersion: String(row.embed_version),
    chunkCount: Number(row.chunk_count),
    createdAt: String(row.created_at),
  };
}

/** Float32Array → bytes for a BLOB (a copy, little-endian like every machine Node runs on). */
function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
}

export class SqliteVectorStore implements VectorStore {
  constructor(
    readonly file: string,
    private db: SqlDriver,
  ) {}

  async findSnapshot(repoId: string, fingerprint: string): Promise<SemanticSnapshotInfo | null> {
    const row = this.db.get(
      "SELECT * FROM semantic_snapshots WHERE repo_id = ? AND fingerprint = ? AND chunker_version = ? AND embed_version = ?",
      [repoId, fingerprint, CHUNKER_VERSION, EMBED_VERSION],
    );
    return row ? snapshotInfo(row) : null;
  }

  async latestSnapshot(repoId: string): Promise<SemanticSnapshotInfo | null> {
    const row = this.db.get("SELECT * FROM semantic_snapshots WHERE repo_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", [repoId]);
    return row ? snapshotInfo(row) : null;
  }

  async writeSnapshot(w: SemanticSnapshotWrite): Promise<SemanticSnapshotInfo> {
    const db = this.db;
    db.exec("BEGIN");
    try {
      const existing = await this.findSnapshot(w.repoId, w.fingerprint);
      if (existing) this.deleteSnapshot(existing.snapshotId);
      db.run(
        "INSERT INTO semantic_snapshots (repo_id, commit_sha, fingerprint, chunker_version, embed_version, chunk_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [w.repoId, w.commit, w.fingerprint, CHUNKER_VERSION, EMBED_VERSION, w.chunks.length, new Date().toISOString()],
      );
      const snapshotId = Number(db.get("SELECT last_insert_rowid() AS id")?.id);
      const insertChunk = db.prepare(
        "INSERT INTO chunks (snapshot_id, chunk_id, path, start_line, end_line, symbol_id, name, kind, part, parts, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = db.prepare("INSERT INTO chunk_fts (body, snapshot_id, chunk_id) VALUES (?, ?, ?)");
      try {
        w.chunks.forEach((c, chunkId) => {
          insertChunk.run([snapshotId, chunkId, c.path, c.startLine, c.endLine, c.symbolId, c.name, c.kind, c.part, c.parts, c.hash]);
          insertFts.run([keywordBody(c.text), snapshotId, chunkId]);
        });
      } finally {
        insertChunk.finalize();
        insertFts.finalize();
      }
      // Retention: keep the newest `keepSnapshots` of this repo.
      const old = db.all("SELECT id FROM semantic_snapshots WHERE repo_id = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?", [w.repoId, w.keepSnapshots]);
      for (const row of old) this.deleteSnapshot(Number(row.id));
      db.exec("COMMIT");
      return (await this.findSnapshot(w.repoId, w.fingerprint)) as SemanticSnapshotInfo;
    } catch (err) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw err;
    }
  }

  private deleteSnapshot(snapshotId: number): void {
    this.db.run("DELETE FROM chunk_fts WHERE snapshot_id = ?", [snapshotId]);
    this.db.run("DELETE FROM chunks WHERE snapshot_id = ?", [snapshotId]);
    this.db.run("DELETE FROM semantic_snapshots WHERE id = ?", [snapshotId]);
  }

  async embeddedHashes(model: string, hashes: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    const statement = this.db.prepare("SELECT 1 AS ok FROM embeddings WHERE text_hash = ? AND model = ?");
    try {
      for (const hash of hashes) if (statement.get([hash, model])) found.add(hash);
    } finally {
      statement.finalize();
    }
    return found;
  }

  async putEmbeddings(model: string, entries: readonly { hash: string; vector: Float32Array }[]): Promise<void> {
    const db = this.db;
    const now = new Date().toISOString();
    db.exec("BEGIN");
    const insert = db.prepare("INSERT OR REPLACE INTO embeddings (text_hash, model, dims, vector, created_at) VALUES (?, ?, ?, ?, ?)");
    try {
      for (const { hash, vector } of entries) insert.run([hash, model, vector.length, toBlob(normalize(Float32Array.from(vector))), now]);
      db.exec("COMMIT");
    } catch (err) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw err;
    } finally {
      insert.finalize();
    }
  }

  async chunks(snapshotId: number): Promise<StoredChunk[]> {
    return this.db.all("SELECT * FROM chunks WHERE snapshot_id = ? ORDER BY chunk_id", [snapshotId]).map((r) => ({
      chunkId: Number(r.chunk_id),
      path: String(r.path),
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      symbolId: r.symbol_id === null ? null : String(r.symbol_id),
      name: r.name === null ? null : String(r.name),
      kind: String(r.kind) as ChunkKind,
      part: Number(r.part),
      parts: Number(r.parts),
      hash: String(r.text_hash),
    }));
  }

  async coverage(snapshotId: number): Promise<ModelCoverage[]> {
    const total = Number(this.db.get("SELECT COUNT(*) AS n FROM chunks WHERE snapshot_id = ?", [snapshotId])?.n ?? 0);
    // DISTINCT chunks, not hashes: two chunks with the same text share one vector.
    return this.db
      .all(
        `SELECT e.model AS model, COUNT(*) AS embedded, MAX(e.dims) AS dims, MAX(e.created_at) AS last_at
         FROM chunks c JOIN embeddings e ON e.text_hash = c.text_hash
         WHERE c.snapshot_id = ? GROUP BY e.model ORDER BY last_at DESC`,
        [snapshotId],
      )
      .map((r) => ({ model: String(r.model), embedded: Number(r.embedded), total, dims: r.dims === null ? null : Number(r.dims), lastAt: r.last_at === null ? null : String(r.last_at) }));
  }

  async vectors(snapshotId: number, model: string): Promise<VectorMatrix> {
    const rows = this.db.all(
      "SELECT c.chunk_id AS chunk_id, e.dims AS dims, e.vector AS vector FROM chunks c JOIN embeddings e ON e.text_hash = c.text_hash AND e.model = ? WHERE c.snapshot_id = ? ORDER BY c.chunk_id",
      [model, snapshotId],
    );
    const dims = rows.length > 0 ? Number(rows[0]?.dims) : 0;
    const data = new Float32Array(rows.length * dims);
    const chunkIds = new Int32Array(rows.length);
    rows.forEach((r, i) => {
      const blob = r.vector as Uint8Array;
      chunkIds[i] = Number(r.chunk_id);
      data.set(new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)), i * dims);
    });
    return { model, dims, chunkIds, data };
  }

  async keywordSearch(snapshotId: number, match: string, limit: number): Promise<{ chunkId: number; score: number }[]> {
    return this.db
      .all("SELECT chunk_id, bm25(chunk_fts) AS score FROM chunk_fts WHERE chunk_fts MATCH ? AND snapshot_id = ? ORDER BY score LIMIT ?", [match, snapshotId, limit])
      .map((r) => ({ chunkId: Number(r.chunk_id), score: Number(r.score) }));
  }

  sizeBytes(): number {
    try {
      return fs.statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
