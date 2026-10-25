/**
 * Expected locations: where the code that answers a question is, and whether the agent got there.
 *
 * Two measures, both read from the transcript without any LLM:
 * - touched: the location appeared in the result of some tool call (the agent SAW that code, or at
 *   least its location in a listing). Tools print locations as `path:line` / `path:start-end`
 *   (phase 9), so they can be read back from the results' text; find_symbol rows
 *   (`path:Name  kind  L12`) count too. The map preloaded in the first message does not count: it
 *   is given, not found.
 * - cited: a VALID citation of the answer falls on the location.
 *
 * A location is a whole file, a line range, or a symbol; a symbol is resolved to its line range
 * with the index of the pinned commit, so a typo in the dataset is an error, not a silent 0.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { extractCitations, type Transcript } from "@codegraph/agent";
import type { CodeSymbol, SnapshotReader } from "@codegraph/core";
import type { ExpectedLocation } from "./dataset.ts";

/** A location of the dataset with its lines known (`start: null` = the whole file). */
export type ResolvedLocation = { label: string; path: string; start: number | null; end: number | null };

/** A location seen in a tool result or cited in an answer. */
export type SeenLocation = { path: string; start: number; end: number };

/**
 * Resolves the expected locations of a case against an index: the file must be indexed, a symbol
 * must exist exactly once (by qualified name, else by name; `kind` narrows), and a line range must
 * fit in the file as it is on disk at that commit. Problems are returned, not thrown, so a dry run
 * can list all of them at once.
 */
export async function resolveExpected(
  locations: readonly ExpectedLocation[],
  index: { reader: SnapshotReader; repoPath: string },
): Promise<{ resolved: ResolvedLocation[]; problems: string[] }> {
  const resolved: ResolvedLocation[] = [];
  const problems: string[] = [];
  for (const loc of locations) {
    const file = await index.reader.file(loc.path);
    if (!file) {
      problems.push(`${loc.path}: no está en el índice de ese commit`);
      continue;
    }
    if (loc.symbol) {
      const inFile = await index.reader.symbolsInFile(loc.path);
      const byKind = (s: CodeSymbol) => !loc.kind || s.kind === loc.kind;
      let matches = inFile.filter((s) => s.qualifiedName === loc.symbol && byKind(s));
      if (matches.length === 0) matches = inFile.filter((s) => s.name === loc.symbol && byKind(s));
      if (matches.length !== 1) {
        const names = matches.length > 1 ? matches.map((s) => `${s.qualifiedName} (${s.kind}, L${s.range.start.line})`) : similarNames(inFile, loc.symbol);
        problems.push(
          `${loc.path}: el símbolo "${loc.symbol}"${loc.kind ? ` (${loc.kind})` : ""} ${matches.length > 1 ? "es ambiguo" : "no existe"}${names.length > 0 ? `: ${names.join(", ")}` : ""}`,
        );
        continue;
      }
      const s = matches[0] as CodeSymbol;
      resolved.push({ label: `${loc.path}:${loc.symbol}`, path: loc.path, start: s.range.start.line, end: lastLine(s) });
      continue;
    }
    if (loc.lines) {
      const text = await fs.readFile(path.join(index.repoPath, ...loc.path.split("/")), "utf8").catch(() => null);
      const count = text === null ? 0 : text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
      if (loc.lines.end > count) {
        problems.push(`${loc.path}: las líneas ${loc.lines.start}-${loc.lines.end} no existen (el archivo tiene ${count})`);
        continue;
      }
      resolved.push({ label: `${loc.path}:${loc.lines.start}-${loc.lines.end}`, path: loc.path, start: loc.lines.start, end: loc.lines.end });
      continue;
    }
    resolved.push({ label: loc.path, path: loc.path, start: null, end: null });
  }
  return { resolved, problems };
}

/** Last line of a symbol: ranges end exclusive, so an end at column 0 belongs to the line before. */
function lastLine(symbol: CodeSymbol): number {
  const { start, end } = symbol.range;
  return end.column === 0 && end.line > start.line ? end.line - 1 : end.line;
}

/** Names in the file that contain the asked one or are contained by it (for the error message). */
function similarNames(inFile: readonly CodeSymbol[], wanted: string): string[] {
  const w = wanted.toLowerCase();
  return inFile
    .filter((s) => s.qualifiedName.toLowerCase().includes(w) || w.includes(s.name.toLowerCase()))
    .slice(0, 5)
    .map((s) => `${s.qualifiedName} (${s.kind})`);
}

/** grep context lines: `path-12- code`. */
const CONTEXT_LINE = /^([\w./@-]*\w\.[A-Za-z0-9]+)-(\d+)- /gm;
/** find_symbol and candidate rows: `path:Name  kind[, exported]  L12  signature`. */
const SYMBOL_ROW = /(?:^|\s)((?:[\w.@-]+\/)*[\w.@-]*\w\.[A-Za-z0-9]+):\S+ {2}[a-z]+(?:, exported)? {2}L(\d+)\b/gm;

/** Every location that appeared in the results of the run's tool calls (errors and skipped calls left out). */
export function toolLocations(transcript: Pick<Transcript, "toolCalls">): SeenLocation[] {
  const seen: SeenLocation[] = [];
  for (const call of transcript.toolCalls) {
    if (call.isError || call.skipped) continue;
    const text = call.resultText;
    for (const c of extractCitations(text)) seen.push({ path: c.path, start: c.startLine, end: c.endLine });
    for (const m of text.matchAll(CONTEXT_LINE)) seen.push({ path: m[1] as string, start: Number(m[2]), end: Number(m[2]) });
    for (const m of text.matchAll(SYMBOL_ROW)) seen.push({ path: m[1] as string, start: Number(m[2]), end: Number(m[2]) });
  }
  return seen;
}

/** The valid citations of the answer, as locations (their path already resolved to the indexed file). */
export function citedLocations(transcript: Pick<Transcript, "citations">): SeenLocation[] {
  return transcript.citations.filter((c) => c.valid && c.path !== null).map((c) => ({ path: c.path as string, start: c.startLine, end: c.endLine }));
}

/** Does a seen location fall on an expected one? Same file, and overlapping lines (any line, for a whole file). */
export function overlaps(expected: ResolvedLocation, seen: SeenLocation): boolean {
  if (expected.path !== seen.path) return false;
  if (expected.start === null || expected.end === null) return true;
  return seen.start <= expected.end && seen.end >= expected.start;
}

/** Which expected locations a set of seen locations covers. */
export function covered(expected: readonly ResolvedLocation[], seen: readonly SeenLocation[]): string[] {
  return expected.filter((e) => seen.some((s) => overlaps(e, s))).map((e) => e.label);
}
