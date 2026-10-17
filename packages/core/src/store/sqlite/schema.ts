/**
 * SQLite schema of the index.
 *
 * Two families of tables:
 * - CONTENT (`extractions`): keyed by content hash + language + extractor version. Depends only on
 *   what a file contains, so it is shared by every snapshot (and commit) with that content.
 * - SNAPSHOT (`snapshots`, `snapshot_files`, `symbols`, `refs`): what a repo looked like at one
 *   commit, with the references resolved against that whole snapshot. These are the tables the
 *   read API queries.
 *
 * Every snapshot table carries `snapshot_id` (and `repos`/`snapshots` carry `repo_id`), so the
 * same schema works with many repos in one database (e.g. Postgres), even though with SQLite we
 * keep one file per repo.
 *
 * The index is DERIVED data (it can always be rebuilt from the repo), so on a schema change the
 * database is simply recreated instead of migrated.
 */

/** Bump when the tables change; older databases are dropped and recreated. */
export const SCHEMA_VERSION = "5";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repos (
  repo_id    TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,          -- 'url' | 'local'
  location   TEXT NOT NULL,          -- URL or absolute path
  created_at TEXT NOT NULL
);

-- Per-file extraction (symbols + raw references + imports), path-independent, compressed JSON.
CREATE TABLE IF NOT EXISTS extractions (
  hash              TEXT NOT NULL,
  language          TEXT NOT NULL,   -- '' when unknown
  extractor_version TEXT NOT NULL,
  data              BLOB NOT NULL,
  created_at        TEXT NOT NULL,
  last_used_at      TEXT NOT NULL,   -- last time a written snapshot used it (for the cache grace period)
  PRIMARY KEY (hash, language, extractor_version)
);

CREATE TABLE IF NOT EXISTS snapshots (
  id                INTEGER PRIMARY KEY,
  repo_id           TEXT NOT NULL REFERENCES repos(repo_id),
  commit_sha        TEXT NOT NULL,   -- '' when the directory is not a git repo
  dirty             INTEGER NOT NULL,
  extractor_version TEXT NOT NULL,
  rank_version      TEXT,            -- RANK_VERSION of the stored ranking (phase 6)
  resolver_version  TEXT NOT NULL,   -- RESOLVER_VERSION the references were resolved with (phase 4)
  indexed_at        TEXT NOT NULL,
  UNIQUE (repo_id, commit_sha)
);

CREATE TABLE IF NOT EXISTS snapshot_files (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id),
  path        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  language    TEXT,
  size_bytes  INTEGER NOT NULL,
  status      TEXT NOT NULL,         -- complete | partial | unsupported | failed
  issue_count INTEGER NOT NULL,
  error       TEXT,
  PRIMARY KEY (snapshot_id, path)
);
CREATE INDEX IF NOT EXISTS snapshot_files_hash ON snapshot_files (hash, language);

