/**
 * Types of the semantic search (phase 11): chunks of code, the embedding provider and the vector store.
 *
 * The idea in one paragraph: the repo is cut into CHUNKS (one per function/method/class, plus the
 * module-level code), each chunk is turned into a vector by an EMBEDDING model (a list of numbers
 * where texts with similar meaning land close together), and a question is answered by embedding
 * it too and returning the chunks whose vectors are closest. That finds code by what it does even
 * when the words differ ("¿de qué depósito se descuenta?" → `sort_stocks`). Next to it runs a
 * classic keyword search (BM25, from SQLite's FTS5), and both rankings are fused (RRF).
 *
 * `core` never calls a model: `EmbeddingProvider` is only an interface. The real providers (Ollama,
 * OpenAI) live in `@codegraph/embeddings`, and the adapters (CLI, eval, MCP) pass one in, the same
 * way the agent receives a `ModelClient`.
 */
import type { SymbolKind } from "../symbols/types.ts";

/** Search strategy: vectors only, keywords only (BM25), or both fused with RRF. */
export type SearchMode = "hybrid" | "semantic" | "bm25";
export const SEARCH_MODES: readonly SearchMode[] = ["hybrid", "semantic", "bm25"];

/**
 * Some models embed a question differently from a document (e.g. nomic wants "search_query: " vs
 * "search_document: "): the provider adds whatever its model needs.
 */
export type EmbedPurpose = "document" | "query";

/** What one `embed` call returns: one vector per text, in order. */
export type EmbedBatch = {
  vectors: Float32Array[];
  /** Input tokens as reported by the provider (to compute the real cost), or null if it does not say. */
  tokens: number | null;
};

/** Turns texts into vectors. Implementations live outside core (`@codegraph/embeddings`). */
export interface EmbeddingProvider {
  /**
   * Stable id of the model, stored with every vector so vectors of different models never mix:
   * "ollama:bge-m3", "openai:text-embedding-3-small". A different output size is a different id.
   */
  readonly id: string;
  /** Max texts per `embed` call. */
  readonly maxBatch: number;
  /** US$ per million input tokens (for estimates), or 0 for a local model. */
  readonly pricePerMillionTokens: number;
  embed(texts: readonly string[], purpose: EmbedPurpose, signal?: AbortSignal): Promise<EmbedBatch>;
}

/** Builds the provider of a stored model id, or returns null if it cannot be used here (no API key…). */
export type EmbedderFactory = (modelId: string) => EmbeddingProvider | null;

/** What a chunk is: a definition (its kind), module-level code, or a window of a file without grammar. */
export type ChunkKind = SymbolKind | "module" | "text";

/** One unit of search, as built by the chunker (`chunkFile`). */
export type Chunk = {
  path: string;
  /** 1-based, inclusive: the lines the chunk covers (what a result cites). */
  startLine: number;
  endLine: number;
  /** The definition it belongs to (its own lines, or one window of them), or null for module-level code. */
  symbolId: string | null;
  /** Qualified name of that definition ("Checkout.save"), or null. */
  name: string | null;
  kind: ChunkKind;
  /** 1-based window number and how many windows the definition was split into (1/1 when not split). */
  part: number;
  parts: number;
  /** Exactly what is embedded and indexed for keywords: path, kind and name, then the code. */
  text: string;
  /** sha256 of `EMBED_VERSION` + `text`: the key of the embedding cache. */
  hash: string;
};

/** A chunk as stored for a snapshot (its text is not stored: code is read from disk when shown). */
export type StoredChunk = Omit<Chunk, "text"> & { chunkId: number };

/** A semantic snapshot: the chunks of one index snapshot (identified by the files' fingerprint). */
export type SemanticSnapshotInfo = {
  snapshotId: number;
  repoId: string;
  commit: string;
  /** sha256 of the index snapshot's files (path + content hash): changes whenever any file does. */
  fingerprint: string;
  chunkerVersion: string;
  embedVersion: string;
  chunkCount: number;
  createdAt: string;
};

/** How far the vectors of one model are for a snapshot. */
export type ModelCoverage = { model: string; embedded: number; total: number; dims: number | null; lastAt: string | null };

/** All vectors of one model for a snapshot, as one matrix (row i = `chunkIds[i]`), unit length. */
export type VectorMatrix = { model: string; dims: number; chunkIds: Int32Array; data: Float32Array };

/** What the embedder writes for one snapshot (chunks and keyword index, in one transaction). */
export type SemanticSnapshotWrite = {
  repoId: string;
  commit: string;
  fingerprint: string;
  chunks: readonly Chunk[];
  /** How many semantic snapshots of the repo to keep (older ones are pruned). */
  keepSnapshots: number;
};

/**
 * Storage of chunks, keyword index and vectors (the `VectorStore` the CLAUDE.md asked for since
 * phase 0). Async on purpose, like `SymbolStore`: a Postgres + pgvector backend could not be sync.
 */
export interface VectorStore {
  // ---- writing (only `embedRepo` uses these) ----
  /** The semantic snapshot with this fingerprint and the current chunker/embed versions, or null. */
  findSnapshot(repoId: string, fingerprint: string): Promise<SemanticSnapshotInfo | null>;
  /** Writes the chunks and their keyword index in ONE transaction; replaces a snapshot with the same key. */
  writeSnapshot(write: SemanticSnapshotWrite): Promise<SemanticSnapshotInfo>;
  /** Which of these chunk hashes already have a vector of `model`. */
  embeddedHashes(model: string, hashes: readonly string[]): Promise<Set<string>>;
  /** Saves vectors (normalized to unit length here) in one transaction: a batch is all or nothing. */
  putEmbeddings(model: string, entries: readonly { hash: string; vector: Float32Array }[]): Promise<void>;

  // ---- reading ----
  /** The latest snapshot of the repo, whatever its fingerprint (to explain that it is out of date). */
  latestSnapshot(repoId: string): Promise<SemanticSnapshotInfo | null>;
  chunks(snapshotId: number): Promise<StoredChunk[]>;
  /** Models with vectors for this snapshot, and how many chunks each covers. */
  coverage(snapshotId: number): Promise<ModelCoverage[]>;
  vectors(snapshotId: number, model: string): Promise<VectorMatrix>;
  /** BM25 over the chunks' text (FTS5). `match` is an FTS5 query; lower score = better (FTS5's sign). */
  keywordSearch(snapshotId: number, match: string, limit: number): Promise<{ chunkId: number; score: number }[]>;
  /** Size of the database file in bytes (for the stats). */
  sizeBytes(): number;
  close(): Promise<void>;
}

/** Why there is no usable semantic index (the tools explain each one to the model in English). */
export type SemanticUnavailableReason = "missing" | "stale" | "incomplete" | "no-provider" | "no-vectors";

/** No usable semantic index for this snapshot. The message (Spanish, for the CLI) says what to run. */
export class SemanticIndexNotFoundError extends Error {
  constructor(
    readonly repo: string,
    detail: string,
    readonly reason: SemanticUnavailableReason = "missing",
  ) {
    super(`${detail}. Corré: pnpm codegraph embed ${repo}`);
    this.name = "SemanticIndexNotFoundError";
  }
}
