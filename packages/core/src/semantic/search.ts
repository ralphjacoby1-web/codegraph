/**
 * The read side of the semantic search: open the semantic index of an index snapshot and search it.
 *
 * `openSemanticIndex` never embeds the repo: if there is no semantic snapshot for the current
 * files, or its vectors are incomplete, it throws `SemanticIndexNotFoundError`, whose message says
 * to run `codegraph embed`. Only the QUERY is embedded (one short call per search).
 *
 * Which vectors are used: a snapshot can have vectors of several models (e.g. one local and one
 * from an API). The caller may name the model it prefers; otherwise the most recently embedded
 * complete one is used. The provider for it comes from `embedderFor`, which returns null when that
 * model cannot be used here (an API model without its key): then the next complete model is tried.
 */
import fs from "node:fs";
import type { OpenedIndex } from "../indexing/openIndex.ts";
import { openSqliteVectorStore, semanticDbPath } from "../store/sqlite/vectorStore.ts";
import { isUnder } from "../tools/repoFiles.ts";
import { filesFingerprint } from "./embedRepo.ts";
import { nearest, normalize, reciprocalRankFusion } from "./fusion.ts";
import { ftsQuery } from "./keywords.ts";
import {
  SemanticIndexNotFoundError,
  type EmbedderFactory,
  type EmbeddingProvider,
  type ModelCoverage,
  type SearchMode,
  type SemanticSnapshotInfo,
  type StoredChunk,
  type VectorMatrix,
  type VectorStore,
} from "./types.ts";

/** How many candidates each ranking contributes before fusing (and before collapsing windows). */
const CANDIDATES_PER_RANKING = 50;

export type SemanticSearchOptions = {
  mode: SearchMode;
  limit: number;
  offset?: number;
  /** Only chunks in this file or under this directory (repo path, "" = everything). */
  path?: string;
};

/** One result: a chunk (the best window of its definition) and how each ranking placed it. */
export type SemanticHit = {
  chunk: StoredChunk;
  /** The fused (or single-ranking) score: RRF in hybrid, cosine in semantic, -BM25 in bm25. */
  score: number;
  /** 1-based position in the semantic and keyword rankings, or null if it was not in that top. */
  semanticRank: number | null;
  keywordRank: number | null;
};

export type SemanticSearchResult = {
  mode: SearchMode;
  hits: SemanticHit[];
  /** Distinct results available (after collapsing windows of the same definition), for pagination. */
  total: number;
  /** The keyword query actually run (null when the question had no usable words, or in semantic mode). */
  keywordQuery: string | null;
  timings: { embedMs: number; semanticMs: number; keywordMs: number; totalMs: number };
};

export type SemanticIndex = {
  readonly snapshot: SemanticSnapshotInfo;
  /** The model whose vectors are loaded, or null in bm25 mode. */
  readonly model: string | null;
  readonly chunkCount: number;
  readonly coverage: ModelCoverage[];
  /** Milliseconds it took to open: reading chunks and loading vectors into memory. */
  readonly openMs: number;
  search(query: string, options: SemanticSearchOptions): Promise<SemanticSearchResult>;
  close(): Promise<void>;
};

export type OpenSemanticOptions = {
  /** Which rankings will be used: "bm25" does not need vectors (nor a provider). */
  mode: SearchMode;
  /** Builds the provider of a stored model id (see `EmbedderFactory`). */
  embedderFor?: EmbedderFactory;
  /** Model id to use if it has complete vectors (e.g. from CODEGRAPH_EMBED_MODEL). */
  preferModel?: string;
  /** The repo as the user wrote it, for the "run codegraph embed <repo>" messages. */
  repoLabel?: string;
};

/**
 * Opens the semantic database for reading, retrying a few times when another process holds its
 * lock (two eval runs starting together, or `codegraph embed` writing a batch): with
 * `node-sqlite3-wasm` a read during a write fails ("database is locked", "disk I/O error") instead
 * of waiting. Any other error is real and goes up as is (it is not "there is no index").
 */
