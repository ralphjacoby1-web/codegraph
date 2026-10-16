/**
 * Candidates of the repo map: the ranked symbols, best first, in the exact order the map takes them.
 *
 * The ranking of phase 6 says how important each symbol is for the reference graph. The map adjusts
 * that order with two factors, because "referenced a lot" is not the same as "explains the repo":
 * - a symbol that is not exported counts half: it is an implementation detail of its file (the
 *   prototype map of this repo showed internal helpers like `str` or `git`);
 * - test, example and fixture code counts 0.2 (`tests: "down"`): test helpers are used by every
 *   test, so they rank high, but they say little about what the code does.
 * Some kinds never go in: non-exported constants, variables and fields (noise), and the "file:"
 * nodes of the graph (top-level code, not a definition).
 *
 * The ranking is read in pages (a big repo has hundreds of thousands of nodes) and re-sorted with a
 * "lazy merge": since every factor is <= 1, a node's map score is never above its PageRank score.
 * So once a page is read, any candidate already seen whose map score is above the last score of the
 * page can be emitted: nothing still unread can beat it. Only as much of the ranking is read as the
 * map needs.
 *
 * The order does not depend on the token budget: that is what makes the map monotonic (a bigger
 * budget takes a longer prefix of the same sequence).
 */
import { rankFromIndex, type RankFocus } from "../rank/rank.ts";
import { FILE_NODE_PREFIX, isTestPath, pathOfNode } from "../rank/weights.ts";
import type { SnapshotReader } from "../store/types.ts";
import type { CodeSymbol, SymbolKind } from "../symbols/types.ts";
import type { TestCodeMode } from "./types.ts";

/** A symbol that may go in the map, with its PageRank score and the score after the map's factors. */
export type MapCandidate = { symbol: CodeSymbol; score: number; mapScore: number };

/** Kinds that give the "shape" of the code: they always qualify. */
const STRUCTURE_KINDS: ReadonlySet<SymbolKind> = new Set<SymbolKind>([
  "class",
  "interface",
  "enum",
  "record",
  "type",
  "namespace",
  "function",
  "method",
  "constructor",
]);

/** Kinds that qualify only if exported: public constants and fields are API, private ones are noise. */
const VALUE_KINDS: ReadonlySet<SymbolKind> = new Set<SymbolKind>(["constant", "variable", "field"]);

/** Score factors of the map (see the module comment). */
export const MAP_FACTORS = { notExported: 0.5, testCode: 0.2 } as const;

/** Directories of support code that is not a test but plays the same role: examples and fixtures. */
const SUPPORT_PATH = /(^|\/)(examples?|fixtures?|__fixtures__|__mocks__|testdata|test-data)\//;

/** Tests (same rule as the ranking's `isTestPath`), examples and fixtures. */
export function isTestCodePath(path: string): boolean {
  return isTestPath(path) || SUPPORT_PATH.test(path);
}

/** The factor a symbol's score is multiplied by in the map, or null if it does not qualify. */
export function mapFactor(symbol: CodeSymbol, tests: TestCodeMode): number | null {
  if (VALUE_KINDS.has(symbol.kind) ? !symbol.exported : !STRUCTURE_KINDS.has(symbol.kind)) return null;
  let factor = symbol.exported ? 1 : MAP_FACTORS.notExported;
  if (tests !== "include" && isTestCodePath(symbol.path)) {
    if (tests === "exclude") return null;
    factor *= MAP_FACTORS.testCode;
  }
  return factor;
}

/** "src\\store\\" → "src/store"; "." or "" → null (the whole repo). */
export function normalizeMapPath(path: string | undefined): string | null {
  if (path === undefined) return null;
  const normalized = path.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return normalized === "" || normalized === "." ? null : normalized;
}

/** True if `path` is the directory/file `dir` or is under it ("src/a" does not contain "src/ab.ts"). */
export function isUnderPath(path: string, dir: string | null): boolean {
  return dir === null || path === dir || path.startsWith(`${dir}/`);
}

export type CandidateOptions = {
  focus: readonly RankFocus[];
  focusWeight?: number;
  path: string | null;
  tests: TestCodeMode;
  /** Ranked nodes per page. */
  pageSize?: number;
};

/** Counters the stream updates while it runs (for the map's stats). */
export type CandidateProgress = { nodesRead: number };

const DEFAULT_PAGE_SIZE = 500;

/** A node of the ranking: symbol id (or "file:" node) and its PageRank score. */
type RankedNode = { id: string; score: number };

