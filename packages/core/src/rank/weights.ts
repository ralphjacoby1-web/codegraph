/**
 * Edge weights: from aggregated reference edges to the weighted graphs PageRank runs on.
 *
 * For every source → target pair:
 *   strength   = Σ over (kind, strategy) groups of √count
 *                (sublinear: 50 calls to the same function weigh ≈7, not 50, so one heavy user
 *                cannot dominate the ranking by itself)
 *   confidence = average of kindConfidence × strategyConfidence, weighted by √count
 *
 * Two contextual factors also multiply the confidence (see DEFAULT_RANK_WEIGHTS): references between
 * symbols of the SAME file count half — they are internal plumbing, and PageRank otherwise "funnels"
 * a function's whole score into the one tiny helper it calls (Aider avoids this by ignoring
 * same-file references altogether) —, and references from test files (factor kept at 1).
 *
 * And these edges are dropped:
 * - recursion (a symbol referencing itself) and references from a member to its own container
 *   (a method using its own class): they say nothing about how much the thing is used from outside,
 *   and recursion would trap score in a self-loop;
 * - an `import` edge when the same file also has another edge (call, type, use…) to the same
 *   target: it is the same dependency counted twice. Imports with no other use stay (barrel files
 *   that only re-export, side-effect imports).
 *
 * Why confidence instead of just multiplying the weight: PageRank normalizes the weights of each
 * node's outgoing edges, so multiplying every edge of a node by 0.3 changes nothing. With
 * confidence, an edge transmits only that fraction of its share and the rest leaks back to the
 * teleport vector, so a low-confidence edge really transmits less, whatever else the node has.
 */
import type { RefKind, ResolutionStrategy } from "../refs/types.ts";
import type { GraphEdge } from "../store/types.ts";
import type { RankEdge, RankGraph } from "./types.ts";

/**
 * Bump when the weights or graph rules change: indexes with another version must recompute their
 * stored ranking (`codegraph index` does it without re-parsing).
 */
export const RANK_VERSION = "2";

/**
 * How much each resolution strategy is trusted. Strategies with no target (`ambiguous`,
 * `unresolved`, `external`) never reach the symbol graph; 0 drops them anywhere else.
 */
export const STRATEGY_CONFIDENCE: Readonly<Record<ResolutionStrategy, number>> = {
  local: 1,
  import: 1,
  member: 1,
  package: 1,
  name: 0.25, // heuristic: "the only method with that name"
  ambiguous: 0,
  unresolved: 0,
  external: 0,
};

/**
 * How much each kind of reference says about importance. Type references (annotations, generics,
 * `new`) count less: central types are mentioned everywhere and would otherwise bury the functions
 * that do the work (measured on this repo: with 1.0, the top 8 were all types).
 */
export const KIND_CONFIDENCE: Readonly<Record<RefKind, number>> = {
  call: 1,
  use: 1,
  extends: 1,
  implements: 1,
  import: 1,
  type: 0.3,
};

/** Everything that decides edge confidence (see the file header). */
export type RankWeights = {
  strategy: Readonly<Record<ResolutionStrategy, number>>;
  kind: Readonly<Record<RefKind, number>>;
  /** Extra factor for references between two symbols of the SAME file (internal plumbing). */
  sameFile: number;
  /** Extra factor for references made from test files (tests use helpers and fixtures heavily). */
  fromTest: number;
};

export const DEFAULT_RANK_WEIGHTS: RankWeights = {
  strategy: STRATEGY_CONFIDENCE,
  kind: KIND_CONFIDENCE,
  // Measured on this repo and on express: internal same-file plumbing (a getter used by every
  // method of its class, a wrapper around a single helper) was funneling score to tiny helpers.
  sameFile: 0.5,
  // Kept at 1: penalizing tests pushed down real public APIs that tests exercise (parseSource).
  fromTest: 1,
};

/** Common test file conventions: tests/, __tests__/, *.test.ts, *.spec.js, test_*.py, *_test.py, *Test.java. */
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.py$|Tests?\.java$/;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** Prefix of file nodes in the symbol graph (sources of top-level references). */
export const FILE_NODE_PREFIX = "file:";

