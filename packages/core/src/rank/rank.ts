/**
 * Ranking of a snapshot (phase 6): the glue between the index and the PageRank algorithm.
 *
 * - `computeGlobalRank` runs while INDEXING: it builds the weighted graphs from the aggregated
 *   edges and computes the global PageRank, so the indexer can store both.
 * - `rankFromIndex` runs when QUERYING: the global ranking is read as stored; a personalized one
 *   (with focus) runs PageRank again over the stored weighted graph, with a teleport vector biased
 *   towards the focus. It never parses or indexes anything.
 */
import type { GraphEdge, RankScoreRow, RankWrite, SnapshotReader, StoredRankEdge } from "../store/types.ts";
import { rankGraph, sortByScore } from "./pagerank.ts";
import type { PageRankOptions, RankGraphKind } from "./types.ts";
import { buildFileRankGraph, buildSymbolRankGraph, FILE_NODE_PREFIX, pathOfNode, RANK_VERSION, type RankSymbol } from "./weights.ts";
import { readerSymbolSource } from "../store/symbolSource.ts";
import { displayId, resolveSymbolRef } from "../symbols/symbolRef.ts";

// ---- while indexing -------------------------------------------------------------------------------

/** Global ranking of both graphs, ready to be stored. */
export function computeGlobalRank(input: {
  symbolEdges: readonly GraphEdge[];
  fileEdges: readonly GraphEdge[];
  symbols: readonly RankSymbol[];
  paths: readonly string[];
}): RankWrite {
  const parents = new Map(input.symbols.map((s) => [s.id, s.containerId]));
  const symbolGraph = buildSymbolRankGraph(input.symbolEdges, input.symbols);
  const fileGraph = buildFileRankGraph(input.fileEdges, input.paths);
  const symbolScores = rankGraph(symbolGraph).scores;
  const fileScores = rankGraph(fileGraph).scores;
  const totals = totalScores(symbolScores, parents);

  const scores: RankScoreRow[] = [
    ...[...symbolScores].map(([nodeId, score]) => ({
      graph: "symbol" as const,
      nodeId,
      parentId: parents.get(nodeId) ?? null,
      score,
      totalScore: totals.get(nodeId) ?? score,
    })),
    ...[...fileScores].map(([nodeId, score]) => ({ graph: "file" as const, nodeId, parentId: null, score, totalScore: score })),
  ];
  const edges: StoredRankEdge[] = [
    ...symbolGraph.edges.map((e) => ({ ...e, graph: "symbol" as const })),
    ...fileGraph.edges.map((e) => ({ ...e, graph: "file" as const })),
  ];
  return { version: RANK_VERSION, scores, edges };
}

/**
 * A container's own score plus the scores of all its members (recursively): how much the class is
 * used, directly or through its methods. Note: it grows with the number of members, since every
 * node gets a small baseline from the teleport vector.
 */
export function totalScores(scores: ReadonlyMap<string, number>, parents: ReadonlyMap<string, string | null>): Map<string, number> {
  const totals = new Map(scores);
  for (const [id, score] of scores) {
    for (let p = parents.get(id) ?? null; p !== null; p = parents.get(p) ?? null) {
      totals.set(p, (totals.get(p) ?? 0) + score);
    }
  }
  return totals;
}

// ---- when querying --------------------------------------------------------------------------------

/** What to personalize the ranking towards: a file of the snapshot or a symbol id. */
export type RankFocus = { kind: "file" | "symbol"; id: string };

export type RankedEntry = {
  id: string;
  /** "file" for files (file graph) and for top-level code nodes ("file:<path>") of the symbol graph. */
  nodeKind: "symbol" | "file";
  score: number;
  totalScore: number;
  /** 1-based position in this ranking. */
  position: number;
  /** Global (non-personalized) score and position, for comparison. */
  globalScore: number;
  globalPosition: number;
  /** True if the node is (part of) a focus item. */
  isFocus: boolean;
};

export type RankReport = {
  graph: RankGraphKind;
  personalized: boolean;
  focus: RankFocus[];
  entries: RankedEntry[];
  /** Only for personalized rankings (they load the whole graph). */
  nodeCount: number | null;
  iterations: number | null;
  converged: boolean | null;
};

export type RankQuery = {
  /** "symbol" (default) or "file". */
  graph?: RankGraphKind;
  /** How many entries to return. Default 20. */
  top?: number;
  focus?: readonly RankFocus[];
  /**
   * Share of the teleport vector that goes to the focus (the rest is uniform over every node, so the
   * rest of the repo never drops to zero). Default 0.5.
   */
  focusWeight?: number;
  /**
   * Leave the focus nodes out of the result (they are what the user is already looking at), and
   * compute both positions — personalized and global — among the remaining nodes, so the change in
   * position shows how the REST of the repo moved. Default false.
   */
  excludeFocus?: boolean;
  pageRank?: PageRankOptions;
};

export const DEFAULT_FOCUS_WEIGHT = 0.5;

/** The stored ranking was computed with other weights (or is missing): `codegraph index` fixes it. */
export class RankVersionError extends Error {
  constructor(
    readonly stored: string | null,
    readonly expected: string,
  ) {
    super(
      `El ranking guardado en el índice es ${stored === null ? "inexistente" : `de la versión ${stored}`} (hace falta ${expected}). ` +
        "Corré: codegraph index <repo> (recalcula solo el ranking, sin reparsear)",
    );
    this.name = "RankVersionError";
  }
}

