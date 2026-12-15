/**
 * `SymbolStore` implemented on SQLite (through `SqlDriver`).
 *
 * Crash safety of a snapshot write ("shadow copy"):
 * the database is copied to "<file>.tmp", the whole snapshot is written there in ONE transaction,
 * and only if everything succeeds the copy is renamed over the original (an atomic replace).
 * If the write fails — an error, a constraint violation, or the process being killed — the original
 * file was never touched, and the half-written copy is deleted on the next run. Connections reading
 * the database meanwhile keep the version they opened (see `replaceDatabaseFile`).
 *
 * Why not just rely on SQLite's rollback journal: with node-sqlite3-wasm the journal of a crashed
 * process is never replayed (its VFS reports our own lock as someone else's, so SQLite does not
 * consider the journal "hot"), and a big transaction that was already writing pages to the file
 * would leave it corrupt. The copy costs a few seconds on very large indexes; correctness is worth it.
 */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { RankEdge, RankGraphKind } from "../../rank/types.ts";
import type { ResolvedReference } from "../../refs/types.ts";
import type { CodeSymbol } from "../../symbols/types.ts";
import {
  IndexNotFoundError,
  type EncodedExtraction,
  type ExtractionKey,
  type GraphEdge,
  type IndexedFile,
  type IndexRunStats,
  type NameQuery,
  type SymbolSearch,
  type SymbolSearchResult,
  type RankScoreRow,
  type RankScoresQuery,
  type RankWrite,
  type SnapshotInfo,
  type SnapshotReader,
  type SnapshotState,
  type SnapshotWrite,
  type SymbolStore,
} from "../types.ts";
import { hasLiveOwner, openDatabase, recoverReplacedDatabase, removeDatabaseFiles, replaceDatabaseFile, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import {
  insertSql,
  REF_COLUMNS,
  refToRow,
  rowToFile,
  rowToRef,
  rowToRun,
  rowToSymbol,
  RUN_COLUMNS,
  runToRow,
  SYMBOL_COLUMNS,
  symbolToRow,
} from "./rows.ts";
import { ALL_TABLES, SCHEMA_SQL, SCHEMA_VERSION } from "./schema.ts";

/** How to open the database. */
export type SqliteStoreOptions = {
  /**
   * "write": create the file/tables if needed (the indexer).
   * "read": the file must already exist; never creates anything (queries).
   */
  mode: "read" | "write";
  /** For tests only: called after each table of a snapshot write is inserted (e.g. to simulate a crash). */
  testHooks?: { afterInsert?: (table: string) => void };
};

/**
 * Opens the index database at `file`.
 * In "read" mode a missing file or an outdated schema throws instead of creating an empty database.
 */
export function openSqliteStore(file: string, options: SqliteStoreOptions): SqliteSymbolStore {
  if (options.mode === "read" && !fs.existsSync(file)) {
    throw new Error(`no existe la base ${file}`);
  }
  if (options.mode === "write") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Leftover shadow copy of a write that crashed (unless another process is writing it right now).
    if (!hasLiveOwner(`${file}.tmp`)) removeDatabaseFiles(`${file}.tmp`);
    recoverReplacedDatabase(file);
  }
  const db = openMain(file, options.mode === "write" ? WRITER_BUSY_MS : READER_BUSY_MS);
  try {
    prepareSchema(db, options.mode);
  } catch (err) {
    db.close();
    throw err;
  }
  return new SqliteSymbolStore(file, db, options.testHooks ?? {});
}

/**
 * How long a statement waits for the database's lock before failing with "database is locked".
 * With node-sqlite3-wasm the lock is exclusive even between reads, so the indexer competes with
 * every query of an MCP server that has the index open. A reader waits little (someone is waiting
 * for the answer); the indexer waits a lot: under nonstop queries on a big index, 5 s were not enough.
 */
const READER_BUSY_MS = 5000;
const WRITER_BUSY_MS = 60_000;

