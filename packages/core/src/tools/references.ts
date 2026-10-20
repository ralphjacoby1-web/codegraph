/**
 * code_references: who uses a definition (incoming) or what it uses (outgoing), resolved through
 * imports by phase 4, in file order, grouped by the definition where each use happens; every use
 * line starts with its location as `path:line`, ready to cite.
 */
import { z } from "zod";
import type { ResolvedReference } from "../refs/types.ts";
import { displayId, resolveSymbolRef } from "../symbols/symbolRef.ts";
import type { CodeSymbol } from "../symbols/types.ts";
import { clip, location, TextBudget, unresolvedSymbolText } from "./format.ts";
import { kindArg, symbolArg } from "./getSymbol.ts";
import { isUnder, normalizeToolPath, readIndexedFile, requireIndexedPath, staleNote, type FileContent } from "./repoFiles.ts";
import { defineTool, ToolError, type ToolContext } from "./types.ts";

const schema = z
  .object({
    symbol: symbolArg,
    kind: kindArg,
    direction: z
      .enum(["incoming", "outgoing"])
      .default("incoming")
      .describe("incoming: where this definition is used. outgoing: what this definition (and, for a class, its members) uses."),
    path: z.string().optional().describe("Only uses located in this file or under this directory."),
    response_format: z
      .enum(["concise", "detailed"])
      .default("concise")
      .describe("concise: uses with their line of code; imports and (outgoing) external/unresolved uses are only counted. detailed: lists those too."),
    limit: z.number().int().min(1).max(200).default(50).describe("Uses per page."),
    offset: z.number().int().min(0).default(0).describe("Skip this many uses (to get the next page)."),
  })
  .strict();

export const referencesTool = defineTool({
  name: "code_references",
  description:
    "Find where a definition is used (direction \"incoming\": calls, type uses, `new`, extends/implements, imports) " +
    "or what it uses (\"outgoing\"), as resolved through the imports — unlike code_grep it does not confuse two things " +
    "with the same name, nor match comments. Results are grouped by the function or method where each use is, each " +
    "with its location as `path:line` (cite it as is) and the line of code; outgoing uses also show the target as " +
    "`path:Name`. Uses the index could not resolve (calls on objects of unknown type, dynamic access) are missing " +
    "here: if you expected more, try code_grep with the name. For a class, incoming lists uses of the class itself; " +
    "ask about a method to see its callers.",
  schema,
  examples: [{ symbol: "resolveFocus" }, { symbol: "packages/core/src/indexing/indexRepo.ts:indexRepo", direction: "outgoing" }],
  async handler(ctx, args) {
    const found = await resolveSymbolRef(await ctx.symbols(), args.symbol, args.kind ? { kind: args.kind } : {});
    if (found.status !== "found") return { text: unresolvedSymbolText(args.symbol, found), truncated: false };
    const s = found.symbol;
    const index = await ctx.index();
    const { reader } = index;
    const path = args.path === undefined ? undefined : normalizeToolPath(args.path);
    if (path !== undefined && path !== "") await requireIndexedPath(ctx, path);

    // Gather: incoming = references to the symbol; outgoing = references made from it or its members.
    let refs: ResolvedReference[];
    if (args.direction === "incoming") {
      refs = await reader.referencesTo(s.id);
    } else {
      const ids = descendants(s, await reader.symbolsInFile(s.path));
      refs = (await Promise.all(ids.map((id) => reader.referencesFrom(id)))).flat();
    }
    if (path) refs = refs.filter((r) => isUnder(r.path, path));
    refs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.range.startIndex - b.range.startIndex));

    const detailed = args.response_format === "detailed";
    const imports = refs.filter((r) => r.kind === "import");
    const external = refs.filter((r) => r.kind !== "import" && r.strategy === "external");
    const unresolved = refs.filter((r) => r.kind !== "import" && r.strategy !== "external" && r.targetId === null);
    const listed = detailed ? refs : refs.filter((r) => r.kind !== "import" && (args.direction === "incoming" || r.targetId !== null));

    const header = headerLine(s, args.direction, listed, { imports: detailed ? 0 : imports.length, path });
    const summaries = args.direction === "outgoing" && !detailed ? outgoingSummary(external, unresolved) : [];
    if (listed.length === 0) {
      const tips =
        args.direction === "incoming"
          ? `[It may be unused, or used in ways the index cannot resolve (methods called on values of unknown type, dynamic access). Try code_grep with pattern "${s.name}".]`
          : "";
      return { text: [header, ...summaries, ...(tips ? [tips] : [])].join("\n"), truncated: false };
    }
    if (args.offset >= listed.length) {
      throw new ToolError(`\`offset\` ${args.offset} is past the end: there are ${listed.length} uses.`, 'Use a smaller offset, e.g. "offset": 0.');
    }

    // Render one page, in file order, grouped by the definition each use is in.
    const page = listed.slice(args.offset, args.offset + args.limit);
    const names = await nameMap(reader, page);
    const contents = new Map<string, FileContent | null>();
    const body = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
    body.add([header, ...summaries]);
    let shown = 0;
    let currentFile = "";
    let currentFrom: string | null | undefined;
    for (let i = 0; i < page.length; ) {
      // Uses on the same line (and in the same definition) share one line of output.
      const r = page[i] as ResolvedReference;
      const sameLine: ResolvedReference[] = [];
      while (i < page.length && sameLineAs(page[i] as ResolvedReference, r)) sameLine.push(page[i++] as ResolvedReference);
      const block: string[] = [];
      // Each use line carries its own `path:line`; a file that changed since indexing goes in the closing note.
      if (r.path !== currentFile) await fileContent(ctx, contents, r.path);
      if (r.path !== currentFile || r.fromSymbolId !== currentFrom) {
        const from = r.fromSymbolId ? names.get(r.fromSymbolId) : null;
        block.push(from ? `  in ${from.qualifiedName}:` : "  at top level:");
      }
      block.push(`    ${useLine(sameLine, contents.get(r.path) ?? null, names, args.direction)}`);
      if (!body.tryAdd(block)) break;
      currentFile = r.path;
      currentFrom = r.fromSymbolId;
      shown += sameLine.length;
    }

    const next = args.offset + shown;
    const notes: string[] = [];
    if (next < listed.length) notes.push(`[Showing uses ${args.offset + 1}-${next} of ${listed.length}. Next page: offset=${next}. Or narrow with \`path\`.]`);
    const stale = [...contents.values()].filter((c): c is FileContent => c !== null && c.stale).map((c) => c.path);
    if (stale.length > 0) notes.push(staleNote(stale, ctx.repo));
    return { text: body.text(notes), truncated: next < listed.length };
  },
});

