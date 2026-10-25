/**
 * `embedRepo`: builds the semantic index of a repo's CURRENT index snapshot (phase 11).
 *
 * It is an indexing operation, separate from querying (like `indexRepo`): `codegraph embed` runs it,
 * the tools only read. It never indexes either: it reads the existing index (symbols and file
 * hashes) and fails with `IndexNotFoundError` if there is none.
 *
 * Steps:
 * 1. Fingerprint the index snapshot (path + content hash of every file).
 * 2. Chunk every eligible file (`chunkFile`), reading it from disk. A file whose content no longer
 *    matches the index is skipped (its line numbers would be wrong) and reported.
 * 3. Write the chunks and their keyword index, unless a snapshot with that fingerprint already exists.
 * 4. Embed only the chunks whose text has no vector for this model yet, in batches; each batch is
 *    saved as soon as it arrives. Interrupted (Ctrl+C, network error, budget) → the next run
 *    resumes where it stopped: the cache is by text hash.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { openIndex } from "../indexing/openIndex.ts";
import { approxTokens } from "../map/tokens.ts";
import type { IndexedFile } from "../store/types.ts";
import { openSqliteVectorStore, semanticDbPath } from "../store/sqlite/vectorStore.ts";
import type { CodeSymbol } from "../symbols/types.ts";
import { isSensitivePath } from "../tools/repoFiles.ts";
import { chunkFile, chunkSkipReason, CHUNKER_VERSION, EMBED_VERSION, type ChunkSkipReason } from "./chunks.ts";
import type { Chunk, EmbeddingProvider } from "./types.ts";

export type EmbedOptions = {
  /** The model to embed with. Null: only chunks + keyword index (BM25 works, semantic does not). */
  embedder: EmbeddingProvider | null;
  /** Index database (default: the one `codegraph index` uses). */
  dbPath?: string;
  cacheDir?: string;
  /** Rewrite the chunks even if this snapshot was already chunked (vectors still come from the cache). */
  rebuild?: boolean;
  /** Only count what would be embedded and estimate the cost: writes nothing, calls no model. */
  dryRun?: boolean;
  /** Stop before embedding more than this many estimated tokens (a cost guard); the rest stays pending. */
  maxTokens?: number;
  signal?: AbortSignal;
  onProgress?: (p: EmbedProgress) => void;
  /** How many semantic snapshots per repo to keep. */
  keepSnapshots?: number;
};

export type EmbedProgress =
  | { stage: "chunked"; files: number; chunks: number }
  | { stage: "embedding"; done: number; total: number; tokens: number };

export type EmbedResult = {
  repoId: string;
  commit: string;
  semanticDbPath: string;
  model: string | null;
  chunkerVersion: string;
  embedVersion: string;
  files: { chunked: number; skipped: Record<ChunkSkipReason | "stale" | "unreadable", number> };
  chunks: number;
  /** Characters of all chunk texts (what an embedding model reads). */
  chunkChars: number;
  /** True if the chunks of this snapshot were already stored (only missing vectors were computed). */
  reusedSnapshot: boolean;
  vectors: {
    /** Chunks whose text already had a vector of this model (cache hits). */
    cached: number;
    /** Embedded in this run. */
    embedded: number;
    /** Still missing (dry run, token cap, or interrupted). */
    pending: number;
    /** Tokens sent: reported by the provider when it says, else estimated with `approxTokens`. */
    tokens: number;
    /** Estimated tokens of what was (or, in a dry run, would be) embedded. */
    estimatedTokens: number;
  };
  /** US$: tokens × the provider's price (0 for local models). */
  costUsd: number;
  /** Paths skipped because they changed since indexing. */
  stalePaths: string[];
  timings: { chunkMs: number; writeMs: number; embedMs: number; totalMs: number };
  semanticDbBytes: number;
  stoppedBy: "done" | "dry-run" | "max-tokens" | "aborted";
};

