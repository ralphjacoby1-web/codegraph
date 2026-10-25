/**
 * The chunker: cuts a file into the units the semantic search embeds and returns.
 *
 * Rules (see DECISIONES-PENDIENTES.md, P1):
 * - One chunk per "unit" definition: functions, methods, constructors, classes, interfaces, enums,
 *   records, types, namespaces. Fields, constants and variables are not units: they stay inside the
 *   chunk of their container (a Django model is one chunk with its fields) or in the module-level
 *   chunk (a settings file is module-level chunks).
 * - No duplication: each line belongs to its INNERMOST unit. A class chunk has only its own lines
 *   (header, docstring, fields) with a "⋮" where its methods were; the methods have their own chunks.
 *   It is the same idea as the repo map of phase 7.
 * - Module-level code: the lines that belong to no unit.
 * - Long units are split into overlapping windows (an embedding of a 300-line function averages
 *   everything and matches nothing; local models also cut long inputs). Every window repeats the
 *   path and the definition's name, so it still says where it is.
 * - Files without a grammar (markdown, yaml…) have no symbols: they are all "module-level" windows.
 *
 * The embedded text has no line numbers on purpose: editing another part of the file shifts lines
 * but leaves the text (and so its cached vector) unchanged.
 */
import { createHash } from "node:crypto";
import { isTestCodePath } from "../map/candidates.ts";
import type { CodeSymbol, SymbolKind } from "../symbols/types.ts";
import type { Chunk, ChunkKind } from "./types.ts";

/** Bump when the chunking rules change (which chunks exist and what lines they cover). */
export const CHUNKER_VERSION = "1";
/**
 * Bump when the text sent to the embedder changes (header format, clipping) or how vectors are
 * post-processed: it is part of every chunk's hash, so old cached vectors stop matching.
 */
export const EMBED_VERSION = "1";

/** Definitions that get their own chunk. */
const UNIT_KINDS: ReadonlySet<SymbolKind> = new Set(["function", "method", "constructor", "class", "interface", "enum", "record", "type", "namespace"]);

/** Chunk size limits. ~3,000 characters ≈ 850 tokens: fits every embedding model we use. */
export const CHUNK_LIMITS = {
  /** A unit up to this many own lines (and `maxChars`) is one chunk… */
  maxSingleLines: 80,
  /** …otherwise it is cut into windows of this many lines… */
  windowLines: 60,
  /** …each sharing this many lines with the previous one (so a block cut in two is whole in one). */
  overlapLines: 10,
  maxChars: 3000,
  /** Long lines (minified code, data) are clipped to this. */
  maxLineChars: 200,
};

/** Files larger than this are not chunked (generated code, data dumps). */
export const MAX_CHUNK_FILE_BYTES = 200_000;
/** JSON files larger than this are data, not configuration. */
const MAX_JSON_BYTES = 50_000;

/** Why a file of the index is not chunked, or null if it is. */
export type ChunkSkipReason = "test" | "generated" | "too-large" | "secret";

/**
 * Whether a file goes into the semantic index. Tests, examples and fixtures are out (same rule as
 * the map: in Saleor they are more than half of the code, and the questions are about the product);
 * so are generated files (Django migrations, lockfiles, minified bundles, source maps, svg) and
 * big data files. Secrets are decided by the caller (`isSensitivePath`, which core's tools own).
 */
export function chunkSkipReason(path: string, sizeBytes: number): ChunkSkipReason | null {
  if (isTestCodePath(path)) return "test";
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (
    /(^|\/)migrations\//.test(path) ||
    /\.(lock|svg|map)$/.test(name) ||
    /\.min\.(js|css)$/.test(name) ||
    /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|uv\.lock|cargo\.lock|composer\.lock|gemfile\.lock)$/.test(name)
  ) {
    return "generated";
  }
  if (sizeBytes > MAX_CHUNK_FILE_BYTES || (name.endsWith(".json") && sizeBytes > MAX_JSON_BYTES)) return "too-large";
  return null;
}

/** Last line of a definition: ranges end exclusive, so an end at column 0 belongs to the line before. */
function lastLineOf(symbol: CodeSymbol): number {
  const { start, end } = symbol.range;
  return end.column === 0 && end.line > start.line ? end.line - 1 : end.line;
}

/** sha256 of the embed version and the text: the key of the vector cache. */
export function chunkHash(text: string): string {
  return createHash("sha256").update(`${EMBED_VERSION}\n${text}`).digest("hex");
}

/** One owner's lines (a unit, or the module level), in order, with gaps where nested units were. */
type OwnLine = { line: number; text: string; gapBefore: boolean };

