/**
 * code_repo_map: the repo map of phase 7 as a tool — the overview the model starts from.
 */
import { z } from "zod";
import { buildRepoMap } from "../map/repoMap.ts";
import type { RankFocus } from "../rank/rank.ts";
import { resolveSymbolRef } from "../symbols/symbolRef.ts";
import { unresolvedSymbolError } from "./format.ts";
import { normalizeToolPath, requireIndexedPath } from "./repoFiles.ts";
import { defineTool, ToolError, type ToolContext } from "./types.ts";

const MAX_MAP_TOKENS = 8192;

const schema = z
  .object({
    path: z
      .string()
      .optional()
      .describe('Only this directory or file, relative to the repository root (e.g. "packages/core/src/store"). Default: the whole repository.'),
    focus: z
      .array(z.string().min(1))
      .min(1)
      .max(10)
      .optional()
      .describe(
        'Files or definitions you are working on (e.g. ["packages/core/src/refs/resolve.ts"] or ["Resolver.moduleTarget"]). ' +
          "The map then favors what they are connected to, and leaves them out (you already have them).",
      ),
    tokens: z.number().int().min(256).max(MAX_MAP_TOKENS).default(1024).describe("Size budget of the map, in tokens."),
    include_docs: z
      .boolean()
      .default(false)
      .describe("Add the first sentence of each definition's doc comment (about 50% more tokens)."),
  })
  .strict();

export const repoMapTool = defineTool({
  name: "code_repo_map",
  description:
    "Overview of the repository: its most important files and the signatures of their most important definitions " +
    "(no bodies), ranked by how much the rest of the code depends on them, cut to a token budget. Use it first, to get " +
    "oriented in an unfamiliar repository or directory (`path`), or with `focus` set to the files you are working on to " +
    "see what they connect to. Each line is `<line>│<signature>`, indented under its class; `⋮` marks definitions left " +
    "out. It never shows code bodies: to read one, call code_get_symbol with `path:Name` (the file path above the line " +
    "and the name in the signature). To list every definition of a file, use code_find_symbol with `path`.",
  schema,
  examples: [{}, { path: "packages/core/src/store", tokens: 2048 }, { focus: ["packages/core/src/refs/resolve.ts"] }],
  responseLimit: (args) => args.tokens + 300,
  async handler(ctx, args) {
    const { reader } = await ctx.index();
    const path = args.path === undefined ? undefined : normalizeToolPath(args.path);
    if (path) await requireIndexedPath(ctx, path);
    const focus: RankFocus[] = [];
    for (const item of args.focus ?? []) focus.push(await focusItem(ctx, item));

    const map = await buildRepoMap(reader, {
      tokens: args.tokens,
      focus,
      docs: args.include_docs,
      countTokens: ctx.countTokens,
      ...(path ? { path } : {}),
    });
    const scope = `${path ? ` of ${path}` : ""}${focus.length > 0 ? `, focused on ${(args.focus ?? []).join(", ")}` : ""}`;
    if (map.files.length === 0) {
      return { text: `Repo map${scope}: no definitions to show${path ? ` under ${path}` : ""} (it may hold only non-code files; try code_read_file with path "${path ?? ""}").`, truncated: false };
    }
    const notes = map.stats.truncated
      ? [`[Cut at the ${args.tokens}-token budget. For more: raise \`tokens\` (max ${MAX_MAP_TOKENS}) or narrow with \`path\`.]`]
      : [];
    return {
      text: [`Repo map${scope} — ${map.stats.symbolCount} definitions in ${map.stats.fileCount} files:`, map.text.trimEnd(), ...notes].join("\n"),
      truncated: map.stats.truncated,
    };
  },
});

/** A `focus` item: an indexed file, or one definition (ambiguous or unknown names are errors). */
async function focusItem(ctx: ToolContext, item: string): Promise<RankFocus> {
  if (!item.includes(":")) {
    let asPath: string | null = null;
    try {
      asPath = normalizeToolPath(item, "focus");
    } catch {
      asPath = null; // not a usable path: maybe a symbol name
    }
    if (asPath !== null && (await ctx.files()).some((f) => f.path === asPath)) return { kind: "file", id: asPath };
  }
  const found = await resolveSymbolRef(await ctx.symbols(), item);
  if (found.status === "found") return { kind: "symbol", id: found.symbol.id };
  if (found.status === "not-found" && found.suggestions.length === 0 && item.includes("/")) {
    throw new ToolError(`\`focus\` item "${item}" is not a file of the index nor a definition.`, 'Example: "focus": ["packages/core/src/refs/resolve.ts"]');
  }
  throw unresolvedSymbolError(item, found, "focus");
}
