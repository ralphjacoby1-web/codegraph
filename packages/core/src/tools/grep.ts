/**
 * code_grep: text search over the indexed files, literal by default or with a regular expression.
 *
 * Design, from measurements on microsoft/TypeScript (67,451 files, 216 MB):
 * - Reading the files is the cost: one by one takes 25-35 s on Windows; 64 at a time, 1.5-4 s.
 *   Searching what was read takes 0.1-0.5 s. So files are read concurrently, in path order.
 * - A literal search checks each whole file with `includes` first and only splits files that match.
 * - Regular expressions use RE2 (re2js), which runs in linear time: JavaScript's own engine
 *   backtracks, and a pattern like `(a+)+$` on 28 characters took 29.8 s (blocking the whole
 *   process), against 0.4 ms with RE2. The price: RE2 syntax has no backreferences or lookaround
 *   (like ripgrep's default engine), and it is 2-18x slower than the native engine on normal patterns.
 * - It stops as soon as the page is full plus one match (so it knows there are more, without
 *   counting them all), or after `limits.grepTimeMs`, saying how much it searched.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { RE2JS } from "re2js";
import { z } from "zod";
import type { IndexedFile } from "../store/types.ts";
import type { CodeSymbol } from "../symbols/types.ts";
import { clip, lastLine, location, TextBudget } from "./format.ts";
import { isSensitivePath, normalizeToolPath, requireIndexedPath, staleNote } from "./repoFiles.ts";
import { defineTool, ToolError } from "./types.ts";

/** Characters of a matching line shown (around the match): minified files have huge lines. */
const MAX_LINE_CHARS = 200;

const schema = z
  .object({
    pattern: z.string().min(1).max(500).describe("Text to find. Literal unless `regex` is true; matched line by line."),
    regex: z
      .boolean()
      .default(false)
      .describe("Treat `pattern` as a regular expression in RE2 syntax (like ripgrep): no backreferences or lookaround."),
    case_sensitive: z.boolean().default(true),
    path: z.string().optional().describe('Only this file or directory, relative to the repository root (e.g. "packages/core/src").'),
    context_lines: z.number().int().min(0).max(3).default(0).describe("Lines of context to show before and after each match."),
    limit: z.number().int().min(1).max(200).default(50).describe("Matches per page."),
    offset: z.number().int().min(0).default(0).describe("Skip this many matches (to get the next page)."),
  })
  .strict();

