/**
 * Storage interface for the index (phase 5).
 *
 * The rest of the code talks to `SymbolStore` / `SnapshotReader`, never to SQLite directly, so the
 * backend can change (e.g. Postgres + pgvector at scale) without touching the indexer or the
 * future tools. The methods are async on purpose: SQLite answers synchronously, but a network
 * database cannot, and an interface that starts synchronous would force every caller to change later.
 *
 * Vocabulary:
 * - repo: identified by `repoId` (see `indexing/repoId.ts`);
 * - snapshot: the indexed state of a repo at one commit (`repoId + commit`). Re-indexing the same
 *   commit (e.g. with uncommitted changes) replaces that commit's snapshot;
 * - extraction: the per-file result of parsing + symbols + raw references. It depends only on the
 *   file's content (plus language and extractor version), so it is cached by content hash and
 *   shared by every snapshot that has a file with that content.
 */
import type { RankEdge, RankGraphKind } from "../rank/types.ts";
import type { RefKind, ResolutionStrategy, ResolvedReference } from "../refs/types.ts";
import type { CodeSymbol, ExtractionStatus, SymbolKind } from "../symbols/types.ts";

/** One file of a snapshot. */
export type IndexedFile = {
  path: string;
  hash: string;
  language: string | null;
  sizeBytes: number;
  /** Extraction status, or "failed" if processing the file threw (see `error`). */
  status: ExtractionStatus | "failed";
  issueCount: number;
  error: string | null;
};

/** Counters and timings of one indexing run. */
export type IndexRunStats = {
  startedAt: string;
  extractorVersion: string;
  rebuild: boolean;
  /** True if nothing changed and the snapshot was left as is. */
  upToDate: boolean;
  filesNew: number;
  filesChanged: number;
  filesUnchanged: number;
  filesDeleted: number;
  filesFailed: number;
  /** Files actually parsed (cache misses). The rest came from the extraction cache. */
  filesParsed: number;
  symbolCount: number;
  referenceCount: number;
  scanMs: number;
  extractMs: number;
  resolveMs: number;
  /** Building the weighted graphs and computing the global PageRank (phase 6). */
  rankMs: number;
  writeMs: number;
  totalMs: number;
};

/** One node of a stored ranking. */
export type RankScoreRow = {
  graph: RankGraphKind;
  /** Symbol id, "file:<path>" (top-level code node of the symbol graph), or a path (file graph). */
  nodeId: string;
  /** Container symbol (for class members), else null. Lets totals be computed without reading symbols. */
  parentId: string | null;
  /** Global PageRank score (sums to 1 per graph). */
  score: number;
  /** score + the totalScore of every member (for containers); equal to score otherwise. */
  totalScore: number;
};

/** Options of `SnapshotReader.rankScores`. */
export type RankScoresQuery = { limit?: number; offset?: number; pathPrefix?: string };

/** One weighted edge of a stored rank graph. */
export type StoredRankEdge = RankEdge & { graph: RankGraphKind };

/** The ranking of a snapshot, as stored by the indexer. */
export type RankWrite = {
  /** RANK_VERSION it was computed with. */
  version: string;
  scores: RankScoreRow[];
  edges: StoredRankEdge[];
};

/** Identity of a repo in the index. */
export type RepoRecord = {
  repoId: string;
  /** "url" for remote repos, "local" for directories. */
  kind: "url" | "local";
  /** The URL, or the absolute path. */
  location: string;
};

/** What the indexer needs to know about an existing snapshot to work incrementally. */
export type SnapshotState = {
  snapshotId: number;
  commit: string;
  extractorVersion: string;
  /** RANK_VERSION of the stored ranking, or null if there is none. */
  rankVersion: string | null;
  /** RESOLVER_VERSION the references were resolved with (re-resolved by `indexRepo` when it changes). */
  resolverVersion: string;
  /** path → content hash and language. */
  files: Map<string, { hash: string; language: string | null }>;
};

