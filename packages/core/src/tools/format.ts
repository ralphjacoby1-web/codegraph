/**
 * Text helpers shared by the tools: a size budget, line numbering, clipping, and the standard
 * texts for ambiguous and unknown symbols.
 *
 * Shape of every response: a first line that summarizes (what was found, how many), the body,
 * and closing notes in brackets (truncation and how to continue, stale files). The notes are
 * where the model learns how to refine: a page offset, a narrower path, a line range.
 */
import { tidySignature } from "../map/render.ts";
import type { TokenCounter } from "../map/types.ts";
import { displayId, type SymbolRefResult } from "../symbols/symbolRef.ts";
import type { CodeSymbol, SymbolKind } from "../symbols/types.ts";
import { ToolError } from "./types.ts";

/**
 * Accumulates a response under a token budget. Blocks (a match with its lines, a file header…)
 * go in whole or not at all. The cost of a block is the sum of its lines counted one by one: like
 * the repo map, an upper bound of the real count for subadditive counters. A reserve is kept for
 * the closing notes.
 */
export class TextBudget {
  private readonly lines: string[] = [];
  private used = 0;

  constructor(
    private readonly count: TokenCounter,
    private readonly max: number,
    private readonly reserve = 150,
  ) {}

  /** Adds the block if it fits in the budget; returns false (adding nothing) if not. */
  tryAdd(block: readonly string[]): boolean {
    const cost = block.reduce((sum, line) => sum + this.count(`${line}\n`), 0);
    if (this.used + cost > this.max - this.reserve) return false;
    this.lines.push(...block);
    this.used += cost;
    return true;
  }

  /** Adds the block even if it does not fit (headers: a response without them makes no sense). */
  add(block: readonly string[]): void {
    this.lines.push(...block);
    this.used += block.reduce((sum, line) => sum + this.count(`${line}\n`), 0);
  }

  /** The response: the lines, then the notes (each one already in brackets). */
  text(notes: readonly string[] = []): string {
    return [...this.lines, ...notes].join("\n");
  }
}

/**
 * A location as the model should cite it: `path:12` or `path:12-30`. Every tool that shows code
 * prints its locations in this form, so a citation is copied, not assembled: in the first live
 * runs a small model given "lines 12-30" under a separate path header wrote "(lines 12-30)", a
 * bare file name, or the `path:Name` identifier — all useless as citations.
 */
export function location(path: string, start: number, end = start): string {
  return end > start ? `${path}:${start}-${end}` : `${path}:${start}`;
}

/** "  218│code": right-aligned line number, a bar, the line as is. */
export function numbered(line: number, width: number, text: string): string {
  return `${String(line).padStart(width)}│${text}`;
}

/**
 * Cuts a long line to `max` characters with "…". With `around`, the window keeps that column
 * visible (a match in a minified file).
 */
export function clip(text: string, max: number, around = 0): string {
  if (text.length <= max) return text;
  const start = Math.max(0, Math.min(around - Math.floor(max / 3), text.length - max));
  const body = text.slice(start, start + max - 2);
  return `${start > 0 ? "…" : ""}${body}${start + max - 2 < text.length ? "…" : ""}`;
}

/** Last line of a symbol: ranges end exclusive, so an end at column 0 belongs to the line before. */
export function lastLine(symbol: CodeSymbol): number {
  const { start, end } = symbol.range;
  return end.column === 0 && end.line > start.line ? end.line - 1 : end.line;
}

/** One line describing a definition: identifier, kind, line and (clipped) signature. */
export function symbolSummary(symbol: CodeSymbol, signatureMax = 120): string {
  return `${displayId(symbol)}  ${symbol.kind}  L${symbol.range.start.line}  ${clip(tidySignature(symbol.signature), signatureMax)}`;
}

/** Every symbol kind, as accepted by the `kind` arguments. */
export const SYMBOL_KINDS = [
  "class",
  "interface",
  "enum",
  "record",
  "type",
  "namespace",
  "function",
  "method",
  "constructor",
  "field",
  "constant",
  "variable",
] as const satisfies readonly SymbolKind[];
// Compile-time check: SYMBOL_KINDS lists every SymbolKind (this fails to compile if one is missing).
const allKindsListed: Exclude<SymbolKind, (typeof SYMBOL_KINDS)[number]> extends never ? true : never = true;
void allKindsListed;

/** Kinds that contain other definitions (code_get_symbol shows their members in concise mode). */
export const CONTAINER_KINDS: ReadonlySet<SymbolKind> = new Set(["class", "interface", "enum", "record", "namespace"]);

/**
 * The text for a reference that did not resolve to exactly one symbol: the candidates to choose
 * from (not an error: the model just has to pick), or similar names (an empty result).
 */
export function unresolvedSymbolText(input: string, result: Exclude<SymbolRefResult, { status: "found" }>, argName = "symbol"): string {
  if (result.status === "ambiguous") {
    const more = result.total - result.candidates.length;
    return [
      `"${input}" matches ${result.total} definitions. Call again with one of these as \`${argName}\`:`,
      ...result.candidates.map((s) => `  ${symbolSummary(s, 90)}`),
      ...(more > 0 ? [`[${more} more not shown. Narrow it with a path: "<path>:${input}", or with \`kind\`.]`] : []),
    ].join("\n");
  }
  if (result.status === "not-found" && result.reason === "filtered") {
    return [
      `No definition "${input}" with that path or kind. Definitions with that name:`,
      ...result.suggestions.map((s) => `  ${symbolSummary(s, 90)}`),
    ].join("\n");
  }
  return [
    `No definition named "${input}" in the index.`,
    ...(result.suggestions.length > 0 ? ["Similar names:", ...result.suggestions.map((s) => `  ${symbolSummary(s, 90)}`)] : []),
    "[To search by part of a name use code_find_symbol; for text that is not a definition (strings, comments) use code_grep.]",
  ].join("\n");
}

/** Same as `unresolvedSymbolText`, as an error (for arguments that must name one symbol, like `focus`). */
export function unresolvedSymbolError(input: string, result: Exclude<SymbolRefResult, { status: "found" }>, argName: string): ToolError {
  const [first, ...rest] = unresolvedSymbolText(input, result, argName).split("\n");
  return new ToolError(`\`${argName}\`: ${first ?? ""}`, rest.join("\n"));
}
