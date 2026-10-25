/**
 * code_search_semantic (phase 11): find code by what it does, when the names are unknown.
 *
 * The other tools need a name (find_symbol, get_symbol, references) or an exact text (grep). This
 * one takes a description in plain words and returns the definitions whose code is closest in
 * MEANING (embeddings) and in KEYWORDS (BM25), fused with RRF (see `semantic/search.ts`). How it
 * ranks (hybrid, semantic, bm25) is configuration of the session (`ctx.semanticMode`), not an
 * argument: the model should not have to choose a retrieval strategy.
 *
 * Results are candidates, not answers: each one shows where it is (`path:start-end`, ready to
 * cite), what it is (name and kind) and its first lines, read from disk like every other tool (so
 * the "file changed since indexing" note works). The closing note says to read them before relying
 * on them: a semantic search always returns SOMETHING, even for a question about a feature the repo
 * does not have.
 */
import { z } from "zod";
import type { SemanticHit } from "../semantic/search.ts";
import { clip, location, numbered, TextBudget } from "./format.ts";
import { normalizeToolPath, readIndexedFile, requireIndexedPath, staleNote } from "./repoFiles.ts";
import { defineTool } from "./types.ts";

/** Lines of code shown under each result. */
const SNIPPET_LINES = 6;

const schema = z
  .object({
    query: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .describe("What the code does, in plain words (not a regex, not a name). English matches the code best."),
    path: z.string().optional().describe("Only results in this file or under this directory, relative to the repository root."),
    limit: z.number().int().min(1).max(20).default(8),
    offset: z.number().int().min(0).default(0).describe("Skip this many results (to get the next page)."),
  })
  .strict();

const MODE_LABEL = { hybrid: "by meaning and keywords", semantic: "by meaning", bm25: "by keywords" } as const;

export const searchSemanticTool = defineTool({
  name: "code_search_semantic",
  description:
    "Find code by what it does when you do not know its names: describe the behavior in plain words (English works " +
    'best), e.g. "how stock is taken from several warehouses when an order is placed". Returns the definitions and ' +
    "blocks of code that match best, ranked by meaning and keywords, each as `path:start-end  Name  kind` with its first " +
    "lines. Results are candidates, not proof: open the promising ones with code_get_symbol (pass `path:Name`) or " +
    "code_read_file before answering, and cite the lines you read. If you know or can guess a name, code_find_symbol " +
    "is more precise; for an exact string, use code_grep.",
  schema,
  examples: [
    { query: "how the repository map fits the most important definitions into a token budget" },
    { query: "retry a request when the provider has no capacity", path: "packages/agent/src" },
    { query: "where secrets files are hidden from the model", limit: 5 },
  ],
  async handler(ctx, args) {
    const prefix = args.path === undefined ? "" : normalizeToolPath(args.path);
    if (prefix !== "") await requireIndexedPath(ctx, prefix);
    const semantic = await ctx.semantic();
    const result = await semantic.search(args.query, { mode: ctx.semanticMode, limit: args.limit, offset: args.offset, path: prefix });

    const where = prefix === "" ? "" : ` under ${prefix}`;
    if (result.hits.length === 0) {
      return {
        text: [
          result.total === 0
            ? `No results for "${args.query}"${where}.`
            : `No results past offset ${args.offset} for "${args.query}"${where} (there are ${result.total}).`,
          "[Try other words (English matches the code best), a broader path, code_find_symbol for names or code_grep for exact text.]",
        ].join("\n"),
        truncated: false,
      };
    }

    const budget = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
    const shownFrom = args.offset + 1;
    budget.add([`Results ${shownFrom}-${args.offset + result.hits.length} of ${result.total} for "${clip(args.query, 120)}"${where} (${MODE_LABEL[result.mode]}), best first:`]);

    const index = await ctx.index();
    const files = new Map((await ctx.files()).map((f) => [f.path, f]));
    const stale: string[] = [];
    let shown = 0;
    for (const hit of result.hits) {
      const block = await hitBlock(hit, args.offset + shown + 1, async (path) => {
        const file = files.get(path);
        if (!file) return null;
        try {
          const content = await readIndexedFile(index, file);
          if (content.stale && !stale.includes(path)) stale.push(path);
          return content.lines;
        } catch {
          return null;
        }
      });
      if (!budget.tryAdd(block)) break;
      shown++;
    }

    const notes = ["[Ranked by similarity, not exact matches: read a result (code_get_symbol / code_read_file) before relying on it.]"];
    const next = args.offset + shown;
    const truncated = shown < result.hits.length || next < result.total;
    if (truncated) notes.push(`[More results: call again with offset ${next}.]`);
    if (stale.length > 0) notes.push(staleNote(stale, ctx.repo));
    return { text: budget.text(notes), truncated };
  },
});

/** "3. path:12-30  Name  kind" and the first lines of the chunk. */
async function hitBlock(hit: SemanticHit, n: number, readLines: (path: string) => Promise<string[] | null>): Promise<string[]> {
  const c = hit.chunk;
  const what = c.name ? `${c.name}  ${c.kind}` : c.kind === "module" ? "module-level code" : "file content";
  const part = c.parts > 1 ? `  (part ${c.part} of ${c.parts})` : "";
  const lines = await readLines(c.path);
  const block = [`${n}. ${location(c.path, c.startLine, c.endLine)}  ${what}${part}`];
  if (lines) {
    const end = Math.min(c.endLine, c.startLine + SNIPPET_LINES - 1, lines.length);
    const width = String(end).length;
    for (let line = c.startLine; line <= end; line++) block.push(`   ${numbered(line, width, clip(lines[line - 1] ?? "", 160))}`);
    if (end < c.endLine) block.push("   ⋮");
  }
  return block;
}