/** A cached extraction, still encoded (the store does not interpret it). */
export type ExtractionKey = { hash: string; language: string | null };
export type EncodedExtraction = ExtractionKey & { data: Uint8Array };

/** Everything one indexing run writes, applied atomically by `writeSnapshot`. */
export type SnapshotWrite = {
  repo: RepoRecord;
  /** HEAD commit, or "" if the directory is not a git repo. */
  commit: string;
  /** True if the working tree had uncommitted changes when indexed. */
  dirty: boolean;
  extractorVersion: string;
  /** RESOLVER_VERSION the references were resolved with. */
  resolverVersion: string;
  files: IndexedFile[];
  symbols: CodeSymbol[];
  references: ResolvedReference[];
  /** Extractions computed in this run (cache misses), to add to the cache. */
  newExtractions: EncodedExtraction[];
  /** The global ranking (phase 6), computed from `references`. */
  rank: RankWrite;
  run: IndexRunStats;
  /** How many snapshots of this repo to keep (older ones are pruned). */
  keepSnapshots: number;
};

/** Summary of a stored snapshot. */
export type SnapshotInfo = {
  snapshotId: number;
  repoId: string;
  commit: string;
  dirty: boolean;
  extractorVersion: string;
  /** RANK_VERSION of the stored ranking, or null if there is none. */
  rankVersion: string | null;
  /** RESOLVER_VERSION the references were resolved with. */
  resolverVersion: string;
  indexedAt: string;
  fileCount: number;
  symbolCount: number;
  referenceCount: number;
};

/** An aggregated edge of the reference graph (input for PageRank in phase 6). */
export type GraphEdge = {
  /**
   * Source: a symbol id, or a file path when the references come from the file's top-level code
   * (outside any symbol: scripts, module setup, test callbacks). See `fromKind`.
   */
  from: string;
  /** "symbol" if `from` is a symbol id, "file" if it is a path (always "file" in the file graph). */
  fromKind: "symbol" | "file";
  to: string;
  kind: RefKind;
  strategy: ResolutionStrategy;
  /** How many references make up this edge. */
  count: number;
};

/** Options for name searches. */
export type NameQuery = { prefix?: boolean; limit?: number };

/**
 * A definition search (phase 8 tools). `text` is compared with both the name and the qualified
 * name ("Resolver.moduleTarget"); an empty `text` matches everything (to list a file or directory).
 */
export type SymbolSearch = {
  text: string;
  match: "exact" | "prefix" | "substring";
  caseSensitive: boolean;
  kinds?: readonly SymbolKind[];
  /** Only symbols in this file or under this directory (exact rule: `p` or `p/…`). */
  path?: string;
  limit: number;
  offset: number;
};

/**
 * Result of `searchSymbols`. Order: with `text`, exact matches first, then prefix, then substring,
 * and inside each group by global importance (PageRank), then path and position; without `text`,
 * source order (path, position). `total` counts every match, for pagination.
 */
export type SymbolSearchResult = { symbols: CodeSymbol[]; total: number };