export const grepTool = defineTool({
  name: "code_grep",
  description:
    "Search the text of the repository's files for a string (literal by default) or a regular expression " +
    "(`regex: true`, RE2 syntax). Use it for what is not a definition name: string literals, error messages, comments, " +
    "config keys, file contents other than code, or names that code_references could not resolve. Each match shows " +
    "`path:line [definition it is inside]: <line of code>` (cite the location as is, or jump to the definition with " +
    "code_get_symbol); context lines show `path-line-`. To find " +
    "where a function or class is defined use code_find_symbol; to see its callers use code_references (more precise " +
    "than matching its name). On a big repository, narrow with `path`.",
  schema,
  examples: [
    { pattern: "RESOLVER_VERSION", path: "packages/core/src" },
    { pattern: "function\\s+resolve\\w+", regex: true },
  ],
  async handler(ctx, args) {
    const scope = args.path === undefined ? "" : normalizeToolPath(args.path);
    const target = await requireIndexedPath(ctx, scope);
    const candidates = target.kind === "file" ? [target.file] : target.files;
    const files = candidates.filter((f) => !isSensitivePath(f.path));
    const skippedSensitive = candidates.length - files.length;
    if (args.pattern.includes("\n")) throw new ToolError("`pattern` cannot contain a line break: matching is line by line.");
    const matcher = makeMatcher(args.pattern, args.regex, args.case_sensitive);

    // Search in path order, reading `grepConcurrency` files at a time, until the page is full + 1.
    const index = await ctx.index();
    const root = index.repoPath;
    const want = args.offset + args.limit + 1;
    const matches: Match[] = [];
    const texts = new Map<string, { file: IndexedFile; bytes: Buffer; lines: string[] }>();
    const started = performance.now();
    let searched = 0;
    let timedOut = false;
    for (let i = 0; i < files.length && matches.length < want; i += ctx.limits.grepConcurrency) {
      if (performance.now() - started > ctx.limits.grepTimeMs) {
        timedOut = true;
        break;
      }
      const batch = files.slice(i, i + ctx.limits.grepConcurrency);
      const contents = await Promise.all(batch.map((f) => fs.readFile(path.join(root, ...f.path.split("/"))).catch(() => null)));
      for (let j = 0; j < batch.length && matches.length < want; j++) {
        searched++;
        const file = batch[j] as IndexedFile;
        const bytes = contents[j];
        if (!bytes) continue;
        const text = bytes.toString("utf8");
        if (!matcher.mayMatch(text)) continue;
        const lines = text.split(/\r?\n/);
        for (let n = 0; n < lines.length && matches.length < want; n++) {
          const col = matcher.find(lines[n] ?? "");
          if (col !== -1) matches.push({ path: file.path, line: n + 1, col });
        }
        texts.set(file.path, { file, bytes, lines });
      }
    }
    const complete = matches.length < want && !timedOut;
    const desc = `"${args.pattern}"${args.regex ? " (regex)" : ""}${args.case_sensitive ? "" : " (case-insensitive)"}${scope ? ` under ${scope}` : ""}`;
    const notesAfter: string[] = [];
    if (timedOut) notesAfter.push(`[Stopped after ${Math.round(ctx.limits.grepTimeMs / 1000)} s: searched ${searched} of ${files.length} files. Narrow with \`path\`.]`);
    if (skippedSensitive > 0) notesAfter.push(`[${skippedSensitive} sensitive file(s) skipped (.env, keys…): their content is never searched.]`);

    if (matches.length === 0) {
      const tips = [
        args.case_sensitive ? "case_sensitive false" : "",
        scope ? "no `path` (the whole repository)" : "",
        !args.regex ? "a shorter or different literal" : "a simpler regex (check its escaping)",
      ].filter((t) => t !== "");
      return { text: [`No matches for ${desc}.`, `[Try: ${tips.join("; ")}. To find a definition by name use code_find_symbol.]`, ...notesAfter].join("\n"), truncated: false };
    }
    if (args.offset >= matches.length) {
      throw new ToolError(`\`offset\` ${args.offset} is past the end: there are ${matches.length} matches.`, 'Use a smaller offset, e.g. "offset": 0.');
    }

    // Render the page: file by file, each match with its `path:line` and the definition it is inside.
    const page = matches.slice(args.offset, args.offset + args.limit);
    const reader = index.reader;
    const body = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
    const stale: string[] = [];
    // Blocks go in order and whole; at the first one that does not fit, stop (what is shown must be
    // exactly the first `shown` matches of the page, so `offset` can continue from there).
    let shown = 0;
    let full = false;
    for (let k = 0; k < page.length && !full; ) {
      const filePath = (page[k] as Match).path;
      const group: Match[] = [];
      while (k < page.length && (page[k] as Match).path === filePath) group.push(page[k++] as Match);
      const text = texts.get(filePath) as { file: IndexedFile; bytes: Buffer; lines: string[] };
      const isStale = createHash("sha256").update(text.bytes).digest("hex") !== text.file.hash;
      const symbols = await reader.symbolsInFile(filePath);
      let first = true;
      for (const block of matchBlocks(filePath, group, text.lines, symbols, args.context_lines)) {
        // A blank line between files keeps the groups readable without a header line.
        if (!body.tryAdd(first && shown > 0 ? ["", ...block.lines] : block.lines)) {
          full = true;
          break;
        }
        if (first && isStale) stale.push(filePath);
        first = false;
        shown += block.count;
      }
    }

    const next = args.offset + shown;
    const more = !complete || matches.length > next;
    const header = complete
      ? `${matches.length} matches in ${new Set(matches.map((m) => m.path)).size} files for ${desc}${shown < matches.length - args.offset ? ` — showing ${args.offset + 1}-${next}` : ""}:`
      : `Matches ${args.offset + 1}-${next} for ${desc} (there are more):`;
    const notes = [
      ...(more ? [`[More matches. Next page: offset=${next}. Or narrow with \`path\` or a more specific pattern.]`] : []),
      ...notesAfter,
      ...(stale.length > 0 ? [staleNote(stale, ctx.repo)] : []),
    ];
    return { text: `${header}\n${body.text(notes)}`, truncated: more };
  },
});

