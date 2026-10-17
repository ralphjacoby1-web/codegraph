/**
 * Naming symbols for people and models (phase 8): turns what someone writes into ONE definition,
 * or says exactly why it cannot.
 *
 * Internal ids (`src/a.ts#Foo.bar:method`) are an implementation detail: an LLM does not know them
 * and should not have to. So the tools show, and accept, a readable identifier:
 *
 *     path:QualifiedName        packages/core/src/rank/rank.ts:resolveFocus
 *                               packages/core/src/refs/resolve.ts:Resolver.moduleTarget
 *
 * plus the id suffix when two definitions would otherwise share it (Java overloads
 * `App.java:App.run(int)`, Python redefinitions `a.py:f~2`). As input, these also work: a plain
 * name (`resolveFocus`), a qualified name (`Resolver.moduleTarget`), a path cut at a folder
 * boundary (`rank/rank.ts:resolveFocus`) and, silently, an internal id.
 *
 * Resolution never guesses: exact match first, then ignoring case; several matches → the
 * candidates (most important first) so the caller can pick; none → names that look alike.
 * The same logic serves the tools, the CLI's `refs --symbol` and `--focus`.
 */
import type { CodeSymbol, SymbolKind } from "./types.ts";

/** Where symbols are looked up: the index (`readerSymbolSource`) or a list in memory (`listSymbolSource`). */
export interface SymbolSource {
  /** Symbols whose name or qualified name equals `text`, best first (most important first when known). */
  byName(text: string, options: { caseSensitive: boolean }): Promise<CodeSymbol[]>;
  byId(id: string): Promise<CodeSymbol | null>;
  /** Every distinct symbol name (to suggest similar ones). */
  names(): Promise<readonly string[]>;
}

export type SymbolRefResult =
  | { status: "found"; symbol: CodeSymbol }
  /** Several definitions match: `candidates` (at most `MAX_CANDIDATES`) and how many there are. */
  | { status: "ambiguous"; candidates: CodeSymbol[]; total: number }
  /**
   * Nothing matches. `suggestions` are definitions with the same name that a path/kind filter left
   * out (`reason: "filtered"`), or with names that look alike (`reason: "similar"`).
   */
  | { status: "not-found"; reason: "filtered" | "similar" | "none"; suggestions: CodeSymbol[] };

export const MAX_CANDIDATES = 10;
const MAX_SUGGESTIONS = 5;

/** The readable identifier of a symbol: `path:` + its qualified name (+ the id suffix, if any). */
export function displayId(symbol: CodeSymbol): string {
  return `${symbol.path}:${localName(symbol)}`;
}

/** The part of the id between `path#` and `:kind`: the qualified name plus its suffix. */
function localName(symbol: CodeSymbol): string {
  const hash = symbol.id.indexOf("#");
  const colon = symbol.id.lastIndexOf(":");
  return hash !== -1 && colon > hash ? symbol.id.slice(hash + 1, colon) : symbol.qualifiedName;
}

/** What a reference says: an internal id, or an optional path plus a (qualified) name. */
export type ParsedSymbolRef = { id: string | null; path: string | null; name: string };

