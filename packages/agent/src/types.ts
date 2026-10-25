/**
 * Types of the agent (phase 9): options, events, results, transcript and errors of `askRepo`.
 *
 * Message shapes (requests, responses, content blocks) are the Anthropic SDK's own types, not
 * redefinitions: the loop speaks the Messages API, and another provider would be an adapter that
 * translates to and from these shapes (see `ModelClient`).
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { SemanticToolOptions, ToolContext } from "@codegraph/core";

export type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
export type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
export type BetaContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
export type BetaToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
export type ModelRequest = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** How much the model thinks and explores (`output_config.effort`). */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Limits of one question, so it can neither run forever nor get expensive. */
export type AskLimits = {
  /** Requests to the model, the final answer included. */
  maxTurns: number;
  /** Tool calls executed. */
  maxToolCalls: number;
  /** Tokens processed across all turns: input + cache reads + cache writes + output. */
  maxTotalTokens: number;
};

/**
 * A typical question takes ~5 turns, ~6 tool calls and ~40k tokens; these stop a runaway loop
 * well before it gets costly, without cutting normal work.
 */
export const DEFAULT_ASK_LIMITS: AskLimits = { maxTurns: 12, maxToolCalls: 30, maxTotalTokens: 400_000 };

/** Who runs the model: the OpenAI API (the default), a local Ollama server (free) or the Anthropic API. */
export type Provider = "openai" | "ollama" | "anthropic";
export const DEFAULT_PROVIDER: Provider = "openai";

/**
 * Default model per provider, all chosen for cost:
 * - OpenAI: gpt-6-luna, OpenAI's pick for cost-sensitive work ($0.10 / $0.50 per million tokens),
 *   with function calling and adjustable reasoning;
 * - Ollama: qwen3:8b, which calls tools reliably and fits an 8 GB GPU (llama3.1:8b wrote its tool
 *   calls as plain text instead) — free, but an 8B model under-uses the tools;
 * - Anthropic: Haiku 5.5.
 */
export const DEFAULT_MODELS: Readonly<Record<Provider, string>> = { openai: "gpt-6-luna", ollama: "qwen3:8b", anthropic: "claude-haiku-5-5" };
/** Haiku 5.5's own default, set explicitly so a change of default upstream does not change behavior. */
export const DEFAULT_EFFORT: Effort = "medium";
/**
 * Map preloaded in the first message. OpenAI and Anthropic: 2048 (at 1024 it only showed types).
 * Ollama: 1024, because a local model's context window is small and tool results need the room.
 */
export const DEFAULT_ASK_MAP_TOKENS: Readonly<Record<Provider, number>> = { openai: 2048, ollama: 1024, anthropic: 2048 };

/**
 * The provider seen by the loop: one request in, one complete message out, with text deltas
 * reported as they stream. Small on purpose, so tests can script it and another provider can
 * implement it (`openaiClient`, `ollamaClient`, `anthropicClient`).
 */
export interface ModelClient {
  createMessage(request: ModelRequest, options: { onText?: (delta: string) => void; signal?: AbortSignal }): Promise<BetaMessage>;
  /** Optional check before any work (e.g. the local server runs and has the model); throws `AskError`. */
  prepare?(model: string): Promise<void>;
}