/** Path of a symbol id ("src/a.ts#Foo:class" → "src/a.ts") or of a file node. */
export function pathOfNode(id: string): string {
  if (id.startsWith(FILE_NODE_PREFIX)) return id.slice(FILE_NODE_PREFIX.length);
  const hash = id.indexOf("#");
  return hash === -1 ? id : id.slice(0, hash);
}

/** What the symbol graph needs to know about each symbol. */
export type RankSymbol = { id: string; containerId: string | null };

/**
 * Weighted symbol graph: one node per symbol plus one per file with top-level references.
 */
export function buildSymbolRankGraph(
  edges: readonly GraphEdge[],
  symbols: readonly RankSymbol[],
  weights: RankWeights = DEFAULT_RANK_WEIGHTS,
): RankGraph {
  const container = new Map(symbols.map((s) => [s.id, s.containerId]));
  const isAncestor = (candidate: string, of: string): boolean => {
    for (let c = container.get(of) ?? null; c !== null; c = container.get(c) ?? null) {
      if (c === candidate) return true;
    }
    return false;
  };
  const nodes = new Set(symbols.map((s) => s.id));
  const weighted = weightEdges(
    weights,
    edges.flatMap((e) => {
      const from = e.fromKind === "file" ? FILE_NODE_PREFIX + e.from : e.from;
      if (from === e.to) return []; // recursion
      if (e.fromKind === "symbol" && isAncestor(e.to, e.from)) return []; // member → own container
      if (!nodes.has(e.to)) return [];
      return [{ ...e, from, sourceFile: pathOfNode(from), targetFile: pathOfNode(e.to) }];
    }),
  );
  for (const e of weighted) nodes.add(e.from);
  return { nodes: [...nodes].sort(compare), edges: weighted };
}

/** Weighted file graph: one node per file of the snapshot. */
export function buildFileRankGraph(
  edges: readonly GraphEdge[],
  paths: readonly string[],
  weights: RankWeights = DEFAULT_RANK_WEIGHTS,
): RankGraph {
  const nodes = new Set(paths);
  const weighted = weightEdges(
    weights,
    edges.filter((e) => e.from !== e.to && nodes.has(e.from) && nodes.has(e.to)).map((e) => ({ ...e, sourceFile: e.from, targetFile: e.to })),
  );
  return { nodes: [...nodes].sort(compare), edges: weighted };
}

/** Applies the import de-duplication, strength and confidence (see the file header). */
function weightEdges(weights: RankWeights, edges: readonly (GraphEdge & { sourceFile: string; targetFile: string })[]): RankEdge[] {
  // Targets that each source FILE reaches through something other than an import.
  const usedOtherwise = new Set<string>();
  for (const e of edges) if (e.kind !== "import") usedOtherwise.add(`${e.sourceFile}\u0000${e.to}`);

  const pairs = new Map<string, { from: string; to: string; strength: number; weightedConfidence: number }>();
  for (const e of edges) {
    if (e.kind === "import" && usedOtherwise.has(`${e.sourceFile}\u0000${e.to}`)) continue;
    const confidence =
      weights.kind[e.kind] *
      weights.strategy[e.strategy] *
      (e.sourceFile === e.targetFile ? weights.sameFile : 1) *
      (isTestPath(e.sourceFile) ? weights.fromTest : 1);
    if (confidence <= 0) continue;
    const strength = Math.sqrt(e.count);
    const key = `${e.from}\u0000${e.to}`;
    const pair = pairs.get(key) ?? { from: e.from, to: e.to, strength: 0, weightedConfidence: 0 };
    pair.strength += strength;
    pair.weightedConfidence += strength * confidence;
    pairs.set(key, pair);
  }
  return [...pairs.values()]
    .map((p) => ({ from: p.from, to: p.to, strength: p.strength, confidence: p.weightedConfidence / p.strength }))
    .sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
