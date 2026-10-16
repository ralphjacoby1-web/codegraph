/**
 * PageRank by power iteration, in plain TypeScript (no dependencies).
 *
 * The idea: a "random surfer" starts on some node and, at each step, with probability `damping`
 * follows one of the node's outgoing edges, or otherwise jumps ("teleports") to a node chosen from
 * the personalization vector. A node's score is the fraction of time the surfer spends on it in the
 * long run: nodes that many important nodes point to score high.
 *
 * Power iteration computes that by starting from the teleport vector and repeatedly moving all the
 * probability one step along the edges, until it stops changing.
 *
 * Two kinds of probability have nowhere to go along edges, and both are sent back through the
 * teleport vector so the scores always sum to 1:
 * - DANGLING nodes (no outgoing edges): all their mass;
 * - LEAKED mass: an edge with confidence c transmits only c of its share (see `rank/types.ts`).
 */
import type { PageRankOptions, PageRankResult, RankGraph } from "./types.ts";

export function rankGraph(graph: RankGraph, options: PageRankOptions = {}): PageRankResult {
  const damping = options.damping ?? 0.85;
  const tolerance = options.tolerance ?? 1e-9;
  const maxIterations = options.maxIterations ?? 100;
  const n = graph.nodes.length;
  if (n === 0) return { scores: new Map(), iterations: 0, converged: true };

  const index = new Map(graph.nodes.map((id, i) => [id, i]));
  const teleport = teleportVector(graph.nodes, options.personalization);

  // Compressed adjacency ("CSR"): the edges of node u are targets[start[u] .. start[u+1]).
  // `probability` already includes strength normalization and confidence; `leak[u]` is the rest.
  const outCount = new Int32Array(n);
  const totalStrength = new Float64Array(n);
  for (const e of graph.edges) {
    const u = index.get(e.from);
    if (u === undefined || !index.has(e.to) || e.strength <= 0) continue;
    outCount[u]!++;
    totalStrength[u]! += e.strength;
  }
  const start = new Int32Array(n + 1);
  for (let u = 0; u < n; u++) start[u + 1] = start[u]! + outCount[u]!;
  const targets = new Int32Array(start[n]!);
  const probability = new Float64Array(start[n]!);
  const leak = new Float64Array(n);
  const cursor = Int32Array.from(start.subarray(0, n));
  for (const e of graph.edges) {
    const u = index.get(e.from);
    const v = index.get(e.to);
    if (u === undefined || v === undefined || e.strength <= 0) continue;
    const confidence = Math.min(1, Math.max(0, e.confidence));
    const k = cursor[u]!++;
    targets[k] = v;
    probability[k] = (e.strength / totalStrength[u]!) * confidence;
  }
  for (let u = 0; u < n; u++) {
    let sent = 0;
    for (let k = start[u]!; k < start[u + 1]!; k++) sent += probability[k]!;
    leak[u] = outCount[u] === 0 ? 1 : Math.max(0, 1 - sent); // dangling nodes "leak" everything
  }

  let scores = Float64Array.from(teleport);
  let next = new Float64Array(n);
  let iterations = 0;
  let converged = false;
  while (iterations < maxIterations) {
    iterations++;
    next.fill(0);
    // Mass that does not travel along an edge: the (1 - damping) teleport, plus dangling and leaked mass.
    let pool = 1 - damping;
    for (let u = 0; u < n; u++) {
      const mass = scores[u]! * damping;
      pool += mass * leak[u]!;
      for (let k = start[u]!; k < start[u + 1]!; k++) next[targets[k]!]! += mass * probability[k]!;
    }
    let diff = 0;
    for (let v = 0; v < n; v++) {
      next[v]! += pool * teleport[v]!;
      diff += Math.abs(next[v]! - scores[v]!);
    }
    [scores, next] = [next, scores];
    if (diff < tolerance) {
      converged = true;
      break;
    }
  }

  // Remove the tiny floating-point drift so the scores sum to exactly ~1.
  let sum = 0;
  for (let v = 0; v < n; v++) sum += scores[v]!;
  return {
    scores: new Map(graph.nodes.map((id, i) => [id, scores[i]! / sum])),
    iterations,
    converged,
  };
}

/** The personalization weights as a probability vector over the nodes (uniform if none given). */
function teleportVector(nodes: readonly string[], personalization?: ReadonlyMap<string, number>): Float64Array {
  const n = nodes.length;
  const vector = new Float64Array(n);
  let sum = 0;
  if (personalization) {
    nodes.forEach((id, i) => {
      const w = Math.max(0, personalization.get(id) ?? 0);
      vector[i] = w;
      sum += w;
    });
  }
  if (sum === 0) return vector.fill(1 / n);
  for (let i = 0; i < n; i++) vector[i]! /= sum;
  return vector;
}

/** Nodes sorted by score (descending), ties broken by id so the order is always the same. */
export function sortByScore(scores: ReadonlyMap<string, number>): [string, number][] {
  return [...scores].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