/** A failure reported by a provider adapter (Ollama), with a readable message and the HTTP status if any. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export type AskOptions = {
  /** Default `DEFAULT_PROVIDER` (OpenAI). Ignored when `client` is given, except for defaults and pricing. */
  provider?: Provider;
  /** Default `DEFAULT_MODELS[provider]`. */
  model?: string;
  /** Options of the Ollama adapter (host, context window). */
  ollama?: { host?: string; numCtx?: number };
  /** OpenAI only: "flex" requests the Flex tier (half the price, slower). Ignored when `client` is given. */
  serviceTier?: "flex";
  /** Default `DEFAULT_EFFORT` (sent only to models known to support effort, unless given explicitly). */
  effort?: Effort;
  /** Files or symbols the question is about: the preloaded map is personalized towards them. */
  focus?: readonly string[];
  /**
   * Only these tools (names from the registry, e.g. ["code_grep", "code_read_file"]); the system
   * prompt then mentions only them. Default: the six base tools (`TOOLS`); code_search_semantic
   * (phase 11) only when listed here. The eval uses it for ablations.
   */
  tools?: readonly string[];
  /** code_search_semantic's mode and embedding provider (when no `toolContext` is given). */
  semantic?: SemanticToolOptions;
  /** Size of the preloaded repo map; 0 = no map at all. Default `DEFAULT_ASK_MAP_TOKENS[provider]`. */
  mapTokens?: number;
  limits?: Partial<AskLimits>;
  /** Progress, as it happens: tool calls and results, text, usage, limits. */
  onEvent?: (event: AskEvent) => void;
  /** Cancels the run (the transcript is still saved, with stop reason "aborted"). */
  signal?: AbortSignal;
  /** Reuse an open index across questions (an eval runs hundreds). Default: one per call. */
  toolContext?: ToolContext;
  /** Index database (when no `toolContext` is given). */
  dbPath?: string;
  /** Default: built from `provider` (OpenAI with OPENAI_API_KEY, Ollama on localhost, or Anthropic with ANTHROPIC_API_KEY). */
  client?: ModelClient;
  /** Where transcripts go. Default `<codegraph home>/transcripts`; `false` saves nothing. */
  transcriptDir?: string | false;
  /**
   * When the answer has no valid citation, or more invalid than valid ones, ask the model once to
   * rewrite it citing `path:line` (the request lists what was wrong with each one). Default true.
   * Costs one more request; the rewrite is kept only if it has more valid citations.
   */
  repairCitations?: boolean;
};

/** Token counts, Anthropic style: `inputTokens` is only the part not read from or written to the cache. */
export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

/** Why the run ended. */
export type AskStopReason =
  /** The model answered on its own. */
  | "answered"
  /** A limit was reached and the model was asked to answer with what it had. */
  | "max_turns"
  | "max_tool_calls"
  | "max_total_tokens"
  /** The model declined (safety classifiers): see `detail`. */
  | "refusal"
  /** The answer was cut by the per-response output cap. */
  | "truncated"
  | "aborted"
  /** An API error ended the run (after the SDK's retries). */
  | "error";

/** A `path:line` or `path:start-end` reference found in the answer, checked against the index. */
export type Citation = {
  /** As written in the answer. */
  text: string;
  /** The indexed file it points to, when it could be determined (a written path may be a suffix). */
  path: string | null;
  startLine: number;
  endLine: number;
  valid: boolean;
  reason: "not-in-index" | "ambiguous-path" | "out-of-range" | "not-readable" | null;
  /** The file changed since indexing: lines were checked against its current content. */
  stale: boolean;
  /**
   * Files the written path may have meant: every match of an ambiguous path, or (not in the index)
   * files with the same name under the same folders. Up to 5; absent when there are none.
   */
  candidates?: string[];
};

/**
 * The citation repair (`repairCitations`): one more request asking the model to rewrite an answer
 * whose citations are missing or mostly invalid.
 */
export type CitationRepair = {
  /** Citations of the first answer. */
  before: { valid: number; invalid: number };
  /** Turn of the rewrite request; null when it was not made (no room left within the limits). */
  turn: number | null;
  /** Citations of the rewrite; null when there is no rewrite (not requested, failed, cut off). */
  after: { valid: number; invalid: number } | null;
  /** The answer kept: the rewrite only when it has more valid citations than the first one. */
  kept: "original" | "rewrite";
  /** Why there is no rewrite, or why it was not kept; null when it was kept. */
  note: string | null;
  /** The first answer as written (when the rewrite is kept, `answer` is the rewrite). */
  originalAnswer: string;
};

