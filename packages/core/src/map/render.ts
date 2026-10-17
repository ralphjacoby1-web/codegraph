/**
 * Rendering of the repo map: pure functions from chosen symbols to text.
 *
 * Format, one block per file (files in map order, lines in source order):
 *
 *     packages/core/src/store/types.ts:
 *     ⋮
 *      166│export interface SnapshotReader
 *      168│  symbol(id: string): Promise<CodeSymbol | null>
 *         │    » Many symbols in one go (id → symbol); ids that do not exist are simply absent.
 *     ⋮
 *
 * - `166│` is the 1-based line where the definition starts: the model (or a tool) can go read it.
 * - Indentation shows nesting: members under their class. A chosen method always comes with the
 *   header of its class ("context"), so it never appears orphaned.
 * - `⋮` marks definitions of the file that were left out (as in Aider): there is more there.
 * - `»` lines are docs (only with `docs`).
 *
 * Every line depends only on its own symbol (not on its neighbors). That is what lets the map
 * builder know the cost of a line before rendering, and bound the cost of the whole map by the sum
 * of its lines.
 */
import type { CodeSymbol } from "../symbols/types.ts";
import type { MapFile, MapSymbol } from "./types.ts";

/** Marks elided definitions. */
export const ELISION = "⋮";

/** Width of the line-number column (wider numbers just push the line). */
const LINE_WIDTH = 4;
/** Max length of a rendered signature. */
const MAX_SIGNATURE = 140;
/** Max length of the value of a type alias (`type X = …`): its shape is worth some room. */
const MAX_TYPE_VALUE = 100;
/** Max length of the value of a constant, variable or field (`X = …`). */
const MAX_VALUE = 60;

export function fileHeader(path: string): string {
  return `${path}:`;
}

export function symbolLine(symbol: CodeSymbol, depth: number): string {
  return `${String(symbol.range.start.line).padStart(LINE_WIDTH)}│${"  ".repeat(depth)}${mapSignature(symbol)}`;
}

export function docLine(doc: string, depth: number): string {
  return `${" ".repeat(LINE_WIDTH)}│${"  ".repeat(depth)}  » ${doc}`;
}

/**
 * The signature shortened for the map. Values are what costs the most and says the least
 * (`const X = new Set([...])`): they are cut after a few characters. Type aliases keep more,
 * because their value IS the type (`type Range = { start: Position; end: Position }`).
 */
export function mapSignature(symbol: CodeSymbol): string {
  const signature = tidySignature(symbol.signature);
  const maxValue = symbol.kind === "type" ? MAX_TYPE_VALUE : ["constant", "variable", "field"].includes(symbol.kind) ? MAX_VALUE : null;
  const eq = signature.indexOf(" = ");
  if (maxValue !== null && eq !== -1) {
    const value = signature.slice(eq + 3);
    return truncate(`${signature.slice(0, eq + 3)}${truncate(value, maxValue)}`, MAX_SIGNATURE);
  }
  return truncate(signature, MAX_SIGNATURE);
}

/** Parameter lists written one per line come collapsed as "( a, b, )": tidied to "(a, b)". */
export function tidySignature(signature: string): string {
  return signature.replace(/\(\s+/g, "(").replace(/,?\s+\)/g, ")");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Nesting level of a symbol: how many containers it has (containers are in the same file). */
export function depthOf(symbol: CodeSymbol, byId: ReadonlyMap<string, CodeSymbol>): number {
  let depth = 0;
  for (let c = symbol.containerId; c !== null; c = byId.get(c)?.containerId ?? null) depth++;
  return depth;
}

/** The containers of a symbol, outermost first. */
export function containersOf(symbol: CodeSymbol, byId: ReadonlyMap<string, CodeSymbol>): CodeSymbol[] {
  const chain: CodeSymbol[] = [];
  for (let c = symbol.containerId; c !== null; ) {
    const container = byId.get(c);
    if (!container) break;
    chain.unshift(container);
    c = container.containerId;
  }
  return chain;
}

/** A symbol chosen by rank, in the order it was chosen. */
export type ChosenSymbol = { symbol: CodeSymbol; score: number; mapScore: number };

/**
 * Lays out the map for a list of chosen symbols (in choice order):
 * - files in order of their first chosen symbol (so, by importance);
 * - in each file, the chosen symbols plus their containers as context, in source order;
 * - `⋮` before a shown line if definitions were skipped since the previous one, and at the end of
 *   the file if the last definitions were skipped.
 * `fileSymbols` has every symbol of each file involved, in source order (`symbolsInFile`).
 */
export function layoutMap(
  chosen: readonly ChosenSymbol[],
  fileSymbols: ReadonlyMap<string, readonly CodeSymbol[]>,
  options: { docs: boolean },
): { text: string; files: MapFile[] } {
  // Which ids each file shows, and why.
  const shownByFile = new Map<string, Map<string, { order: number; entry: ChosenSymbol } | null>>();
  chosen.forEach((entry, i) => {
    const { path } = entry.symbol;
    const shown = shownByFile.get(path) ?? new Map<string, { order: number; entry: ChosenSymbol } | null>();
    shownByFile.set(path, shown);
    const byId = new Map((fileSymbols.get(path) ?? []).map((s) => [s.id, s]));
    for (const container of containersOf(entry.symbol, byId)) if (!shown.has(container.id)) shown.set(container.id, null);
    shown.set(entry.symbol.id, { order: i + 1, entry });
  });

  const lines: string[] = [];
  const files: MapFile[] = [];
  for (const [path, shown] of shownByFile) {
    const all = fileSymbols.get(path) ?? [];
    const byId = new Map(all.map((s) => [s.id, s]));
    const file: MapFile = { path, symbols: [] };
    lines.push(fileHeader(path));
    let skipped = false;
    for (const symbol of all) {
      if (!shown.has(symbol.id)) {
        skipped = true;
        continue;
      }
      if (skipped) lines.push(ELISION);
      skipped = false;
      const why = shown.get(symbol.id) ?? null;
      const depth = depthOf(symbol, byId);
      const doc = options.docs && why !== null ? symbol.doc : null;
      lines.push(symbolLine(symbol, depth));
      if (doc !== null) lines.push(docLine(doc, depth));
      file.symbols.push(toMapSymbol(symbol, depth, doc, why));
    }
    if (skipped) lines.push(ELISION);
    files.push(file);
  }
  return { text: lines.map((l) => `${l}\n`).join(""), files };
}

function toMapSymbol(symbol: CodeSymbol, depth: number, doc: string | null, why: { order: number; entry: ChosenSymbol } | null): MapSymbol {
  return {
    id: symbol.id,
    kind: symbol.kind,
    qualifiedName: symbol.qualifiedName,
    line: symbol.range.start.line,
    depth,
    signature: mapSignature(symbol),
    doc,
    reason: why === null ? "context" : "rank",
    score: why?.entry.score ?? null,
    mapScore: why?.entry.mapScore ?? null,
    order: why?.order ?? null,
  };
}
