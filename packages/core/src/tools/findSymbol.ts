/**
 * code_find_symbol: search definitions by name, or list the definitions of a file or directory.
 */
import { z } from "zod";
import { tidySignature } from "../map/render.ts";
import { displayId, similarSymbols } from "../symbols/symbolRef.ts";
import type { CodeSymbol, SymbolKind } from "../symbols/types.ts";
import { clip, SYMBOL_KINDS, symbolSummary, TextBudget } from "./format.ts";
import { normalizeToolPath, requireIndexedPath } from "./repoFiles.ts";
import { defineTool, ToolError } from "./types.ts";

const kindEnum = z.enum(SYMBOL_KINDS);

const schema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Name to look for: a plain name ("resolveFocus"), a qualified one ("Resolver.moduleTarget"), or part of either.'),
    match: z
      .enum(["exact", "prefix", "substring"])
      .default("substring")
      .describe("How `query` must match the name. Results come best first: exact matches, then prefix, then substring."),
    case_sensitive: z.boolean().default(false),
    kind: z
      .union([kindEnum, z.array(kindEnum).min(1)])
      .optional()
      .describe('Only these kinds of definition, e.g. "function" or ["class", "interface"].'),
    path: z
      .string()
      .optional()
      .describe('Only definitions in this file or under this directory, relative to the repository root. Without `query`, lists them all in source order.'),
    response_format: z
      .enum(["concise", "detailed"])
      .default("concise")
      .describe("concise: identifier, kind, line and signature. detailed: also the doc comment, the enclosing definition and whether it is exported."),
    limit: z.number().int().min(1).max(50).default(20),
    offset: z.number().int().min(0).default(0).describe("Skip this many results (to get the next page)."),
  })
  .strict()
  .refine((a) => a.query !== undefined || a.path !== undefined, {
    message: "Give `query` (a name to search for), `path` (to list the definitions in a file or directory), or both.",
  });

export const findSymbolTool = defineTool({
  name: "code_find_symbol",
  description:
    "Search the repository's definitions (functions, classes, methods, types, constants…) by name, or list every " +
    "definition in a file or directory (`path` without `query`). Use it when you know or can guess part of a name. " +
    "Each result is `path:Name  kind  L<line>  signature`; pass that `path:Name` to code_get_symbol to read the code or to " +
    "code_references to see who uses it. It only matches names of definitions: for text in strings, comments or config " +
    "files use code_grep. If you already know the exact name, code_get_symbol accepts it directly.",
  schema,
  examples: [
    { query: "resolveFocus" },
    { query: "resolve", match: "prefix", kind: "function" },
    { path: "packages/core/src/map/tokens.ts" },
  ],
  async handler(ctx, args) {
    const { reader } = await ctx.index();
    const path = args.path === undefined ? undefined : normalizeToolPath(args.path);
    if (path !== undefined && path !== "") await requireIndexedPath(ctx, path);
    const kinds: SymbolKind[] | undefined = args.kind === undefined ? undefined : Array.isArray(args.kind) ? args.kind : [args.kind];
    const text = args.query ?? "";
    const result = await reader.searchSymbols({
      text,
      match: args.match,
      caseSensitive: args.case_sensitive,
      limit: args.limit,
      offset: args.offset,
      ...(kinds ? { kinds } : {}),
      ...(path ? { path } : {}),
    });

    const filters = [
      text !== "" ? `${args.match}${args.case_sensitive ? ", case-sensitive" : ""}` : "",
      kinds ? `kind ${kinds.join("/")}` : "",
      path ? `under ${path}` : "",
    ].filter((f) => f !== "");
    const what = text !== "" ? `match "${text}"` : "found";
    const scope = filters.length > 0 ? ` (${filters.join(", ")})` : "";

    if (result.total === 0) {
      const lines = [`No definitions ${what}${scope}.`];
      if (text !== "") {
        const similar = await similarSymbols(await ctx.symbols(), text);
        if (similar.length > 0) lines.push("Similar names:", ...similar.map((s) => `  ${symbolSummary(s, 90)}`));
      }
      const tips = [
        text !== "" && args.match !== "substring" ? 'match "substring"' : "",
        kinds ? "no `kind` filter" : "",
        path ? "no `path` (the whole repository)" : "",
      ].filter((t) => t !== "");
      if (tips.length > 0) lines.push(`[Try: ${tips.join("; ")}.]`);
      lines.push("[For text that is not a definition name (strings, comments, config keys) use code_grep.]");
      return { text: lines.join("\n"), truncated: false };
    }
    if (args.offset >= result.total) {
      throw new ToolError(`\`offset\` ${args.offset} is past the end: there are ${result.total} results.`, `Use an offset below ${result.total}, e.g. "offset": 0.`);
    }

    const containers = args.response_format === "detailed" ? await containersOf(reader, result.symbols) : new Map<string, CodeSymbol>();
    // The body goes under the budget; the header (written last, once we know how many fit) and the
    // notes are covered by the budget's reserve.
    const body = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
    let shown = 0;
    for (const s of result.symbols) {
      const block = args.response_format === "concise" ? [symbolSummary(s)] : detailedBlock(s, containers);
      if (!body.tryAdd(block)) break;
      shown++;
    }
    const first = args.offset + 1;
    const next = args.offset + shown;
    const header = `${result.total} definitions ${what}${scope}${result.total > shown ? ` — showing ${first}-${next}` : ""}:`;
    const notes = next < result.total ? [`[Showing ${first}-${next} of ${result.total}. Next page: offset=${next}. Or narrow with \`kind\` or \`path\`.]`] : [];
    return { text: `${header}\n${body.text(notes)}`, truncated: shown < result.symbols.length };
  },
});

/** Detailed entry: summary line with the full signature, then doc, container and visibility. */
function detailedBlock(s: CodeSymbol, containers: ReadonlyMap<string, CodeSymbol>): string[] {
  const container = s.containerId ? containers.get(s.containerId) : undefined;
  return [
    `${displayId(s)}  ${s.kind}${s.exported ? ", exported" : ""}  L${s.range.start.line}  ${clip(tidySignature(s.signature), 200)}`,
    ...(s.doc ? [`    Doc: ${s.doc}`] : []),
    ...(container ? [`    In: ${displayId(container)} (${container.kind})`] : []),
  ];
}

async function containersOf(reader: { symbolsById(ids: readonly string[]): Promise<Map<string, CodeSymbol>> }, symbols: readonly CodeSymbol[]) {
  const ids = [...new Set(symbols.map((s) => s.containerId).filter((id): id is string => id !== null))];
  return reader.symbolsById(ids);
}