async function openWithRetry(file: string, attempts = 6): Promise<VectorStore> {
  for (let i = 1; ; i++) {
    try {
      return openSqliteVectorStore(file, "read");
    } catch (err) {
      if (i >= attempts || !/locked|busy|I\/O error/i.test(err instanceof Error ? err.message : String(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * i));
    }
  }
}

/** Opens the semantic index of the snapshot `opened` points to. */
export async function openSemanticIndex(opened: OpenedIndex, options: OpenSemanticOptions): Promise<SemanticIndex> {
  const started = performance.now();
  const label = options.repoLabel ?? opened.repoPath;
  const file = semanticDbPath(opened.dbPath);
  if (!fs.existsSync(file)) throw new SemanticIndexNotFoundError(label, "No hay índice semántico para este repo", "missing");
  const store = await openWithRetry(file);
  try {
    const fingerprint = filesFingerprint(await opened.reader.files());
    const snapshot = await store.findSnapshot(opened.repo.repoId, fingerprint);
    if (!snapshot) {
      const latest = await store.latestSnapshot(opened.repo.repoId);
      throw new SemanticIndexNotFoundError(
        label,
        latest
          ? `El índice semántico es de otra versión de los archivos (commit ${latest.commit.slice(0, 8) || "sin git"}, ${latest.createdAt.slice(0, 16)}): el índice cambió desde que se embebió`
          : "No hay índice semántico para este snapshot del índice",
        latest ? "stale" : "missing",
      );
    }
    const chunks = await store.chunks(snapshot.snapshotId);
    const coverage = await store.coverage(snapshot.snapshotId);

    let embedder: EmbeddingProvider | null = null;
    let matrix: VectorMatrix | null = null;
    if (options.mode !== "bm25") {
      const complete = coverage.filter((c) => c.embedded >= c.total && c.total > 0);
      const ordered = [...complete.filter((c) => c.model === options.preferModel), ...complete.filter((c) => c.model !== options.preferModel)];
      for (const c of ordered) {
        embedder = options.embedderFor?.(c.model) ?? null;
        if (embedder) break;
      }
      if (!embedder) {
        const partial = coverage.find((c) => c.embedded < c.total);
        throw new SemanticIndexNotFoundError(
          label,
          complete.length > 0
            ? `Hay vectores de ${complete.map((c) => c.model).join(", ")} pero ese proveedor no está configurado acá (¿falta la API key?)`
            : partial
              ? `El embebido de ${partial.model} está incompleto (${partial.embedded} de ${partial.total} chunks): se retoma desde donde quedó`
              : "Este snapshot tiene chunks pero ningún vector",
          complete.length > 0 ? "no-provider" : partial ? "incomplete" : "no-vectors",
        );
      }
      matrix = await store.vectors(snapshot.snapshotId, embedder.id);
    }
    const byId = new Map(chunks.map((c) => [c.chunkId, c]));
    const openMs = performance.now() - started;
    const usedEmbedder = embedder;
    const usedMatrix = matrix;

    return {
      snapshot,
      model: usedEmbedder?.id ?? null,
      chunkCount: chunks.length,
      coverage,
      openMs,
      close: () => store.close(),
      async search(query, searchOptions) {
        const t0 = performance.now();
        const timings = { embedMs: 0, semanticMs: 0, keywordMs: 0, totalMs: 0 };
        const prefix = searchOptions.path ?? "";
        const allowed = prefix === "" ? undefined : (chunkId: number) => isUnder(byId.get(chunkId)?.path ?? "", prefix);

        let semantic: number[] = [];
        const semanticScores = new Map<number, number>();
        if (searchOptions.mode !== "bm25") {
          if (!usedEmbedder || !usedMatrix) throw new Error("el índice semántico se abrió en modo bm25: no tiene vectores cargados");
          const e0 = performance.now();
          const { vectors } = await usedEmbedder.embed([query], "query");
          timings.embedMs = performance.now() - e0;
          const s0 = performance.now();
          const top = nearest(usedMatrix, normalize(Float32Array.from(vectors[0] as Float32Array)), CANDIDATES_PER_RANKING * 2, allowed);
          timings.semanticMs = performance.now() - s0;
          semantic = top.map((t) => t.chunkId);
          for (const t of top) semanticScores.set(t.chunkId, t.score);
        }

        let keyword: number[] = [];
        const keywordScores = new Map<number, number>();
        const match = searchOptions.mode === "semantic" ? null : ftsQuery(query);
        if (match) {
          const k0 = performance.now();
          // With a path filter, ask for more and filter here (FTS5 cannot filter by path itself).
          const rows = await store.keywordSearch(snapshot.snapshotId, match, allowed ? CANDIDATES_PER_RANKING * 20 : CANDIDATES_PER_RANKING * 2);
          timings.keywordMs = performance.now() - k0;
          const kept = allowed ? rows.filter((r) => allowed(r.chunkId)) : rows;
          keyword = kept.map((r) => r.chunkId);
          for (const r of kept) keywordScores.set(r.chunkId, -r.score);
        }

        const ranked =
          searchOptions.mode === "hybrid"
            ? reciprocalRankFusion([semantic.slice(0, CANDIDATES_PER_RANKING), keyword.slice(0, CANDIDATES_PER_RANKING)])
            : searchOptions.mode === "semantic"
              ? semantic.map((chunkId) => ({ chunkId, score: semanticScores.get(chunkId) as number }))
              : keyword.map((chunkId) => ({ chunkId, score: keywordScores.get(chunkId) as number }));

        // Windows of the same definition collapse into its best one.
        const seen = new Set<string>();
        const hits: SemanticHit[] = [];
        for (const r of ranked) {
          const chunk = byId.get(r.chunkId);
          if (!chunk) continue;
          const key = chunk.symbolId ?? `${chunk.path}:${chunk.startLine}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const s = semantic.indexOf(r.chunkId);
          const k = keyword.indexOf(r.chunkId);
          hits.push({ chunk, score: r.score, semanticRank: s >= 0 ? s + 1 : null, keywordRank: k >= 0 ? k + 1 : null });
        }
        const offset = searchOptions.offset ?? 0;
        timings.totalMs = performance.now() - t0;
        return {
          mode: searchOptions.mode,
          hits: hits.slice(offset, offset + searchOptions.limit),
          total: hits.length,
          keywordQuery: match,
          timings,
        };
      },
    };
  } catch (err) {
    await store.close();
    throw err;
  }
}
