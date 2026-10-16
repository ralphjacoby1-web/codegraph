/**
 * Types of the repo map (phase 7).
 *
 * A repo map is a compact text view of a repository for an LLM: the most important files and the
 * signatures of their most important symbols (no bodies), chosen by the ranking of phase 6 and cut
 * to fit a token budget. The idea comes from Aider's repo map. Besides the text, `buildRepoMap`
 * returns the same content as data, so adapters (CLI, tools, MCP) never have to parse the text.
 */
import type { RankFocus } from "../rank/rank.ts";
import type { SymbolKind } from "../symbols/types.ts";

/**
 * Counts the tokens of a text. Injectable because every model has its own tokenizer; the default
 * (`approxTokens`) is a cheap approximation that overestimates on purpose.
 */
export type TokenCounter = (text: string) => number;

/**
 * What to do with test, example and fixture code:
 * - "down" (default): keep it, with its score multiplied by a small factor (it rarely explains the
 *   repo, but in a repo that is mostly tests it is still better than nothing);
 * - "exclude": leave it out;
 * - "include": treat it like any other code.
 */
export type TestCodeMode = "include" | "down" | "exclude";

export type RepoMapOptions = {
  /** Token budget for the map text. Default 1024. */
  tokens?: number;
  /**
   * Personalize the ranking towards these files/symbols (what the user is working on). The focus
   * itself is left out of the map: it is already in front of the model.
   */
  focus?: readonly RankFocus[];
  /** Share of the teleport vector that goes to the focus (see `RankQuery.focusWeight`). */
  focusWeight?: number;
  /** Only symbols under this directory (or this exact file), as a repo path ("src/store"). */
  path?: string;
  /** Add each chosen symbol's doc (first sentence) under its signature. Default false. */
  docs?: boolean;
  /** Default "down". */
  tests?: TestCodeMode;
  /** Default `approxTokens`. */
  countTokens?: TokenCounter;
};

/** One line of the map: a symbol, chosen by rank or shown as context. */
export type MapSymbol = {
  id: string;
  kind: SymbolKind;
  qualifiedName: string;
  /** 1-based line where the symbol starts. */
  line: number;
  /** Nesting level (0 = top level, 1 = member of a class…). */
  depth: number;
  /** The signature as rendered (shortened for the map). */
  signature: string;
  /** The doc line shown under the signature (only with `docs`, and only for chosen symbols). */
  doc: string | null;
  /**
   * Why it is in the map: chosen by its rank, or only as "context" (the header of the class of a
   * chosen method, so the method does not appear without its class).
   */
  reason: "rank" | "context";
  /** PageRank score (global or personalized). Null for context lines. */
  score: number | null;
  /** Score after the map's factors (non-exported, test code); the order symbols were chosen in. */
  mapScore: number | null;
  /** 1-based order in which the symbol was chosen. Null for context lines. */
  order: number | null;
};

/** One file of the map, with its lines in source order. */
export type MapFile = { path: string; symbols: MapSymbol[] };

export type RepoMapStats = {
  /** The budget it was built for. */
  budget: number;
  /** `countTokens(text)`: always <= budget. */
  tokens: number;
  fileCount: number;
  /** Symbols chosen by rank. */
  symbolCount: number;
  /** Extra lines shown only as context (container headers). */
  contextCount: number;
  /** mapScore of the last symbol that fit (the cut-off), or null if none did. */
  lastScore: number | null;
  /** True if some candidate did not fit (the map was cut by the budget, not by running out of symbols). */
  truncated: boolean;
  /** Ranked nodes read from the index to build the map. */
  nodesRead: number;
  personalized: boolean;
  focus: RankFocus[];
  /** The `path` filter, normalized, or null. */
  path: string | null;
  ms: number;
};

export type RepoMap = {
  /** The map, ready to put in a prompt. Empty if nothing fits. */
  text: string;
  /** The same content as data, files in map order. */
  files: MapFile[];
  stats: RepoMapStats;
};
