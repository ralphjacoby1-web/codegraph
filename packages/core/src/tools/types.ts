/**
 * Types of the tools (phase 8): the functions an LLM calls to explore an indexed repo.
 *
 * A tool is `(ctx, args) → text`. The text is exactly what the model reads: readable paths, names
 * and line numbers, never internal ids or scores. Every tool is defined once here, and both the
 * agent loop (phase 9) and the MCP server (phase 12) use them through the registry
 * (`TOOLS`, `toolDefinitions`, `runTool`), so neither adapter re-implements anything.
 *
 * Errors are RESULTS, not exceptions: the model cannot catch an exception, but it can read
 * "Error: … Example: …" and try again. A handler signals one by throwing `ToolError`, which
 * `runTool` turns into a result with `isError: true`. An empty search is not an error: it is a
 * normal result that says so and suggests what to try.
 */
import type { z } from "zod";
import type { OpenedIndex } from "../indexing/openIndex.ts";
import type { SemanticIndex } from "../semantic/search.ts";
import type { SearchMode } from "../semantic/types.ts";
import type { TokenCounter } from "../map/types.ts";
import type { IndexedFile } from "../store/types.ts";
import type { SymbolSource } from "../symbols/symbolRef.ts";

/** Size and time limits of the tools. */
export type ToolLimits = {
  /**
   * Max size of one response, in tokens (counted with the context's `countTokens`). Big results are
   * paginated or truncated with a note on how to continue. The repo map has its own budget.
   */
  maxResponseTokens: number;
  /** code_grep stops after this long and returns what it found, saying how much it searched. */
  grepTimeMs: number;
  /** Files code_grep reads at the same time (one by one is ~10x slower on Windows). */
  grepConcurrency: number;
};

/** 4,000 tokens: fits the biggest function of this repo (~2,800), not a 500-line file. */
export const DEFAULT_TOOL_LIMITS: ToolLimits = { maxResponseTokens: 4000, grepTimeMs: 10_000, grepConcurrency: 64 };

/**
 * Everything a tool needs, built once per session and repo (no global state): which repo, how to
 * count tokens, the limits, and lazy access to the index. The CLAUDE.md signature
 * `(repoId, args)` becomes `(ctx, args)`: the context carries the repoId plus the open store and
 * the repo's directory on disk, which reading code needs.
 */
export type ToolContext = {
  /** The repo as given (local path or URL), used in messages like "Run: pnpm codegraph index <repo>". */
  readonly repo: string;
  readonly countTokens: TokenCounter;
  readonly limits: ToolLimits;
  /** Opens the index on first use and reuses it. NEVER indexes: throws `IndexNotFoundError` if missing. */
  index(): Promise<OpenedIndex>;
  /** Every file of the snapshot, sorted by path (read once per session). */
  files(): Promise<IndexedFile[]>;
  /** Symbol lookups for names given by the model (see `symbols/symbolRef.ts`). */
  symbols(): Promise<SymbolSource>;
  /**
   * How code_search_semantic ranks (phase 11). Configuration of the session, not an argument of the
   * model: the eval changes it for its ablations.
   */
  readonly semanticMode: SearchMode;
  /**
   * The semantic index of the snapshot (phase 11), opened on first use and reused. NEVER embeds:
   * throws `SemanticIndexNotFoundError` ("run codegraph embed") if there is none for the current files.
   */
  semantic(): Promise<SemanticIndex>;
  /**
   * Runs `work` with a context fixed to the index that is open now: a `refresh()` in the middle does
   * not change it (a call never mixes two versions of the index) nor closes it (the old index is
   * closed when the last call using it ends). `runTool` does this for every call.
   */
  pin<T>(work: (ctx: ToolContext) => Promise<T>): Promise<T>;
  /**
   * Forgets the open index, its caches and the semantic index: the next call opens what is on disk
   * now. Only after someone re-indexed the repo; it never indexes.
   */
  refresh(): Promise<void>;
  close(): Promise<void>;
};

/** What a handler returns: the text, and whether it had to leave part of the result out. */
export type ToolOutput = { text: string; truncated: boolean };

/** What `runTool` returns to the agent loop / MCP server. */
export type ToolResult = {
  tool: string;
  /** Exactly what the model reads. */
  text: string;
  /** True for tool errors (bad arguments, path outside the repo, no index…); false for empty results. */
  isError: boolean;
  truncated: boolean;
  /** `countTokens(text)`. */
  tokens: number;
  ms: number;
};

/** A failure the model can fix: `message` says what went wrong, `hint` how to do it right. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

/** How a tool is written: its zod schema types the handler's arguments. */
export type ToolSpec<S extends z.ZodType> = {
  /** `code_…` */
  name: string;
  /** For the model, written like a note to a new teammate: when to use it, and when to use another. */
  description: string;
  schema: S;
  /** Valid arguments, shown in `codegraph tools` and in argument errors. */
  examples: readonly z.input<S>[];
  /** Max response tokens for these arguments, if different from `limits.maxResponseTokens`. */
  responseLimit?: (args: z.output<S>, ctx: ToolContext) => number;
  handler(ctx: ToolContext, args: z.output<S>): Promise<ToolOutput>;
};

/** A tool with its argument types erased, so tools with different schemas fit in one registry. */
export type Tool = {
  name: string;
  description: string;
  schema: z.ZodType;
  examples: readonly unknown[];
  responseLimit?: (args: unknown, ctx: ToolContext) => number;
  handler(ctx: ToolContext, args: unknown): Promise<ToolOutput>;
};

/** Erases the argument types of a tool (`runTool` validates with the schema before calling it). */
export function defineTool<S extends z.ZodType>(spec: ToolSpec<S>): Tool {
  const { responseLimit } = spec;
  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    examples: spec.examples,
    ...(responseLimit ? { responseLimit: (args: unknown, ctx: ToolContext) => responseLimit(args as z.output<S>, ctx) } : {}),
    handler: (ctx, args) => spec.handler(ctx, args as z.output<S>),
  };
}