export type AskEvent =
  | { type: "start"; question: string; repoId: string; commit: string; model: string }
  | { type: "turn_start"; turn: number; final: boolean }
  | { type: "text"; turn: number; delta: string }
  | { type: "tool_call"; turn: number; id: string; name: string; input: unknown }
  | { type: "tool_result"; turn: number; id: string; name: string; text: string; isError: boolean; truncated: boolean; tokens: number; ms: number }
  | { type: "turn_end"; turn: number; stopReason: string | null; model: string; usage: TokenUsage; clearedToolUses: number }
  | { type: "limit"; limit: "max_turns" | "max_tool_calls" | "max_total_tokens"; detail: string }
  /** The answer's citations are missing or mostly invalid: the next turn asks for a rewrite. */
  | { type: "citation_repair"; turn: number; valid: number; invalid: number }
  | { type: "done"; result: AskResult };

/** One tool call as recorded in the transcript. */
export type ToolCallRecord = {
  turn: number;
  id: string;
  name: string;
  input: unknown;
  isError: boolean;
  truncated: boolean;
  /** Not executed because a limit was reached (the model got an error result saying so). */
  skipped: boolean;
  resultText: string;
  resultTokens: number;
  ms: number;
};

/** One request/response of the loop. */
export type TurnRecord = {
  turn: number;
  /** The last turn of a limited run: tools were disabled and the model was asked to answer. */
  final: boolean;
  /** Model that produced the response (differs from the requested one after a server-side fallback). */
  model: string;
  stopReason: string | null;
  /** Refusal category, when `stopReason` is "refusal". */
  refusalCategory: string | null;
  text: string;
  thinkingBlocks: number;
  toolUseIds: string[];
  usage: TokenUsage;
  /** The tier that served the request, as the provider reports it ("default", "flex", "standard"…); priced by it. */
  serviceTier: string | null;
  /** Old tool results the server cleared before this request (context editing). */
  clearedToolUses: number;
  clearedInputTokens: number;
  ms: number;
};

/** Everything about one run: the input of the eval (phase 10) and what to read to improve the tools. */
export type Transcript = {
  schemaVersion: 1;
  id: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  question: string;
  repo: { input: string; repoId: string; commit: string };
  provider: Provider;
  model: string;
  effort: Effort | null;
  limits: AskLimits;
  systemPrompt: string;
  /** Tool names, plus a hash of their full definitions (same hash = same tools). */
  tools: { names: string[]; definitionsHash: string };
  context: { mapTokens: number; mapText: string; focus: string[] };
  turns: TurnRecord[];
  toolCalls: ToolCallRecord[];
  answer: string;
  citations: Citation[];
  /** Null when the answer's citations needed no repair (or `repairCitations` was false). */
  citationRepair: CitationRepair | null;
  usage: TokenUsage & { totalTokens: number };
  cost: { usd: number | null; pricesAsOf: string; note: string | null };
  stop: { reason: AskStopReason; detail: string | null };
  errors: { turn: number; message: string; status: number | null }[];
};

export type AskResult = {
  answer: string;
  citations: Citation[];
  stop: Transcript["stop"];
  usage: Transcript["usage"];
  costUsd: number | null;
  turns: number;
  toolCalls: number;
  transcript: Transcript;
  /** Null when `transcriptDir` is false. */
  transcriptPath: string | null;
};

/**
 * A failure of the run itself (not of a tool: tool errors go back to the model as results).
 * Messages are in Spanish, like the rest of the project's user-facing errors.
 */
export class AskError extends Error {
  constructor(
    readonly code: "no-index" | "missing-api-key" | "provider-unavailable" | "bad-focus" | "bad-tools" | "api" | "aborted",
    message: string,
    readonly details: { status?: number; transcript?: Transcript; transcriptPath?: string | null; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "AskError";
  }
}