/** Read access to ONE snapshot. Never indexes anything. */
export interface SnapshotReader {
  readonly info: SnapshotInfo;
  files(): Promise<IndexedFile[]>;
  symbol(id: string): Promise<CodeSymbol | null>;
  /** Many symbols in one go (id → symbol); ids that do not exist are simply absent. */
  symbolsById(ids: readonly string[]): Promise<Map<string, CodeSymbol>>;
  /** By `name` or `qualifiedName`; exact match, or prefix match with `{ prefix: true }`. */
  symbolsByName(name: string, query?: NameQuery): Promise<CodeSymbol[]>;
  symbolsInFile(path: string): Promise<CodeSymbol[]>;
  /** Search by name (exact / prefix / substring, with or without case), kinds and path (see `SymbolSearch`). */
  searchSymbols(search: SymbolSearch): Promise<SymbolSearchResult>;
  /** Every distinct symbol name of the snapshot (to suggest names that look alike). */
  symbolNames(): Promise<string[]>;
  /** Every symbol of the snapshot (for whole-repo views and verification). */
  allSymbols(): Promise<CodeSymbol[]>;
  /** Incoming references: who uses this symbol. */
  referencesTo(symbolId: string): Promise<ResolvedReference[]>;
  /** Outgoing references made from inside this symbol. */
  referencesFrom(symbolId: string): Promise<ResolvedReference[]>;
  /** Every reference located in a file (what `codegraph refs <file>` shows). */
  referencesInFile(path: string): Promise<ResolvedReference[]>;
  allReferences(): Promise<ResolvedReference[]>;
  /** symbol → symbol edges (both ends known), grouped by kind and strategy. */
  symbolGraph(): Promise<GraphEdge[]>;
  /** file → file edges (other file only), grouped by kind and strategy. */
  fileGraph(): Promise<GraphEdge[]>;

  // ---- ranking (phase 6) ----
  /** One file of the snapshot, or null. */
  file(path: string): Promise<IndexedFile | null>;
  /**
   * Stored global ranking, best first (ties by id). Without `limit`, every node of the graph.
   * - `offset`: skip that many rows (to read the ranking in pages);
   * - `pathPrefix`: only nodes whose id starts with it, as a symbol id ("src/refs/a.ts#…") or as a
   *   file node ("file:src/refs/a.ts"). A coarse filter: callers check the exact path rule.
   */
  rankScores(graph: RankGraphKind, options?: RankScoresQuery): Promise<RankScoreRow[]>;
  /** Stored weighted graph (for personalized PageRank). */
  rankEdges(graph: RankGraphKind): Promise<RankEdge[]>;
  /**
   * How many references point to each id: to a symbol (`target_id`), or with `byPath`, to a file
   * from another file (`target_path`).
   */
  referenceCounts(ids: readonly string[], options?: { byPath?: boolean }): Promise<Map<string, number>>;
}

/** The storage backend. */
export interface SymbolStore {
  // ---- writing (only `indexRepo` uses these) ----
  /** The snapshot of this commit, or else the latest snapshot of the repo, or null. */
  snapshotState(repoId: string, commit: string): Promise<SnapshotState | null>;
  /** Cached extractions for these keys and extractor version (missing keys are simply absent). */
  loadExtractions(keys: readonly ExtractionKey[], extractorVersion: string): Promise<EncodedExtraction[]>;
  /** Replaces the snapshot of `write.commit` in ONE transaction: all or nothing. */
  writeSnapshot(write: SnapshotWrite): Promise<void>;
  /** Records a run that changed nothing (the snapshot is up to date). */
  recordRun(repoId: string, commit: string, run: IndexRunStats): Promise<void>;
  /** Replaces only the stored ranking of a snapshot (when RANK_VERSION changed but no file did). */
  replaceRank(repoId: string, commit: string, rank: RankWrite, run: IndexRunStats): Promise<void>;

  // ---- reading ----
  /** Opens a snapshot for reading; throws `IndexNotFoundError` if it does not exist. */
  openSnapshot(repoId: string, commit: string): Promise<SnapshotReader>;
  listSnapshots(repoId: string): Promise<SnapshotInfo[]>;
  /** Latest runs of a repo, newest first. */
  runs(repoId: string, limit: number): Promise<(IndexRunStats & { commit: string })[]>;
  close(): Promise<void>;
}

/** No index for that repo/commit. The message says which command to run. */
export class IndexNotFoundError extends Error {
  constructor(
    readonly repoId: string,
    readonly commit: string,
    detail = "",
  ) {
    const at = commit === "" ? "(sin git)" : commit.slice(0, 8);
    super(`No hay índice para ${repoId} @ ${at}${detail ? ` (${detail})` : ""}. Corré: codegraph index <repo>`);
    this.name = "IndexNotFoundError";
  }
}
