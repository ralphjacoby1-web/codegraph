/**
 * code_get_symbol: the code of one definition, with its location, signature, doc and container.
 */
import { z } from "zod";
import { tidySignature } from "../map/render.ts";
import { displayId, resolveSymbolRef } from "../symbols/symbolRef.ts";
import { clip, CONTAINER_KINDS, lastLine, location, numbered, SYMBOL_KINDS, TextBudget, unresolvedSymbolText } from "./format.ts";
import { readIndexedFile, staleNote } from "./repoFiles.ts";
import { defineTool } from "./types.ts";

export const symbolArg = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .describe(
    'The definition: "path:Name" as other tools print it (e.g. "packages/core/src/rank/rank.ts:resolveFocus"), ' +
      'or just a name ("resolveFocus", "Resolver.moduleTarget") if it is unique.',
  );
export const kindArg = z.enum(SYMBOL_KINDS).optional().describe("Only definitions of this kind (to tell apart two that share a name).");

const schema = z
  .object({
    symbol: symbolArg,
    kind: kindArg,
    response_format: z
      .enum(["concise", "detailed"])
      .default("concise")
      .describe("For classes, interfaces and enums: concise lists the members' signatures, detailed shows the whole body. Same for anything else."),
  })
  .strict();

export const getSymbolTool = defineTool({
  name: "code_get_symbol",
  description:
    "Show the source code of one definition (function, method, class, type…), with its location as `path:start-end` " +
    "(cite it as is), its doc comment and enclosing class. This is the way to read a function or class: pass the " +
    "`path:Name` identifier other tools print, or just a name if it is unique — if several " +
    "definitions match you get the list to choose from. For a class or interface, the default (concise) lists its " +
    "members with their lines instead of the whole body: then get the member you need (`path:Class.method`), or ask " +
    'for response_format "detailed". To read code that is not a definition (imports, top-level code, config) use ' +
    "code_read_file with a line range.",
  schema,
  examples: [{ symbol: "resolveFocus" }, { symbol: "packages/core/src/store/sqlite/store.ts:SqliteSnapshotReader" }],
  async handler(ctx, args) {
    const found = await resolveSymbolRef(await ctx.symbols(), args.symbol, args.kind ? { kind: args.kind } : {});
    if (found.status !== "found") return { text: unresolvedSymbolText(args.symbol, found), truncated: false };
    const s = found.symbol;
    const index = await ctx.index();
    const end = lastLine(s);
    const container = s.containerId ? await index.reader.symbol(s.containerId) : null;
    const header = [
      `${displayId(s)} — ${s.kind} at ${location(s.path, s.range.start.line, end)}${s.exported ? ", exported" : ""}`,
      ...(container ? [`In: ${displayId(container)} (${container.kind})`] : []),
      ...(s.doc ? [`Doc: ${s.doc}`] : []),
    ];
    const width = String(end).length;

    // Containers in concise mode: their signature and their members' signatures (from the index).
    const members = CONTAINER_KINDS.has(s.kind) ? (await index.reader.symbolsInFile(s.path)).filter((m) => m.containerId === s.id) : [];
    if (members.length > 0 && args.response_format === "concise") {
      const body = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
      body.add([...header, numbered(s.range.start.line, width, clip(tidySignature(s.signature), 200))]);
      let shown = 0;
      for (const m of members) {
        if (!body.tryAdd([numbered(m.range.start.line, width, `  ${clip(tidySignature(m.signature), 160)}`)])) break;
        shown++;
      }
      const example = members.find((m) => m.kind === "method") ?? members[0];
      const notes = [
        ...(shown < members.length ? [`[${members.length - shown} more members not shown: list them all with code_find_symbol query "${s.qualifiedName}." match "prefix".]`] : []),
        `[Members only (${members.length}). Read one with symbol "${example ? displayId(example) : displayId(s)}", or the whole body with response_format "detailed".]`,
      ];
      return { text: body.text(notes), truncated: shown < members.length };
    }

    const file = await index.reader.file(s.path);
    if (!file) return { text: `${header.join("\n")}\n[The file ${s.path} is no longer in the index.]`, truncated: false };
    const content = await readIndexedFile(index, file);
    const body = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
    body.add(header);
    let line = s.range.start.line;
    for (; line <= end; line++) {
      if (!body.tryAdd([numbered(line, width, content.lines[line - 1] ?? "")])) break;
    }
    const notes: string[] = [];
    const truncated = line <= end;
    if (truncated) {
      notes.push(`[Truncated at line ${line - 1}; the definition ends at line ${end}. Continue with code_read_file path "${s.path}" start_line ${line} end_line ${end}.]`);
    }
    if (content.stale) notes.push(staleNote([s.path], ctx.repo));
    return { text: body.text(notes), truncated };
  },
});