/** Splits "path:Name", "Name" or an internal id. Paths are normalized to "/" without "./". */
export function parseSymbolRef(input: string): ParsedSymbolRef {
  const text = input.trim();
  if (/#[^#]+:[a-z]+$/.test(text)) return { id: text, path: null, name: "" };
  const colon = text.indexOf(":");
  if (colon <= 0) return { id: null, path: null, name: text };
  const path = text.slice(0, colon).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return { id: null, path: path === "" ? null : path, name: text.slice(colon + 1).trim() };
}

/** True if `symbolPath` is `pathRef`, or ends with it at a folder boundary ("rank/rank.ts"). */
function pathMatches(symbolPath: string, pathRef: string): boolean {
  return symbolPath === pathRef || symbolPath.endsWith(`/${pathRef}`);
}

/** "App.run(int)" → "App.run"; "f~2" → "f": what is searched for (the suffix is checked after). */
function withoutSuffix(name: string): string {
  return name.replace(/(\(.*\)|~\d+)$/, "");
}

/** Resolves a reference to one symbol (see the module comment). */
export async function resolveSymbolRef(
  source: SymbolSource,
  input: string,
  options: { kind?: SymbolKind } = {},
): Promise<SymbolRefResult> {
  const ref = parseSymbolRef(input);
  if (ref.id !== null) {
    const byId = await source.byId(ref.id);
    if (byId && (!options.kind || byId.kind === options.kind)) return { status: "found", symbol: byId };
    return { status: "not-found", reason: "none", suggestions: [] };
  }
  const searched = withoutSuffix(ref.name);
  if (searched === "") return { status: "not-found", reason: "none", suggestions: [] };
  const keep = (s: CodeSymbol) =>
    (!options.kind || s.kind === options.kind) &&
    (ref.path === null || pathMatches(s.path, ref.path)) &&
    (searched === ref.name || localName(s) === ref.name || localName(s).endsWith(`.${ref.name}`));

  let matches = (await source.byName(searched, { caseSensitive: true })).filter(keep);
  if (matches.length === 0) matches = (await source.byName(searched, { caseSensitive: false })).filter(keep);
  const [only] = matches;
  if (matches.length === 1 && only) return { status: "found", symbol: only };
  if (matches.length > 1) return { status: "ambiguous", candidates: matches.slice(0, MAX_CANDIDATES), total: matches.length };

  // Nothing: maybe the name exists but the path or kind left it out…
  const sameName = await source.byName(searched, { caseSensitive: false });
  if (sameName.length > 0) return { status: "not-found", reason: "filtered", suggestions: sameName.slice(0, MAX_SUGGESTIONS) };
  // …or it is misspelled.
  const suggestions = await similarSymbols(source, searched);
  return { status: "not-found", reason: suggestions.length > 0 ? "similar" : "none", suggestions };
}

/**
 * Definitions whose names look like `text` (its last segment, for "Class.method"): first names
 * within a small edit distance (typos: "resolveFocos" → "resolveFocus"), then names that contain
 * it or are contained in it (3+ characters). One definition per name, the most important.
 */
export async function similarSymbols(source: SymbolSource, text: string): Promise<CodeSymbol[]> {
  const names = await similarNames(await source.names(), text);
  const out: CodeSymbol[] = [];
  for (const name of names) {
    const [best] = await source.byName(name, { caseSensitive: true });
    if (best) out.push(best);
  }
  return out;
}

/** The names most similar to `text`, best first (see `similarSymbols`). */
export function similarNames(names: readonly string[], text: string, limit = MAX_SUGGESTIONS): string[] {
  const query = (text.split(".").pop() ?? text).toLowerCase();
  if (query === "") return [];
  const maxDistance = query.length <= 4 ? 1 : query.length <= 8 ? 2 : 3;
  const scored: { name: string; rank: number; distance: number }[] = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    if (lower === query) continue; // would have been found
    const distance = editDistance(lower, query, maxDistance);
    if (distance <= maxDistance) {
      scored.push({ name, rank: 0, distance });
      continue;
    }
    if (query.length >= 3 && (lower.includes(query) || (lower.length >= 3 && query.includes(lower)))) {
      scored.push({ name, rank: 1, distance: Math.abs(lower.length - query.length) });
    }
  }
  scored.sort((a, b) => a.rank - b.rank || a.distance - b.distance || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return scored.slice(0, limit).map((s) => s.name);
}

/** Levenshtein distance, giving up (returning max + 1) as soon as it must exceed `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return max + 1;
    previous = current;
  }
  return previous[b.length] ?? max + 1;
}

/** A `SymbolSource` over symbols in memory (for commands that do not read the index). */
export function listSymbolSource(symbols: readonly CodeSymbol[]): SymbolSource {
  const byId = new Map(symbols.map((s) => [s.id, s]));
  const names = [...new Set(symbols.map((s) => s.name))].sort();
  return {
    async byName(text, { caseSensitive }) {
      const want = caseSensitive ? text : text.toLowerCase();
      const norm = (v: string) => (caseSensitive ? v : v.toLowerCase());
      return symbols.filter((s) => norm(s.name) === want || norm(s.qualifiedName) === want);
    },
    async byId(id) {
      return byId.get(id) ?? null;
    },
    async names() {
      return names;
    },
  };
}