function openMain(file: string, busyMs: number): SqlDriver {
  const db = openDatabase(file);
  db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyMs};`);
  return db;
}

/** Creates the tables, or recreates them if the stored schema version is different. */
function prepareSchema(db: SqlDriver, mode: "read" | "write"): void {
  const hasMeta = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'") !== null;
  const version = hasMeta ? db.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value : undefined;
  if (version === SCHEMA_VERSION) return;
  if (mode === "read") {
    throw new Error(`el índice tiene un formato viejo (schema ${String(version ?? "?")}, hace falta ${SCHEMA_VERSION})`);
  }
  // The index is derived data: drop and rebuild instead of migrating.
  db.exec("BEGIN");
  for (const table of ALL_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  db.exec(SCHEMA_SQL);
  db.run("INSERT INTO meta (key, value) VALUES ('schema_version', ?)", [SCHEMA_VERSION]);
  db.exec("COMMIT");
}

/** Days an extraction no snapshot uses is kept, in case the same content comes back. */
const EXTRACTION_GRACE_DAYS = 7;

export class SqliteSymbolStore implements SymbolStore {
  constructor(
    private readonly file: string,
    /** The open connection; during a snapshot write it temporarily points at the shadow copy. */
    private db: SqlDriver,
    private readonly hooks: NonNullable<SqliteStoreOptions["testHooks"]>,
  ) {}

  // ---- writing ----------------------------------------------------------------------------------

  async snapshotState(repoId: string, commit: string): Promise<SnapshotState | null> {
    // Prefer this commit's snapshot; otherwise the latest one of the repo (a previous commit).
    const row =
      this.db.get("SELECT * FROM snapshots WHERE repo_id = ? AND commit_sha = ?", [repoId, commit]) ??
      this.db.get("SELECT * FROM snapshots WHERE repo_id = ? ORDER BY indexed_at DESC, id DESC LIMIT 1", [repoId]);
    if (!row) return null;
    const files = new Map<string, { hash: string; language: string | null }>();
    for (const f of this.db.all("SELECT path, hash, language FROM snapshot_files WHERE snapshot_id = ?", [row.id ?? null])) {
      files.set(String(f.path), { hash: String(f.hash), language: f.language === null ? null : String(f.language) });
    }
    return {
      snapshotId: Number(row.id),
      commit: String(row.commit_sha),
      extractorVersion: String(row.extractor_version),
      rankVersion: row.rank_version === null || row.rank_version === undefined ? null : String(row.rank_version),
      resolverVersion: String(row.resolver_version),
      files,
    };
  }

  async loadExtractions(keys: readonly ExtractionKey[], extractorVersion: string): Promise<EncodedExtraction[]> {
    // One query for all of them (faster than thousands of lookups), then keep only what was asked.
    const wanted = new Set(keys.map((k) => extractionKey(k.hash, k.language)));
    const out: EncodedExtraction[] = [];
    for (const row of this.db.all("SELECT hash, language, data FROM extractions WHERE extractor_version = ?", [extractorVersion])) {
      const language = row.language === "" ? null : String(row.language);
      if (!wanted.has(extractionKey(String(row.hash), language))) continue;
      out.push({ hash: String(row.hash), language, data: row.data as Uint8Array });
    }
    return out;
  }

  /** Writes into a shadow copy and atomically replaces the database with it (see the file header). */
  async writeSnapshot(w: SnapshotWrite): Promise<void> {
    this.shadowWrite(() => this.writeTransaction(w));
  }

  async replaceRank(repoId: string, commit: string, rank: RankWrite, run: IndexRunStats): Promise<void> {
    this.shadowWrite(() => {
      const db = this.db;
      const started = performance.now();
      db.exec("BEGIN");
      try {
        const row = db.get("SELECT id FROM snapshots WHERE repo_id = ? AND commit_sha = ?", [repoId, commit]);
        if (!row) throw new IndexNotFoundError(repoId, commit);
        const snapshotId = Number(row.id);
        this.deleteRank(snapshotId);
        this.insertRank(snapshotId, rank);
        const writeMs = performance.now() - started;
        this.insertRun(repoId, commit, { ...run, writeMs, totalMs: run.totalMs + writeMs });
        db.exec("COMMIT");
      } catch (err) {
        if (db.inTransaction) db.exec("ROLLBACK");
        throw err;
      }
    });
  }

  /**
   * Runs `write` against a copy of the database and, if it succeeds, atomically replaces the
   * database with the copy. On failure the original file was never touched.
   */
  private shadowWrite(write: () => void): void {
    const shadowFile = `${this.file}.tmp`;
    removeDatabaseFiles(shadowFile);
    this.db.close(); // our own connection must not keep the old file open
    let shadow: SqlDriver | null = null;
    try {
      fs.copyFileSync(this.file, shadowFile);
      shadow = openMain(shadowFile, WRITER_BUSY_MS);
      this.db = shadow;
      write();
      shadow.close();
      shadow = null;
      replaceDatabaseFile(shadowFile, this.file); // the atomic step: old or new, never half
      removeDatabaseFiles(shadowFile); // its empty lock/owner leftovers
    } catch (err) {
      if (shadow) shadow.close();
      removeDatabaseFiles(shadowFile);
      throw err;
    } finally {
      this.db = openMain(this.file, WRITER_BUSY_MS);
    }
  }

  /** The snapshot write itself: one transaction on `this.db`. */
  private writeTransaction(w: SnapshotWrite): void {
    const db = this.db;
    const now = new Date().toISOString();
    const started = performance.now();
    db.exec("BEGIN");
    try {
      db.run("INSERT OR IGNORE INTO repos (repo_id, kind, location, created_at) VALUES (?, ?, ?, ?)", [
        w.repo.repoId, w.repo.kind, w.repo.location, now,
      ]);
      const old = db.get("SELECT id FROM snapshots WHERE repo_id = ? AND commit_sha = ?", [w.repo.repoId, w.commit]);
      if (old) this.deleteSnapshot(Number(old.id));

      db.run(
        "INSERT INTO snapshots (repo_id, commit_sha, dirty, extractor_version, resolver_version, indexed_at) VALUES (?, ?, ?, ?, ?, ?)",
        [w.repo.repoId, w.commit, w.dirty ? 1 : 0, w.extractorVersion, w.resolverVersion, now],
      );
      const snapshotId = Number(db.get("SELECT last_insert_rowid() AS id")?.id);

      this.insertMany(
        "snapshot_files",
        insertSql("snapshot_files", ["snapshot_id", "path", "hash", "language", "size_bytes", "status", "issue_count", "error"]),
        w.files.map((f) => [snapshotId, f.path, f.hash, f.language, f.sizeBytes, f.status, f.issueCount, f.error]),
      );
      this.insertMany("symbols", insertSql("symbols", SYMBOL_COLUMNS), w.symbols.map((s) => symbolToRow(snapshotId, s)));
      this.insertMany("refs", insertSql("refs", REF_COLUMNS), w.references.map((r) => refToRow(snapshotId, r)));
      this.insertRank(snapshotId, w.rank);
      this.insertMany(
        "extractions",
        // REPLACE: a freshly computed extraction (e.g. with --rebuild) wins over an older copy.
        "INSERT OR REPLACE INTO extractions (hash, language, extractor_version, data, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)",
        w.newExtractions.map((e) => [e.hash, e.language ?? "", w.extractorVersion, e.data, now, now]),
      );
      this.applyRetention(w.repo.repoId, snapshotId, w.keepSnapshots, w.extractorVersion, now);
      // The run is inserted last so it can record how long this write took (COMMIT itself aside).
      const writeMs = performance.now() - started;
      this.insertRun(w.repo.repoId, w.commit, { ...w.run, writeMs, totalMs: w.run.totalMs + writeMs });
      db.exec("COMMIT"); // deferred foreign keys are checked here
    } catch (err) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw err;
    }
  }

  async recordRun(repoId: string, commit: string, run: IndexRunStats): Promise<void> {
    this.insertRun(repoId, commit, run);
  }

  /** Runs one prepared INSERT per row; much faster than separate `run(sql)` calls. */
  private insertMany(table: string, sql: string, rows: readonly SqlValue[][]): void {
    if (rows.length > 0) {
      const statement = this.db.prepare(sql);
      try {
        for (const row of rows) statement.run(row);
      } finally {
        statement.finalize();
      }
    }
    this.hooks.afterInsert?.(table);
  }

  private insertRun(repoId: string, commit: string, run: IndexRunStats): void {
    this.db.run(insertSql("index_runs", RUN_COLUMNS), runToRow(repoId, commit, run));
  }

  private deleteSnapshot(snapshotId: number): void {
    this.deleteRank(snapshotId);
    for (const table of ["refs", "symbols", "snapshot_files"]) {
      this.db.run(`DELETE FROM ${table} WHERE snapshot_id = ?`, [snapshotId]);
    }
    this.db.run("DELETE FROM snapshots WHERE id = ?", [snapshotId]);
  }

  private deleteRank(snapshotId: number): void {
    this.db.run("DELETE FROM rank_scores WHERE snapshot_id = ?", [snapshotId]);
    this.db.run("DELETE FROM rank_edges WHERE snapshot_id = ?", [snapshotId]);
    this.db.run("UPDATE snapshots SET rank_version = NULL WHERE id = ?", [snapshotId]);
  }

  private insertRank(snapshotId: number, rank: RankWrite): void {
    this.insertMany(
      "rank_scores",
      insertSql("rank_scores", ["snapshot_id", "graph", "node_id", "parent_id", "score", "total_score"]),
      rank.scores.map((r) => [snapshotId, r.graph, r.nodeId, r.parentId, r.score, r.totalScore]),
    );
    this.insertMany(
      "rank_edges",
      insertSql("rank_edges", ["snapshot_id", "graph", "from_id", "to_id", "strength", "confidence"]),
      rank.edges.map((e) => [snapshotId, e.graph, e.from, e.to, e.strength, e.confidence]),
    );
    this.db.run("UPDATE snapshots SET rank_version = ? WHERE id = ?", [rank.version, snapshotId]);
  }

  /**
   * Retention:
   * 1. keep only the newest `keep` snapshots of the repo;
   * 2. mark the extractions used by the new snapshot as used now;
   * 3. delete extractions of other extractor versions, and extractions that no snapshot uses and
   *    were last used more than EXTRACTION_GRACE_DAYS ago. The grace period makes "edit a file,
   *    index, undo the edit, index" a cache hit instead of a re-parse.
   */
  private applyRetention(repoId: string, snapshotId: number, keep: number, extractorVersion: string, now: string): void {
    const old = this.db.all(
      "SELECT id FROM snapshots WHERE repo_id = ? ORDER BY indexed_at DESC, id DESC LIMIT -1 OFFSET ?",
      [repoId, keep],
    );
    for (const row of old) this.deleteSnapshot(Number(row.id));
    this.db.run(
      `UPDATE extractions SET last_used_at = ? WHERE extractor_version = ? AND EXISTS (
         SELECT 1 FROM snapshot_files f WHERE f.snapshot_id = ? AND f.hash = extractions.hash
           AND COALESCE(f.language, '') = extractions.language)`,
      [now, extractorVersion, snapshotId],
    );
    const cutoff = new Date(Date.parse(now) - EXTRACTION_GRACE_DAYS * 24 * 3600 * 1000).toISOString();
    this.db.run(
      `DELETE FROM extractions WHERE extractor_version != ? OR (last_used_at < ? AND NOT EXISTS (
         SELECT 1 FROM snapshot_files f WHERE f.hash = extractions.hash AND COALESCE(f.language, '') = extractions.language))`,
      [extractorVersion, cutoff],
    );
  }

  // ---- reading ----------------------------------------------------------------------------------

  async openSnapshot(repoId: string, commit: string): Promise<SnapshotReader> {
    const info = this.snapshotInfo(this.db.get("SELECT * FROM snapshots WHERE repo_id = ? AND commit_sha = ?", [repoId, commit]));
    if (!info) throw new IndexNotFoundError(repoId, commit);
    return new SqliteSnapshotReader(this.db, info);
  }

  async listSnapshots(repoId: string): Promise<SnapshotInfo[]> {
    return this.db
      .all("SELECT * FROM snapshots WHERE repo_id = ? ORDER BY indexed_at DESC, id DESC", [repoId])
      .flatMap((row) => this.snapshotInfo(row) ?? []);
  }

  async runs(repoId: string, limit: number): Promise<(IndexRunStats & { commit: string })[]> {
    return this.db.all("SELECT * FROM index_runs WHERE repo_id = ? ORDER BY id DESC LIMIT ?", [repoId, limit]).map(rowToRun);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private snapshotInfo(row: SqlRow | null): SnapshotInfo | null {
    if (!row) return null;
    const id = Number(row.id);
    const count = (table: string) => Number(this.db.get(`SELECT count(*) AS n FROM ${table} WHERE snapshot_id = ?`, [id])?.n ?? 0);
    return {
      snapshotId: id,
      repoId: String(row.repo_id),
      commit: String(row.commit_sha),
      dirty: row.dirty === 1,
      extractorVersion: String(row.extractor_version),
      rankVersion: row.rank_version === null || row.rank_version === undefined ? null : String(row.rank_version),
      resolverVersion: String(row.resolver_version),
      indexedAt: String(row.indexed_at),
      fileCount: count("snapshot_files"),
      symbolCount: count("symbols"),
      referenceCount: count("refs"),
    };
  }
}

/** Read-only access to one snapshot. Every query is scoped by `snapshot_id`. */
class SqliteSnapshotReader implements SnapshotReader {
  constructor(
    private readonly db: SqlDriver,
    readonly info: SnapshotInfo,
  ) {}

  private get id(): number {
    return this.info.snapshotId;
  }

  async files(): Promise<IndexedFile[]> {
    return this.db.all("SELECT * FROM snapshot_files WHERE snapshot_id = ? ORDER BY path", [this.id]).map(rowToFile);
  }

  async symbol(id: string): Promise<CodeSymbol | null> {
    const row = this.db.get("SELECT * FROM symbols WHERE snapshot_id = ? AND id = ?", [this.id, id]);
    return row ? rowToSymbol(row) : null;
  }

  async symbolsById(ids: readonly string[]): Promise<Map<string, CodeSymbol>> {
    const found = new Map<string, CodeSymbol>();
    // In chunks: SQLite limits the number of "?" parameters in one statement.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db.all(`SELECT * FROM symbols WHERE snapshot_id = ? AND id IN (${chunk.map(() => "?").join(", ")})`, [this.id, ...chunk]);
      for (const row of rows) {
        const symbol = rowToSymbol(row);
        found.set(symbol.id, symbol);
      }
    }
    return found;
  }

  async symbolsByName(name: string, query: NameQuery = {}): Promise<CodeSymbol[]> {
    const limit = query.limit ?? 100;
    // A prefix search is a range on the index: name >= 'pre' AND name < 'pre' + highest char.
    // (LIKE 'pre%' would not use the index and is case-insensitive.)
    const condition = query.prefix ? "BETWEEN ? AND ?" : "= ?";
    const params = query.prefix ? [name, `${name}\u{10FFFF}`] : [name];
    const rows = this.db.all(
      `SELECT * FROM symbols WHERE snapshot_id = ? AND (name ${condition} OR qualified_name ${condition})
       ORDER BY qualified_name, id LIMIT ?`,
      [this.id, ...params, ...params, limit],
    );
    return rows.map(rowToSymbol);
  }

  async symbolsInFile(path: string): Promise<CodeSymbol[]> {
    return this.db.all("SELECT * FROM symbols WHERE snapshot_id = ? AND path = ? ORDER BY start_index, rowid", [this.id, path]).map(rowToSymbol);
  }

  async searchSymbols(search: SymbolSearch): Promise<SymbolSearchResult> {
    // Case-insensitive compares lower(column) with the lowered text. SQLite's lower() only folds
    // ASCII, which covers identifiers in practice. instr() instead of LIKE: no wildcard escaping.
    const text = search.caseSensitive ? search.text : search.text.toLowerCase();
    const col = (c: string) => (search.caseSensitive ? `s.${c}` : `lower(s.${c})`);
    const where = ["s.snapshot_id = ?"];
    const params: SqlValue[] = [this.id];
    let quality = "0";
    const qualityParams: SqlValue[] = [];
    if (text !== "") {
      const test = (c: string) =>
        search.match === "exact" ? `${col(c)} = ?` : search.match === "prefix" ? `instr(${col(c)}, ?) = 1` : `instr(${col(c)}, ?) > 0`;
      where.push(`(${test("name")} OR ${test("qualified_name")})`);
      params.push(text, text);
      // 0 = exact, 1 = prefix, 2 = substring: the best kind of match goes first.
      quality =
        `CASE WHEN ${col("name")} = ? OR ${col("qualified_name")} = ? THEN 0 ` +
        `WHEN instr(${col("name")}, ?) = 1 OR instr(${col("qualified_name")}, ?) = 1 THEN 1 ELSE 2 END`;
      qualityParams.push(text, text, text, text);
    }
    if (search.kinds && search.kinds.length > 0) {
      where.push(`s.kind IN (${search.kinds.map(() => "?").join(", ")})`);
      params.push(...search.kinds);
    }
    if (search.path !== undefined && search.path !== "") {
      // The file itself, or a range on path for everything under the directory.
      where.push("(s.path = ? OR (s.path >= ? AND s.path < ?))");
      params.push(search.path, `${search.path}/`, `${search.path}/\u{10FFFF}`);
    }
    const whereSql = where.join(" AND ");
    const total = Number(this.db.get(`SELECT count(*) AS n FROM symbols s WHERE ${whereSql}`, params)?.n ?? 0);
    const order = text === "" ? "s.path, s.start_index, s.rowid" : "quality, score DESC, s.path, s.start_index, s.rowid";
    const rows = this.db.all(
      `SELECT s.*, ${quality} AS quality, COALESCE(r.score, 0) AS score FROM symbols s
       LEFT JOIN rank_scores r ON r.snapshot_id = s.snapshot_id AND r.graph = 'symbol' AND r.node_id = s.id
       WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      [...qualityParams, ...params, search.limit, search.offset],
    );
    return { symbols: rows.map(rowToSymbol), total };
  }

  async symbolNames(): Promise<string[]> {
    return this.db.all("SELECT DISTINCT name FROM symbols WHERE snapshot_id = ? ORDER BY name", [this.id]).map((r) => String(r.name));
  }

  async allSymbols(): Promise<CodeSymbol[]> {
    return this.db.all("SELECT * FROM symbols WHERE snapshot_id = ? ORDER BY rowid", [this.id]).map(rowToSymbol);
  }

  async referencesTo(symbolId: string): Promise<ResolvedReference[]> {
    return this.refs("target_id = ?", [symbolId]);
  }

  async referencesFrom(symbolId: string): Promise<ResolvedReference[]> {
    return this.refs("from_symbol_id = ?", [symbolId]);
  }

  async referencesInFile(path: string): Promise<ResolvedReference[]> {
    return this.refs("path = ?", [path]);
  }

  async allReferences(): Promise<ResolvedReference[]> {
    return this.refs("1 = 1", []);
  }

  /**
   * Symbol → symbol edges. References made from a file's top-level code (no `from_symbol_id`) come
   * with the file path as source and `fromKind: "file"`, so they are not lost.
   */
  async symbolGraph(): Promise<GraphEdge[]> {
    return this.edges(
      "COALESCE(from_symbol_id, path)",
      "CASE WHEN from_symbol_id IS NULL THEN 'file' ELSE 'symbol' END",
      "target_id",
      "target_id IS NOT NULL",
    );
  }

  async fileGraph(): Promise<GraphEdge[]> {
    return this.edges("path", "'file'", "target_path", "target_path IS NOT NULL AND target_path != path");
  }

  async file(path: string): Promise<IndexedFile | null> {
    const row = this.db.get("SELECT * FROM snapshot_files WHERE snapshot_id = ? AND path = ?", [this.id, path]);
    return row ? rowToFile(row) : null;
  }

  async rankScores(graph: RankGraphKind, options: RankScoresQuery = {}): Promise<RankScoreRow[]> {
    // A prefix is a range on node_id (it uses the primary key): [prefix, prefix + highest char],
    // for symbol ids and for file nodes ("file:<path>").
    const prefix = options.pathPrefix;
    const range = prefix === undefined ? "" : " AND ((node_id >= ? AND node_id < ?) OR (node_id >= ? AND node_id < ?))";
    const rangeParams = prefix === undefined ? [] : [prefix, `${prefix}\u{10FFFF}`, `file:${prefix}`, `file:${prefix}\u{10FFFF}`];
    const rows = this.db.all(
      `SELECT node_id, parent_id, score, total_score FROM rank_scores WHERE snapshot_id = ? AND graph = ?${range}
       ORDER BY score DESC, node_id LIMIT ? OFFSET ?`,
      [this.id, graph, ...rangeParams, options.limit ?? -1, options.offset ?? 0],
    );
    return rows.map((r) => ({
      graph,
      nodeId: String(r.node_id),
      parentId: r.parent_id === null ? null : String(r.parent_id),
      score: Number(r.score),
      totalScore: Number(r.total_score),
    }));
  }

  async rankEdges(graph: RankGraphKind): Promise<RankEdge[]> {
    return this.db
      .all("SELECT from_id, to_id, strength, confidence FROM rank_edges WHERE snapshot_id = ? AND graph = ? ORDER BY from_id, to_id", [this.id, graph])
      .map((r) => ({ from: String(r.from_id), to: String(r.to_id), strength: Number(r.strength), confidence: Number(r.confidence) }));
  }

  async referenceCounts(ids: readonly string[], options: { byPath?: boolean } = {}): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const column = options.byPath ? "target_path" : "target_id";
    const extra = options.byPath ? " AND target_path != path" : "";
    // In chunks: SQLite limits the number of "?" parameters in one statement.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db.all(
        `SELECT ${column} AS id, count(*) AS n FROM refs WHERE snapshot_id = ? AND ${column} IN (${chunk.map(() => "?").join(", ")})${extra} GROUP BY ${column}`,
        [this.id, ...chunk],
      );
      for (const r of rows) counts.set(String(r.id), Number(r.n));
    }
    return counts;
  }

  private refs(where: string, params: SqlValue[]): ResolvedReference[] {
    return this.db.all(`SELECT * FROM refs WHERE snapshot_id = ? AND ${where} ORDER BY id`, [this.id, ...params]).map(rowToRef);
  }

  private edges(fromExpr: string, fromKindExpr: string, toColumn: string, where: string): GraphEdge[] {
    const rows = this.db.all(
      `SELECT ${fromExpr} AS f, ${fromKindExpr} AS fk, ${toColumn} AS t, kind, strategy, count(*) AS n FROM refs
       WHERE snapshot_id = ? AND ${where} GROUP BY f, fk, t, kind, strategy ORDER BY f, t, kind, strategy`,
      [this.id],
    );
    return rows.map((r) => ({
      from: String(r.f),
      fromKind: String(r.fk) as GraphEdge["fromKind"],
      to: String(r.t),
      kind: String(r.kind) as GraphEdge["kind"],
      strategy: String(r.strategy) as GraphEdge["strategy"],
      count: Number(r.n),
    }));
  }
}

function extractionKey(hash: string, language: string | null): string {
  return `${hash}:${language ?? ""}`;
}