/**
 * The map's candidates, best first (by map score, ties by id). Deterministic: same index and
 * options, same sequence. Stops when the ranking runs out; the caller stops it earlier by breaking.
 */
export async function* mapCandidates(
  reader: SnapshotReader,
  options: CandidateOptions,
  progress: CandidateProgress = { nodesRead: 0 },
): AsyncGenerator<MapCandidate> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const pages = options.focus.length > 0
    ? personalizedRanking(reader, options.focus, options.focusWeight, pageSize)
    : storedRanking(reader, options.path, pageSize);
  const heap = new CandidateHeap();

  for await (const page of pages) {
    progress.nodesRead += page.length;
    const wanted = page.filter((n) => !n.id.startsWith(FILE_NODE_PREFIX) && isUnderPath(pathOfNode(n.id), options.path));
    const symbols = await reader.symbolsById(wanted.map((n) => n.id));
    for (const node of wanted) {
      const symbol = symbols.get(node.id);
      const factor = symbol ? mapFactor(symbol, options.tests) : null;
      if (symbol && factor !== null) heap.push({ symbol, score: node.score, mapScore: node.score * factor });
    }
    // Every unread node has a PageRank score <= the last one of this page, and a map score <= that.
    const ceiling = page[page.length - 1]?.score ?? 0;
    for (let top = heap.peek(); top && top.mapScore > ceiling; top = heap.peek()) {
      heap.pop();
      yield top;
    }
  }
  for (let top = heap.pop(); top; top = heap.pop()) yield top;
}

/**
 * The global ranking, as stored by the indexer, in pages. With a path filter, the store narrows the
 * rows by id prefix (coarse: "src/a" also matches "src/ab.ts"; `mapCandidates` applies the exact rule).
 */
async function* storedRanking(reader: SnapshotReader, path: string | null, pageSize: number): AsyncGenerator<RankedNode[]> {
  for (let offset = 0; ; offset += pageSize) {
    const rows = await reader.rankScores("symbol", { limit: pageSize, offset, ...(path === null ? {} : { pathPrefix: path }) });
    if (rows.length > 0) yield rows.map((r) => ({ id: r.nodeId, score: r.score }));
    if (rows.length < pageSize) return;
  }
}

/**
 * A personalized ranking (PageRank again over the stored graph, towards the focus), in pages. The
 * focus nodes are left out: they are what the user already has in front of them.
 */
async function* personalizedRanking(
  reader: SnapshotReader,
  focus: readonly RankFocus[],
  focusWeight: number | undefined,
  pageSize: number,
): AsyncGenerator<RankedNode[]> {
  const report = await rankFromIndex(reader, {
    focus,
    excludeFocus: true,
    top: Number.MAX_SAFE_INTEGER,
    ...(focusWeight === undefined ? {} : { focusWeight }),
  });
  for (let i = 0; i < report.entries.length; i += pageSize) {
    yield report.entries.slice(i, i + pageSize).map((e) => ({ id: e.id, score: e.score }));
  }
}

/** True if `a` goes before `b`: higher map score first, ties by id (determinism). */
function before(a: MapCandidate, b: MapCandidate): boolean {
  return a.mapScore !== b.mapScore ? a.mapScore > b.mapScore : a.symbol.id < b.symbol.id;
}

/** Binary max-heap of candidates (the ones read but not emitted yet). */
class CandidateHeap {
  private readonly items: MapCandidate[] = [];

  peek(): MapCandidate | undefined {
    return this.items[0];
  }

  push(item: MapCandidate): void {
    const items = this.items;
    items.push(item);
    // Sift up: swap with the parent while the item should go before it.
    for (let i = items.length - 1; i > 0; ) {
      const parent = (i - 1) >> 1;
      if (!before(items[i]!, items[parent]!)) break;
      [items[i], items[parent]] = [items[parent]!, items[i]!];
      i = parent;
    }
  }

  pop(): MapCandidate | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (items.length === 0 || last === undefined) return top;
    items[0] = last;
    // Sift down: swap with the best child while that child should go first.
    for (let i = 0; ; ) {
      const left = 2 * i + 1;
      const right = left + 1;
      let best = i;
      if (left < items.length && before(items[left]!, items[best]!)) best = left;
      if (right < items.length && before(items[right]!, items[best]!)) best = right;
      if (best === i) break;
      [items[i], items[best]] = [items[best]!, items[i]!];
      i = best;
    }
    return top;
  }
}
