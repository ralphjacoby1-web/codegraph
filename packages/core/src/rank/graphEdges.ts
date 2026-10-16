/**
 * Aggregation of resolved references into graph edges, in memory.
 *
 * It produces exactly what `SnapshotReader.symbolGraph()` / `fileGraph()` return from the database
 * (the end-to-end test checks it), but from the references the indexer already has in memory, so
 * the ranking can be computed while indexing without querying the database it is about to write.
 */
import type { ResolvedReference } from "../refs/types.ts";
import type { GraphEdge } from "../store/types.ts";

/**
 * - symbol graph: references with a target symbol; the source is the symbol they are made from, or
 *   the file path for top-level references (`fromKind: "file"`);
 * - file graph: references with a target file other than their own file.
 * Both are grouped by (from, to, kind, strategy) with a count, and sorted.
 */
export function graphEdgesFromReferences(refs: readonly ResolvedReference[]): { symbolEdges: GraphEdge[]; fileEdges: GraphEdge[] } {
  const symbolGroups = new Map<string, GraphEdge>();
  const fileGroups = new Map<string, GraphEdge>();
  const bump = (groups: Map<string, GraphEdge>, edge: Omit<GraphEdge, "count">) => {
    const key = `${edge.fromKind}\u0000${edge.from}\u0000${edge.to}\u0000${edge.kind}\u0000${edge.strategy}`;
    const existing = groups.get(key);
    if (existing) existing.count++;
    else groups.set(key, { ...edge, count: 1 });
  };
  for (const r of refs) {
    if (r.targetId !== null) {
      const fromFile = r.fromSymbolId === null;
      bump(symbolGroups, {
        from: fromFile ? r.path : (r.fromSymbolId as string),
        fromKind: fromFile ? "file" : "symbol",
        to: r.targetId,
        kind: r.kind,
        strategy: r.strategy,
      });
    }
    if (r.targetPath !== null && r.targetPath !== r.path) {
      bump(fileGroups, { from: r.path, fromKind: "file", to: r.targetPath, kind: r.kind, strategy: r.strategy });
    }
  }
  return { symbolEdges: sortEdges([...symbolGroups.values()]), fileEdges: sortEdges([...fileGroups.values()]) };
}

/** Deterministic order: by from, to, kind, strategy. */
export function sortEdges(edges: GraphEdge[]): GraphEdge[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return edges.sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind) || cmp(a.strategy, b.strategy) || cmp(a.fromKind, b.fromKind));
}