/** sha256 of the index snapshot's files: the identity of what the semantic index was built from. */
export function filesFingerprint(files: readonly IndexedFile[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\0${f.hash}\n`);
  return h.digest("hex");
}

/** Reads the eligible files of an index snapshot and cuts them into chunks. */
export async function buildChunks(
  repoPath: string,
  files: readonly IndexedFile[],
  symbols: readonly CodeSymbol[],
): Promise<{ chunks: Chunk[]; chunked: number; skipped: EmbedResult["files"]["skipped"]; stalePaths: string[] }> {
  const byPath = new Map<string, CodeSymbol[]>();
  for (const s of symbols) {
    const list = byPath.get(s.path) ?? [];
    list.push(s);
    byPath.set(s.path, list);
  }
  const skipped: EmbedResult["files"]["skipped"] = { test: 0, generated: 0, "too-large": 0, secret: 0, stale: 0, unreadable: 0 };
  const stalePaths: string[] = [];
  const chunks: Chunk[] = [];
  let chunked = 0;
  const root = await fs.realpath(repoPath);
  const eligible = files.filter((f) => {
    const reason: ChunkSkipReason | null = isSensitivePath(f.path) ? "secret" : chunkSkipReason(f.path, f.sizeBytes);
    if (reason) skipped[reason]++;
    return reason === null;
  });
  // Read 32 files at a time (one by one is much slower on Windows), keep the index's order.
  for (let i = 0; i < eligible.length; i += 32) {
    const batch = eligible.slice(i, i + 32);
    const contents = await Promise.all(
      batch.map(async (f) => {
        try {
          const absolute = await fs.realpath(path.join(root, ...f.path.split("/")));
          if (absolute !== root && !absolute.startsWith(root + path.sep)) return null; // a link out of the repo
          return await fs.readFile(absolute);
        } catch {
          return null;
        }
      }),
    );
    batch.forEach((f, j) => {
      const bytes = contents[j];
      if (!bytes) {
        skipped.unreadable++;
        return;
      }
      if (createHash("sha256").update(bytes).digest("hex") !== f.hash) {
        skipped.stale++;
        stalePaths.push(f.path);
        return;
      }
      const lines = bytes.toString("utf8").split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      chunks.push(...chunkFile(f.path, lines, byPath.get(f.path) ?? []));
      chunked++;
    });
  }
  return { chunks, chunked, skipped, stalePaths };
}

export async function embedRepo(repo: string, options: EmbedOptions): Promise<EmbedResult> {
  const started = performance.now();
  const opened = await openIndex(repo, {
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
  });
  const vectorsFile = semanticDbPath(opened.dbPath);
  let store: ReturnType<typeof openSqliteVectorStore> | null = null;
  try {
    const files = await opened.reader.files();
    const symbols = await opened.reader.allSymbols();
    const fingerprint = filesFingerprint(files);

    const t0 = performance.now();
    const built = await buildChunks(opened.repoPath, files, symbols);
    const chunkMs = performance.now() - t0;
    options.onProgress?.({ stage: "chunked", files: built.chunked, chunks: built.chunks.length });

    const model = options.embedder?.id ?? null;
    const exists = (await fs.stat(vectorsFile).catch(() => null)) !== null;
    if (!options.dryRun || exists) store = openSqliteVectorStore(vectorsFile, options.dryRun ? "read" : "write");

    const t1 = performance.now();
    let snapshot = store ? await store.findSnapshot(opened.repo.repoId, fingerprint) : null;
    const reusedSnapshot = snapshot !== null && !options.rebuild;
    if (!options.dryRun && (!snapshot || options.rebuild) && store) {
      snapshot = await store.writeSnapshot({
        repoId: opened.repo.repoId,
        commit: opened.commit,
        fingerprint,
        chunks: built.chunks,
        keepSnapshots: options.keepSnapshots ?? 3,
      });
    }
    const writeMs = performance.now() - t1;

    // Distinct texts without a vector of this model (two identical chunks share one vector).
    const byHash = new Map<string, string>();
    for (const c of built.chunks) byHash.set(c.hash, c.text);
    const cachedHashes = model && store ? await store.embeddedHashes(model, [...byHash.keys()]) : new Set<string>();
    const missing = [...byHash].filter(([hash]) => !cachedHashes.has(hash)).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const estimatedAll = missing.reduce((sum, [, text]) => sum + approxTokens(text), 0);

    const result: EmbedResult = {
      repoId: opened.repo.repoId,
      commit: opened.commit,
      semanticDbPath: vectorsFile,
      model,
      chunkerVersion: CHUNKER_VERSION,
      embedVersion: EMBED_VERSION,
      files: { chunked: built.chunked, skipped: built.skipped },
      chunks: built.chunks.length,
      chunkChars: built.chunks.reduce((sum, c) => sum + c.text.length, 0),
      reusedSnapshot,
      vectors: { cached: built.chunks.filter((c) => cachedHashes.has(c.hash)).length, embedded: 0, pending: model ? missing.length : 0, tokens: 0, estimatedTokens: model ? estimatedAll : 0 },
      costUsd: 0,
      stalePaths: built.stalePaths,
      timings: { chunkMs, writeMs, embedMs: 0, totalMs: 0 },
      semanticDbBytes: store?.sizeBytes() ?? 0,
      stoppedBy: options.dryRun ? "dry-run" : "done",
    };
    if (options.dryRun || !options.embedder || !store) {
      result.costUsd = model ? (estimatedAll / 1e6) * (options.embedder?.pricePerMillionTokens ?? 0) : 0;
      result.timings.totalMs = performance.now() - started;
      return result;
    }

    // Embed the missing texts in batches; each batch is saved before the next one is asked for.
    const embedder = options.embedder;
    const t2 = performance.now();
    let estimatedDone = 0;
    let doneTexts = 0;
    for (let i = 0; i < missing.length; i += embedder.maxBatch) {
      if (options.signal?.aborted) {
        result.stoppedBy = "aborted";
        break;
      }
      const batch = missing.slice(i, i + embedder.maxBatch);
      const batchTokens = batch.reduce((sum, [, text]) => sum + approxTokens(text), 0);
      if (options.maxTokens !== undefined && estimatedDone + batchTokens > options.maxTokens) {
        result.stoppedBy = "max-tokens";
        break;
      }
      const out = await embedder.embed(
        batch.map(([, text]) => text),
        "document",
        options.signal,
      );
      if (out.vectors.length !== batch.length) throw new Error(`el modelo devolvió ${out.vectors.length} vectores para ${batch.length} textos`);
      await store.putEmbeddings(
        embedder.id,
        batch.map(([hash], j) => ({ hash, vector: out.vectors[j] as Float32Array })),
      );
      estimatedDone += batchTokens;
      doneTexts += batch.length;
      result.vectors.tokens += out.tokens ?? batchTokens;
      options.onProgress?.({ stage: "embedding", done: doneTexts, total: missing.length, tokens: result.vectors.tokens });
    }
    // Every chunk whose text got a vector now (identical texts count once per chunk).
    const embeddedHashes = new Set(missing.slice(0, doneTexts).map(([hash]) => hash));
    result.vectors.embedded = built.chunks.filter((c) => embeddedHashes.has(c.hash)).length;
    result.vectors.pending = missing.length - doneTexts;
    result.costUsd = (result.vectors.tokens / 1e6) * embedder.pricePerMillionTokens;
    result.timings.embedMs = performance.now() - t2;
    result.timings.totalMs = performance.now() - started;
    result.semanticDbBytes = store.sizeBytes();
    return result;
  } finally {
    await store?.close();
    await opened.store.close();
  }
}