/** The stored ranking must have been computed with the current weights. */
export function assertRankVersion(reader: SnapshotReader): void {
  const stored = reader.info.rankVersion;
  if (stored !== RANK_VERSION) throw new RankVersionError(stored, RANK_VERSION);
}

function nodeKindOf(graph: RankGraphKind, id: string): "symbol" | "file" {
  return graph === "file" || id.startsWith(FILE_NODE_PREFIX) ? "file" : "symbol";
}

/** Global or personalized ranking of a snapshot, read from the index. */
export async function rankFromIndex(reader: SnapshotReader, query: RankQuery = {}): Promise<RankReport> {
  assertRankVersion(reader);
  const graph = query.graph ?? "symbol";
  const top = query.top ?? 20;
  const focus = [...(query.focus ?? [])];

  if (focus.length === 0) {
    const rows = await reader.rankScores(graph, { limit: top });
    return {
      graph,
      personalized: false,
      focus,
      nodeCount: null,
      iterations: null,
      converged: null,
      entries: rows.map((r, i) => ({
        id: r.nodeId,
        nodeKind: nodeKindOf(graph, r.nodeId),
        score: r.score,
        totalScore: r.totalScore,
        position: i + 1,
        globalScore: r.score,
        globalPosition: i + 1,
        isFocus: false,
      })),
    };
  }

  // Personalized: PageRank again over the stored weighted graph, with a biased teleport vector.
  const [all, edges] = await Promise.all([reader.rankScores(graph), reader.rankEdges(graph)]);
  const parents = new Map(all.map((r) => [r.nodeId, r.parentId]));
  const nodes = all.map((r) => r.nodeId).sort();

  const focusNodes = focus.map((f) => nodesOfFocus(f, graph, nodes));
  const focusSet = new Set(focusNodes.flat());
  const shown = (id: string) => !(query.excludeFocus && focusSet.has(id));
  const global = new Map(all.filter((r) => shown(r.nodeId)).map((r, i) => [r.nodeId, { score: r.score, position: i + 1 }]));
  const weight = query.focusWeight ?? DEFAULT_FOCUS_WEIGHT;
  const personalization = new Map<string, number>();
  for (const id of nodes) personalization.set(id, (1 - weight) / nodes.length);
  const items = focusNodes.filter((list) => list.length > 0);
  for (const list of items) {
    // Every focus item gets the same share, split among its nodes (a file: its symbols + its node).
    for (const id of list) personalization.set(id, (personalization.get(id) ?? 0) + weight / items.length / list.length);
  }

  const result = rankGraph({ nodes, edges }, { ...query.pageRank, personalization });
  const totals = totalScores(result.scores, parents);
  const entries = sortByScore(result.scores)
    .filter(([id]) => shown(id))
    .slice(0, top)
    .map(([id, score], i) => ({
      id,
      nodeKind: nodeKindOf(graph, id),
      score,
      totalScore: totals.get(id) ?? score,
      position: i + 1,
      globalScore: global.get(id)?.score ?? 0,
      globalPosition: global.get(id)?.position ?? all.length,
      isFocus: focusSet.has(id),
    }));
  return {
    graph,
    personalized: true,
    focus,
    entries,
    nodeCount: nodes.length,
    iterations: result.iterations,
    converged: result.converged,
  };
}

/** Nodes of a graph that a focus item stands for. */
function nodesOfFocus(focus: RankFocus, graph: RankGraphKind, nodes: readonly string[]): string[] {
  if (graph === "file") {
    const path = focus.kind === "file" ? focus.id : pathOfNode(focus.id);
    return nodes.includes(path) ? [path] : [];
  }
  if (focus.kind === "symbol") return nodes.includes(focus.id) ? [focus.id] : [];
  return nodes.filter((id) => pathOfNode(id) === focus.id);
}

/**
 * Interprets a user's `--focus` argument: a file path of the snapshot, or a symbol as accepted by
 * `resolveSymbolRef` (name, `Class.method`, `path:Name`, id). Ambiguous or unknown symbols throw
 * an error that lists the candidates or similar names.
 */
export async function resolveFocus(reader: SnapshotReader, arg: string): Promise<RankFocus> {
  const asPath = arg.replace(/\\/g, "/").replace(/^\.\//, "");
  if (await reader.file(asPath)) return { kind: "file", id: asPath };
  const found = await resolveSymbolRef(readerSymbolSource(reader), arg);
  if (found.status === "found") return { kind: "symbol", id: found.symbol.id };
  if (found.status === "ambiguous") {
    const list = found.candidates.map((s) => `  ${displayId(s)}`).join("\n");
    throw new Error(`"${arg}" es ambiguo (${found.total} definiciones), usá una de estas:\n${list}`);
  }
  const similar = found.suggestions.length > 0 ? `. ¿Quisiste decir…?\n${found.suggestions.map((s) => `  ${displayId(s)}`).join("\n")}` : "";
  throw new Error(`"${arg}" no es un archivo ni un símbolo del índice${similar}`);
}