/** The symbol and every definition nested in it (a class and its methods). */
function descendants(symbol: CodeSymbol, inFile: readonly CodeSymbol[]): string[] {
  const ids = [symbol.id];
  for (let i = 0; i < ids.length; i++) for (const s of inFile) if (s.containerId === ids[i]) ids.push(s.id);
  return ids;
}

function headerLine(s: CodeSymbol, direction: "incoming" | "outgoing", listed: readonly ResolvedReference[], extra: { imports: number; path: string | undefined }): string {
  const files = new Set(listed.map((r) => r.path)).size;
  const where = extra.path ? ` under ${extra.path}` : "";
  const imports = extra.imports > 0 ? ` (+${extra.imports} imports, not listed)` : "";
  if (direction === "incoming") return `${displayId(s)} — ${listed.length} uses in ${files} files${where}${imports}:`;
  const targets = new Set(listed.map((r) => r.targetId).filter((t) => t !== null)).size;
  return `${displayId(s)} uses ${targets} definitions of the repository in ${listed.length} places${where}${imports}:`;
}

/** Outgoing, concise: external modules and unresolved uses, counted instead of listed. */
function outgoingSummary(external: readonly ResolvedReference[], unresolved: readonly ResolvedReference[]): string[] {
  const lines: string[] = [];
  if (external.length > 0) {
    const counts = new Map<string, number>();
    for (const r of external) counts.set(r.externalModule ?? "?", (counts.get(r.externalModule ?? "?") ?? 0) + 1);
    lines.push(`External: ${[...counts].map(([m, n]) => `${m} ×${n}`).join(", ")}`);
  }
  if (unresolved.length > 0) lines.push(`Unresolved: ${unresolved.length} (response_format "detailed" lists them)`);
  return lines;
}

function sameLineAs(a: ResolvedReference, b: ResolvedReference): boolean {
  return a.path === b.path && a.range.start.line === b.range.start.line && a.fromSymbolId === b.fromSymbolId;
}

/**
 * "src/a.ts:63  call  <code>" for the uses on one line (the location ready to cite), plus, for
 * outgoing, where each one leads.
 */
function useLine(uses: readonly ResolvedReference[], content: FileContent | null, names: ReadonlyMap<string, CodeSymbol>, direction: "incoming" | "outgoing"): string {
  const first = uses[0] as ResolvedReference;
  const line = first.range.start.line;
  const code = content ? clip((content.lines[line - 1] ?? "").trim(), 160) : "(file not readable)";
  const kinds = [...new Set(uses.map((u) => u.kind))].join("/");
  const where = location(first.path, line);
  if (direction === "incoming") return `${where}  ${kinds}  ${code}${uses.length > 1 ? `  (×${uses.length})` : ""}`;
  const targets = [
    ...new Set(
      uses.map((u) => {
        const t = u.targetId ? names.get(u.targetId) : undefined;
        if (t) return displayId(t);
        if (u.strategy === "external") return `external ${u.externalModule ?? ""}`.trimEnd();
        return `unresolved ${u.name}${u.reason ? ` (${u.reason})` : ""}`;
      }),
    ),
  ];
  return `${where}  ${kinds}  ${code}  → ${targets.join(", ")}`;
}

/** Symbols named by a page of references (their sources and targets), in one query. */
async function nameMap(reader: { symbolsById(ids: readonly string[]): Promise<Map<string, CodeSymbol>> }, refs: readonly ResolvedReference[]) {
  const ids = new Set<string>();
  for (const r of refs) {
    if (r.fromSymbolId) ids.add(r.fromSymbolId);
    if (r.targetId) ids.add(r.targetId);
  }
  return reader.symbolsById([...ids]);
}

/** A file's content for code lines (null if it cannot be read: the use is still listed). */
async function fileContent(ctx: ToolContext, cache: Map<string, FileContent | null>, path: string): Promise<FileContent | null> {
  if (cache.has(path)) return cache.get(path) ?? null;
  let content: FileContent | null = null;
  try {
    const index = await ctx.index();
    const file = await index.reader.file(path);
    content = file ? await readIndexedFile(index, file) : null;
  } catch {
    content = null;
  }
  cache.set(path, content);
  return content;
}
