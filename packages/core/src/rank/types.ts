/**
 * Types of the ranking (phase 6).
 *
 * A "rank graph" is the reference graph already weighted and ready for PageRank. Each edge has:
 * - `strength`: how much the source uses the target (√ of the number of references, summed per kind);
 * - `confidence` in (0, 1]: how much we trust that use (a heuristic `name` match, or a type
 *   annotation, transmit less than a call resolved through an import).
 * Strength decides how a node SPLITS its score among its targets; confidence decides how much of
 * each share is really TRANSMITTED (the rest "leaks" back to the teleport vector).
 */

/** Which graph: symbols (functions, classes…, plus one node per file for top-level code) or files. */
export type RankGraphKind = "symbol" | "file";

export type RankEdge = {
  from: string;
  to: string;
  strength: number;
  confidence: number;
};

export type RankGraph = {
  /** Node ids, sorted (the order makes the computation deterministic). */
  nodes: string[];
  /** Edges sorted by (from, to), at most one per pair. */
  edges: RankEdge[];
};

export type PageRankOptions = {
  /** Probability of following an edge instead of teleporting. Default 0.85. */
  damping?: number;
  /** Stop when the L1 change between iterations is below this. Default 1e-9. */
  tolerance?: number;
  /** Hard limit on iterations. Default 100. */
  maxIterations?: number;
  /**
   * Teleport (personalization) weights per node id. Missing nodes get 0; it is normalized to sum 1.
   * Omitted (or all zero): uniform. Dangling nodes and leaked mass are redistributed by this vector.
   */
  personalization?: ReadonlyMap<string, number>;
};

export type PageRankResult = {
  /** Score per node, in the graph's node order. Sums to 1. */
  scores: Map<string, number>;
  iterations: number;
  converged: boolean;
};
