/**
 * Ranking helpers: nearest vectors by brute force, and Reciprocal Rank Fusion (RRF).
 *
 * Brute force: with unit-length vectors, cosine similarity is just the dot product, so scoring
 * every chunk is one pass over a Float32Array (25k chunks × 1024 dimensions ≈ 25M multiply-adds,
 * tens of milliseconds in JS). No approximate index is needed at this size; it is the simplest
 * thing that works, and it is exact.
 *
 * RRF: the semantic and the keyword rankings have scores on different scales (a cosine near 0.6
 * vs a BM25 near -12), so they cannot be added. RRF uses only the POSITIONS:
 * score(chunk) = Σ over rankings of 1 / (k + rank), with k = 60 (the value of the original paper,
 * Cormack et al. 2009, and the usual default). A chunk near the top of both lists beats one at the
 * top of only one; k softens the difference between rank 1 and rank 2.
 */
import type { VectorMatrix } from "./types.ts";

export const RRF_K = 60;

/** Scales a vector to length 1 (in place) and returns it. A zero vector is left as is. */
export function normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += (v[i] as number) * (v[i] as number);
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] = (v[i] as number) / norm;
  return v;
}

/**
 * The `limit` chunks most similar to `query` (unit length), best first. `allowed`, if given, keeps
 * only those chunk ids (a `path` filter).
 */
export function nearest(matrix: VectorMatrix, query: Float32Array, limit: number, allowed?: (chunkId: number) => boolean): { chunkId: number; score: number }[] {
  const { dims, data, chunkIds } = matrix;
  if (query.length !== dims) throw new Error(`the query vector has ${query.length} dimensions and the stored ones ${dims}: they come from different models`);
  const top: { chunkId: number; score: number }[] = [];
  for (let row = 0; row < chunkIds.length; row++) {
    const chunkId = chunkIds[row] as number;
    if (allowed && !allowed(chunkId)) continue;
    let dot = 0;
    const offset = row * dims;
    for (let i = 0; i < dims; i++) dot += (data[offset + i] as number) * (query[i] as number);
    if (top.length < limit) {
      top.push({ chunkId, score: dot });
      if (top.length === limit) top.sort((a, b) => b.score - a.score);
    } else if (dot > (top[limit - 1] as { score: number }).score) {
      // Insert in order (limit is small, ~50): cheaper than sorting all the scores.
      let i = limit - 1;
      while (i > 0 && (top[i - 1] as { score: number }).score < dot) i--;
      top.splice(i, 0, { chunkId, score: dot });
      top.pop();
    }
  }
  return top.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
}

/**
 * Fuses rankings (lists of chunk ids, best first) with RRF. Ties are broken by the best single
 * rank, then by chunk id, so the result is deterministic.
 */
export function reciprocalRankFusion(rankings: readonly (readonly number[])[], k = RRF_K): { chunkId: number; score: number }[] {
  const scores = new Map<number, { score: number; best: number }>();
  for (const ranking of rankings) {
    ranking.forEach((chunkId, i) => {
      const entry = scores.get(chunkId) ?? { score: 0, best: Number.POSITIVE_INFINITY };
      entry.score += 1 / (k + i + 1);
      entry.best = Math.min(entry.best, i);
      scores.set(chunkId, entry);
    });
  }
  return [...scores]
    .sort((a, b) => b[1].score - a[1].score || a[1].best - b[1].best || a[0] - b[0])
    .map(([chunkId, { score }]) => ({ chunkId, score }));
}