type Match = { path: string; line: number; col: number };

/** `mayMatch` checks a whole file cheaply; `find` returns the column of the first match in a line, or -1. */
type Matcher = { mayMatch(text: string): boolean; find(line: string): number };

function makeMatcher(pattern: string, regex: boolean, caseSensitive: boolean): Matcher {
  if (!regex) {
    const needle = caseSensitive ? pattern : pattern.toLowerCase();
    const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());
    return { mayMatch: (text) => norm(text).includes(needle), find: (line) => norm(line).indexOf(needle) };
  }
  let re: RE2JS;
  try {
    re = RE2JS.compile(pattern, caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE);
  } catch (err) {
    throw new ToolError(
      `\`pattern\` is not a valid RE2 regular expression: ${err instanceof Error ? err.message : String(err)}.`,
      'RE2 has no backreferences (\\1) or lookaround ((?=…)). Escape special characters, or use "regex": false for plain text.',
    );
  }
  return {
    mayMatch: (text) => re.matcher(text).find(),
    find: (line) => {
      const m = re.matcher(line);
      return m.find() ? m.start() : -1;
    },
  };
}

/**
 * The lines to show for the matches of one file: each match (`src/a.ts:12 [Foo.bar]: code`, the
 * location ready to cite) with its context lines (`src/a.ts-11- code`, grep's convention);
 * overlapping contexts merge, separate groups are split by "--". Each block is added to the
 * response whole; `count` is how many matches it holds.
 */
function matchBlocks(filePath: string, group: readonly Match[], lines: readonly string[], symbols: readonly CodeSymbol[], context: number) {
  const matchCols = new Map(group.map((m) => [m.line, m.col]));
  const blocks: { lines: string[]; count: number }[] = [];
  let current: { lines: string[]; count: number; last: number } | null = null;
  for (const m of group) {
    const from = Math.max(1, m.line - context);
    const to = Math.min(lines.length, m.line + context);
    if (current && from > current.last + 1) {
      blocks.push({ lines: current.lines, count: current.count });
      current = null;
    }
    current ??= { lines: context > 0 && blocks.length > 0 ? ["--"] : [], count: 0, last: from - 1 };
    for (let n = current.last + 1; n <= to; n++) {
      const text = lines[n - 1] ?? "";
      const col = matchCols.get(n);
      if (col !== undefined) {
        // A match (even if an earlier match's context reached it): marked with ":" and its definition.
        const inside = enclosing(symbols, n);
        const indent = text.length - text.trimStart().length;
        current.lines.push(`${location(filePath, n)}${inside ? ` [${inside.qualifiedName}]` : ""}: ${clip(text.trim(), MAX_LINE_CHARS, Math.max(0, col - indent))}`);
      } else {
        current.lines.push(`${filePath}-${n}- ${clip(text.trim(), MAX_LINE_CHARS)}`);
      }
    }
    current.last = Math.max(current.last, to);
    current.count++;
  }
  if (current) blocks.push({ lines: current.lines, count: current.count });
  return blocks;
}

/** The innermost definition whose lines contain `line` (or none: top-level code). */
function enclosing(symbols: readonly CodeSymbol[], line: number): CodeSymbol | null {
  let best: CodeSymbol | null = null;
  for (const s of symbols) {
    if (s.range.start.line <= line && line <= lastLine(s) && (!best || s.range.start.line >= best.range.start.line)) best = s;
  }
  return best;
}