/**
 * Cuts one file into chunks.
 *
 * @param path   repo path
 * @param lines  the file's lines (index 0 = line 1)
 * @param symbols the file's definitions (from the index); [] for files without a grammar
 */
export function chunkFile(path: string, lines: readonly string[], symbols: readonly CodeSymbol[]): Chunk[] {
  const units = symbols
    .filter((s) => UNIT_KINDS.has(s.kind))
    .map((s) => ({ symbol: s, start: s.range.start.line, end: Math.min(lastLineOf(s), lines.length) }))
    .filter((u) => u.start >= 1 && u.end >= u.start)
    // Outer units first (earlier start, then longer): inner ones overwrite them below.
    .sort((a, b) => a.start - b.start || b.end - a.end);

  // owner[line] = index of the innermost unit covering the line, or -1 for module-level code.
  const owner = new Int32Array(lines.length + 1).fill(-1);
  units.forEach((u, i) => owner.fill(i, u.start, u.end + 1));

  const own = new Map<number, OwnLine[]>();
  const previous = new Map<number, number>();
  for (let line = 1; line <= lines.length; line++) {
    const o = owner[line] as number;
    const list = own.get(o) ?? [];
    const last = previous.get(o);
    list.push({ line, text: lines[line - 1] ?? "", gapBefore: last !== undefined && last !== line - 1 });
    own.set(o, list);
    previous.set(o, line);
  }

  const chunks: Chunk[] = [];
  for (const [o, ownLines] of own) {
    const unit = o >= 0 ? units[o] : undefined;
    const kind: ChunkKind = unit ? unit.symbol.kind : symbols.length > 0 ? "module" : "text";
    const windows = splitWindows(ownLines);
    windows.forEach((w, i) => {
      const header = [path, unit ? `${unit.symbol.kind} ${unit.symbol.qualifiedName}${windows.length > 1 ? ` (part ${i + 1} of ${windows.length})` : ""}` : kind === "module" ? "module-level code" : "file content"];
      // A window that does not start at the definition repeats its signature (what it is a part of).
      if (unit && i > 0) header.push(unit.symbol.signature);
      const body = w.map((l, j) => `${j > 0 && l.gapBefore ? "⋮\n" : ""}${clipLine(l.text)}`);
      const text = `${header.join("\n")}\n${body.join("\n")}`;
      chunks.push({
        path,
        startLine: (w[0] as OwnLine).line,
        endLine: (w[w.length - 1] as OwnLine).line,
        symbolId: unit ? unit.symbol.id : null,
        name: unit ? unit.symbol.qualifiedName : null,
        kind,
        part: i + 1,
        parts: windows.length,
        text,
        hash: chunkHash(text),
      });
    });
  }
  return chunks.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
}

function clipLine(text: string): string {
  const t = text.replace(/\s+$/, "");
  return t.length > CHUNK_LIMITS.maxLineChars ? `${t.slice(0, CHUNK_LIMITS.maxLineChars - 1)}…` : t;
}

/**
 * Splits an owner's lines into windows. Blank lines at the edges are dropped, and an owner with no
 * code at all (only blank lines) yields nothing. Up to `maxSingleLines`/`maxChars` it is one window.
 */
function splitWindows(all: readonly OwnLine[]): OwnLine[][] {
  const runs = trimBlankRuns(all);
  if (runs.length === 0) return [];
  const chars = runs.reduce((sum, l) => sum + Math.min(l.text.length, CHUNK_LIMITS.maxLineChars) + 1, 0);
  if (runs.length <= CHUNK_LIMITS.maxSingleLines && chars <= CHUNK_LIMITS.maxChars) return [runs];

  const windows: OwnLine[][] = [];
  let start = 0;
  while (start < runs.length) {
    const w: OwnLine[] = [];
    let size = 0;
    let i = start;
    while (i < runs.length && w.length < CHUNK_LIMITS.windowLines) {
      const cost = Math.min((runs[i] as OwnLine).text.length, CHUNK_LIMITS.maxLineChars) + 1;
      if (w.length > 0 && size + cost > CHUNK_LIMITS.maxChars) break;
      w.push(runs[i] as OwnLine);
      size += cost;
      i++;
    }
    const trimmed = trimBlankRuns(w);
    if (trimmed.length > 0) windows.push(trimmed);
    if (i >= runs.length) break;
    // Next window overlaps the end of this one, but always moves forward.
    start = Math.max(start + 1, i - CHUNK_LIMITS.overlapLines);
  }
  return windows;
}

function trimBlankRuns(lines: readonly OwnLine[]): OwnLine[] {
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] as OwnLine).text.trim() === "") a++;
  while (b > a && (lines[b - 1] as OwnLine).text.trim() === "") b--;
  return lines.slice(a, b);
}