CREATE TABLE IF NOT EXISTS symbols (
  snapshot_id      INTEGER NOT NULL,
  id               TEXT NOT NULL,
  name             TEXT NOT NULL,
  qualified_name   TEXT NOT NULL,
  kind             TEXT NOT NULL,
  path             TEXT NOT NULL,
  language         TEXT NOT NULL,
  start_line INTEGER NOT NULL, start_col INTEGER NOT NULL, end_line INTEGER NOT NULL, end_col INTEGER NOT NULL,
  start_index INTEGER NOT NULL, end_index INTEGER NOT NULL,
  name_start_line INTEGER NOT NULL, name_start_col INTEGER NOT NULL,
  name_end_line INTEGER NOT NULL, name_end_col INTEGER NOT NULL,
  name_start_index INTEGER NOT NULL, name_end_index INTEGER NOT NULL,
  container_id     TEXT,
  signature        TEXT NOT NULL,
  exported         INTEGER NOT NULL,
  doc              TEXT,
  PRIMARY KEY (snapshot_id, id),
  -- Deferred: checked at COMMIT, because a member may be inserted before its container (CommonJS).
  FOREIGN KEY (snapshot_id, container_id) REFERENCES symbols (snapshot_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols (snapshot_id, name);
CREATE INDEX IF NOT EXISTS symbols_qualified ON symbols (snapshot_id, qualified_name);
CREATE INDEX IF NOT EXISTS symbols_path ON symbols (snapshot_id, path);
-- Needed by the container_id foreign key: deleting a symbol makes SQLite look for symbols that use it
-- as container. Without this index each check scans the whole table (quadratic on big repos).
CREATE INDEX IF NOT EXISTS symbols_container ON symbols (snapshot_id, container_id);

-- "references" is an SQL keyword, hence "refs".
CREATE TABLE IF NOT EXISTS refs (
  id              INTEGER PRIMARY KEY,
  snapshot_id     INTEGER NOT NULL,
  from_symbol_id  TEXT,
  path            TEXT NOT NULL,
  language        TEXT NOT NULL,
  kind            TEXT NOT NULL,
  name            TEXT NOT NULL,
  receiver        TEXT,
  start_line INTEGER NOT NULL, start_col INTEGER NOT NULL, end_line INTEGER NOT NULL, end_col INTEGER NOT NULL,
  start_index INTEGER NOT NULL, end_index INTEGER NOT NULL,
  target_id       TEXT,
  target_path     TEXT,
  strategy        TEXT NOT NULL,
  external_module TEXT,
  candidates      TEXT,               -- JSON array of symbol ids, NULL when empty
  reason          TEXT,
  FOREIGN KEY (snapshot_id, from_symbol_id) REFERENCES symbols (snapshot_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (snapshot_id, target_id) REFERENCES symbols (snapshot_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS refs_target ON refs (snapshot_id, target_id);
CREATE INDEX IF NOT EXISTS refs_from ON refs (snapshot_id, from_symbol_id);
CREATE INDEX IF NOT EXISTS refs_path ON refs (snapshot_id, path);

CREATE TABLE IF NOT EXISTS index_runs (
  id                INTEGER PRIMARY KEY,
  repo_id           TEXT NOT NULL,
  commit_sha        TEXT NOT NULL,
  started_at        TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  rebuild           INTEGER NOT NULL,
  up_to_date        INTEGER NOT NULL,
  files_new INTEGER NOT NULL, files_changed INTEGER NOT NULL, files_unchanged INTEGER NOT NULL,
  files_deleted INTEGER NOT NULL, files_failed INTEGER NOT NULL, files_parsed INTEGER NOT NULL,
  symbol_count INTEGER NOT NULL, reference_count INTEGER NOT NULL,
  scan_ms INTEGER NOT NULL, extract_ms INTEGER NOT NULL, resolve_ms INTEGER NOT NULL,
  rank_ms INTEGER NOT NULL, write_ms INTEGER NOT NULL, total_ms INTEGER NOT NULL
);

-- Ranking (phase 6). The global PageRank of each graph ("symbol" or "file") and the weighted graph
-- itself, so a personalized ranking does not have to re-aggregate every reference on each query.
CREATE TABLE IF NOT EXISTS rank_scores (
  snapshot_id INTEGER NOT NULL,
  graph       TEXT NOT NULL,          -- symbol | file
  node_id     TEXT NOT NULL,
  parent_id   TEXT,                   -- container symbol, for class members
  score       REAL NOT NULL,
  total_score REAL NOT NULL,
  PRIMARY KEY (snapshot_id, graph, node_id)
);
CREATE INDEX IF NOT EXISTS rank_scores_top ON rank_scores (snapshot_id, graph, score DESC, node_id);

CREATE TABLE IF NOT EXISTS rank_edges (
  snapshot_id INTEGER NOT NULL,
  graph       TEXT NOT NULL,
  from_id     TEXT NOT NULL,
  to_id       TEXT NOT NULL,
  strength    REAL NOT NULL,
  confidence  REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS rank_edges_graph ON rank_edges (snapshot_id, graph);
`;

/** Tables in dependency order (children first), for dropping. */
export const ALL_TABLES = [
  "rank_edges", "rank_scores", "refs", "symbols", "snapshot_files", "snapshots", "index_runs", "extractions", "repos", "meta",
];
