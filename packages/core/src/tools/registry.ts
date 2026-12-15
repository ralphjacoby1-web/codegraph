/**
 * The registry of tools: what the agent loop (phase 9) and the MCP server (phase 12) consume.
 *
 * - `TOOLS`: the six base tools, in the order they are usually needed (the default set of the agent).
 * - `OPTIONAL_TOOLS`: tools that need something besides the index: code_search_semantic (phase 11)
 *   needs a semantic index (`codegraph embed`). They are kept out of `TOOLS` so the base
 *   configuration (and its prompt, byte for byte) does not change; `ALL_TOOLS` has both.
 * - `toolDefinitions()`: name, description and JSON Schema of each one — the shape both the
 *   Anthropic API (`tools: [{ name, description, input_schema }]`) and MCP (`tools/list`) ask for.
 *   The JSON Schema is generated from the zod schema, so the validation and the published schema
 *   can never disagree.
 * - `runTool(ctx, name, args)`: validates the arguments, runs the tool and returns its text. It
 *   never throws: every failure becomes a result with `isError: true` that says what to do.
 */
import { z } from "zod";
import { RankVersionError } from "../rank/rank.ts";
import { SemanticIndexNotFoundError } from "../semantic/types.ts";
import { IndexNotFoundError } from "../store/types.ts";
import { findSymbolTool } from "./findSymbol.ts";
import { getSymbolTool } from "./getSymbol.ts";
import { grepTool } from "./grep.ts";
import { readFileTool } from "./readFile.ts";
import { referencesTool } from "./references.ts";
import { repoMapTool } from "./repoMapTool.ts";
import { searchSemanticTool } from "./searchSemantic.ts";
import { ToolError, type Tool, type ToolContext, type ToolResult } from "./types.ts";

export const TOOLS: readonly Tool[] = [repoMapTool, findSymbolTool, getSymbolTool, referencesTool, readFileTool, grepTool];

/** Tools that only work with something more than the index (see the header). */
export const OPTIONAL_TOOLS: readonly Tool[] = [searchSemanticTool];

/** Every tool, base first. */
export const ALL_TOOLS: readonly Tool[] = [...TOOLS, ...OPTIONAL_TOOLS];

export function getTool(name: string): Tool | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

/** A tool as published to a model: JSON Schema (draft 2020-12) of an object. */
export type ToolDefinition = { name: string; description: string; inputSchema: Record<string, unknown> };

/** Definitions of these tools (default: the six base tools, `TOOLS`). */
export function toolDefinitions(tools: readonly Tool[] = TOOLS): ToolDefinition[] {
  return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: jsonSchemaOf(t) }));
}

/** The JSON Schema of a tool's arguments, as the model writes them (defaults make fields optional). */
export function jsonSchemaOf(tool: Tool): Record<string, unknown> {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
  return schema;
}

/**
 * Runs a tool. `rawArgs` is what the model sent: an object, or a JSON string of one. The result's
 * text is capped at the tool's size limit as a last resort (handlers already paginate).
 */
export async function runTool(ctx: ToolContext, name: string, rawArgs: unknown): Promise<ToolResult> {
  const started = performance.now();
  const finish = (text: string, isError: boolean, truncated: boolean): ToolResult => {
    const tokens = ctx.countTokens(text);
    return { tool: name, text, isError, truncated, tokens, ms: performance.now() - started };
  };

  const tool = getTool(name);
  if (!tool) return finish(`Error: unknown tool "${name}". Available tools: ${ALL_TOOLS.map((t) => t.name).join(", ")}.`, true, false);

  let args: unknown = rawArgs ?? {};
  if (typeof args === "string") {
    try {
      args = args.trim() === "" ? {} : JSON.parse(args);
    } catch {
      return finish(`Error: the arguments of ${name} must be a JSON object.\nExample: ${JSON.stringify(tool.examples[0] ?? {})}`, true, false);
    }
  }
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) return finish(argumentsError(tool, parsed.error), true, false);

  try {
    const output = await ctx.pin((pinned) => tool.handler(pinned, parsed.data));
    const limit = tool.responseLimit?.(parsed.data, ctx) ?? ctx.limits.maxResponseTokens;
    const capped = capText(output.text, ctx.countTokens, limit);
    return finish(capped, false, output.truncated || capped !== output.text);
  } catch (err) {
    return finish(errorText(ctx, name, err), true, false);
  }
}

/** "Error: invalid arguments for X: - field: problem … Example: {…}" from zod's issues. */
function argumentsError(tool: Tool, error: z.ZodError): string {
  const problems = error.issues.map((issue) => {
    const where = issue.path.length > 0 ? `\`${issue.path.join(".")}\`` : "arguments";
    return `  - ${where}: ${issue.message}`;
  });
  return [`Error: invalid arguments for ${tool.name}:`, ...problems, `Example: ${JSON.stringify(tool.examples[0] ?? {})}`].join("\n");
}

/** The text for a failure: tool errors as written, missing index / stale ranking with the command to run. */
function errorText(ctx: ToolContext, name: string, err: unknown): string {
  if (err instanceof ToolError) return `Error: ${err.message}${err.hint ? `\n${err.hint}` : ""}`;
  if (err instanceof IndexNotFoundError) {
    const at = err.commit === "" ? "" : ` at commit ${err.commit.slice(0, 8)}`;
    return (
      `Error: the repository ${err.repoId} has no index${at}. Tools only read the index; indexing is a separate step.\n` +
      `Run: pnpm codegraph index ${ctx.repo}`
    );
  }
  if (err instanceof SemanticIndexNotFoundError) {
    const why = {
      missing: "the repository has no semantic index",
      stale: "the semantic index was built for an older version of the files",
      incomplete: "building the semantic index was interrupted",
      "no-provider": "the embedding model of the semantic index is not configured here",
      "no-vectors": "the semantic index has no vectors",
    }[err.reason];
    return `Error: ${name} is not available: ${why}. Use code_grep and code_find_symbol instead (the user can run: pnpm codegraph embed ${ctx.repo}).`;
  }
  if (err instanceof RankVersionError) {
    return `Error: the index's ranking is from an older version. Run: pnpm codegraph index ${ctx.repo} (it only recomputes the ranking).`;
  }
  return `Error: internal error in ${name}: ${err instanceof Error ? err.message : String(err)}`;
}

/** Last-resort cap: cut at a line boundary so the text fits `limit` tokens, and say so. */
function capText(text: string, count: (t: string) => number, limit: number): string {
  if (count(text) <= limit) return text;
  const note = "\n[Response cut at the size limit. Narrow the request (a path, a line range, a smaller limit).]";
  let cut = Math.floor(text.length * (limit / count(text)) * 0.9);
  while (cut > 0 && count(text.slice(0, cut) + note) > limit) cut = Math.floor(cut * 0.9);
  const newline = text.lastIndexOf("\n", cut);
  return text.slice(0, newline > 0 ? newline : cut) + note;
}
