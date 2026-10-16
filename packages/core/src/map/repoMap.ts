/**
 * The repo map (phase 7): the most important files and signatures of a repo, within a token budget.
 *
 * How it is built:
 * 1. Candidates come from the ranking (global, or personalized towards a focus) adjusted by the
 *    map's factors, in a fixed order (`candidates.ts`).
 * 2. They are taken one by one while they fit. The cost of each one is known BEFORE rendering: the
 *    lines it adds (its own, plus the headers of its containers and of its file if they are new),
 *    each counted separately, plus a reserve for the `⋮` lines it could cause. The sum is an UPPER
 *    BOUND of the cost of the rendered map, as long as the counter is subadditive
 *    (count(a + b) <= count(a) + count(b), true for `approxTokens` and in practice for real
 *    tokenizers).
 * 3. The first candidate that does not fit ends the map: nothing after it is tried, even if it
 *    would fit. Skipping would break monotonicity: with a bigger budget the big candidate fits and
 *    may leave out a small one that the smaller budget had taken.
 *
 * Result: the map never exceeds the budget, and a bigger budget always includes everything a
 * smaller one did (it takes a longer prefix of the same sequence). Aider instead binary-searches the
 * number of symbols and renders each try: that gets closer to the budget, but its render is not
 * monotonic (adding a symbol can remove a `⋮`), so neither is the result.
 *
 * It only reads the index: it never parses or indexes.
 */
import { assertRankVersion } from "../rank/rank.ts";
import type { SnapshotReader } from "../store/types.ts";
import type { CodeSymbol } from "../symbols/types.ts";
import { mapCandidates, normalizeMapPath, type CandidateProgress } from "./candidates.ts";
import { containersOf, depthOf, docLine, ELISION, fileHeader, layoutMap, symbolLine, type ChosenSymbol } from "./render.ts";
import { approxTokens } from "./tokens.ts";
import type { RepoMap, RepoMapOptions } from "./types.ts";

export const DEFAULT_MAP_TOKENS = 1024;

/** Builds the repo map of a snapshot. Deterministic: same index and options, same map. */
export async function buildRepoMap(reader: SnapshotReader, options: RepoMapOptions = {}): Promise<RepoMap> {
  const started = performance.now();
  assertRankVersion(reader);
  const budget = options.tokens ?? DEFAULT_MAP_TOKENS;
  if (!Number.isInteger(budget) || budget < 0) throw new Error(`El presupuesto de tokens tiene que ser un entero >= 0 (vino ${budget})`);
  const count = options.countTokens ?? approxTokens;
  const docs = options.docs ?? false;
  const path = normalizeMapPath(options.path);
  const focus = [...(options.focus ?? [])];

  // ---- 1-3. choose: candidates in order, while the upper bound of the cost fits ----
  /** Symbols of every file touched, in source order (to find containers, depth and gaps). */
  const fileSymbols = new Map<string, CodeSymbol[]>();
  const fileIndex = new Map<string, Map<string, CodeSymbol>>();
  /** Ids that already have a line (chosen or context). */
  const shown = new Set<string>();
  const chosen: ChosenSymbol[] = [];
  const lineCost = (line: string) => count(`${line}\n`);
  const elisionCost = lineCost(ELISION);
  const progress: CandidateProgress = { nodesRead: 0 };
  let used = 0;
  let truncated = false;

  const candidates = mapCandidates(
    reader,
    { focus, path, tests: options.tests ?? "down", ...(options.focusWeight === undefined ? {} : { focusWeight: options.focusWeight }) },
    progress,
  );
  for await (const candidate of candidates) {
    const { symbol } = candidate;
    let byId = fileIndex.get(symbol.path);
    const newFile = byId === undefined;
    if (byId === undefined) {
      const symbols = await reader.symbolsInFile(symbol.path);
      byId = new Map(symbols.map((s) => [s.id, s]));
      fileSymbols.set(symbol.path, symbols);
      fileIndex.set(symbol.path, byId);
    }

    // The file header and one trailing `⋮` per new file; per new line, the line and the `⋮` that
    // could go before it.
    let cost = newFile ? lineCost(fileHeader(symbol.path)) + elisionCost : 0;
    const added: string[] = [];
    for (const s of [...containersOf(symbol, byId), symbol]) {
      if (shown.has(s.id)) continue;
      cost += lineCost(symbolLine(s, depthOf(s, byId))) + elisionCost;
      added.push(s.id);
    }
    if (docs && symbol.doc !== null) cost += lineCost(docLine(symbol.doc, depthOf(symbol, byId)));

    if (used + cost > budget) {
      truncated = true;
      break;
    }
    used += cost;
    for (const id of added) shown.add(id);
    chosen.push(candidate);
  }

  // ---- render, and check the real count ----
  let layout = layoutMap(chosen, fileSymbols, { docs });
  // Safety net: the bound above holds for subadditive counters (like the default one). For one that
  // is not, drop symbols from the end until the real count fits.
  while (chosen.length > 0 && count(layout.text) > budget) {
    chosen.pop();
    truncated = true;
    layout = layoutMap(chosen, fileSymbols, { docs });
  }

  const symbols = layout.files.flatMap((f) => f.symbols);
  return {
    text: layout.text,
    files: layout.files,
    stats: {
      budget,
      tokens: count(layout.text),
      fileCount: layout.files.length,
      symbolCount: chosen.length,
      contextCount: symbols.filter((s) => s.reason === "context").length,
      lastScore: chosen[chosen.length - 1]?.mapScore ?? null,
      truncated,
      nodesRead: progress.nodesRead,
      personalized: focus.length > 0,
      focus,
      path,
      ms: performance.now() - started,
    },
  };
}
