/**
 * `askRepo`: the agent loop of phase 9. A question about an indexed repository goes in; an answer
 * citing `path:line` comes out, plus a complete transcript.
 *
 * The loop, written by hand (not the SDK's beta tool runner) so every step is visible:
 *
 *   messages = [repository map + question]
 *   repeat:
 *     response = model(system, tools, messages)
 *     append the response, unchanged (thinking blocks included)
 *     no tool calls → that is the answer
 *     otherwise run every requested tool (in parallel), append ALL results in ONE user message
 *
 * The history is append-only: nothing already sent is ever edited or removed. On current models a
 * thinking block stays valid only while everything before it is unchanged (editing an earlier
 * turn invalidates later thinking, and new accounts get a 400 for it), and an unchanged prefix is
 * also what makes the prompt cache hit. Old tool results are cleared by the SERVER (context
 * editing), which does not count as an edit.
 *
 * Limits: when one is reached, the loop does not just stop. Tool calls past the limit get an error
 * result, a notice is appended (a mid-conversation `system` message where the model supports it),
 * and one last request runs with tools disabled (`tool_choice: none`), so the model answers with
 * what it has and says what it did not get to check.
 *
 * Citations: after the answer, its `path:line` citations are checked against the index. If there
 * are none, or more invalid than valid ones, and the limits leave room, one more request (tools
 * disabled) lists what is wrong with each and asks for the same answer with proper citations; the
 * rewrite is kept only if it has more valid citations. Small models read the right lines and then
 * cite them badly ("lines 12-30" apart from the path, a bare file name): this fixes it for the
 * price of one request.
 *
 * It only reads: the model gets the read-only tools of phase 8 and nothing else, so a prompt
 * injection hidden in the repository can at worst confuse an answer. It never indexes.
 */
import type Anthropic from "@anthropic-ai/sdk";
import {
  ALL_TOOLS,
  buildRepoMap,
  createToolContext,
  IndexNotFoundError,
  RankVersionError,
  resolveFocus,
  runTool,
  toolDefinitions,
  TOOLS,
  type ToolResult,
  type RankFocus,
} from "@codegraph/core";
import { validateCitations } from "./citations.ts";
import { anthropicClient, describeApiError, isAbort } from "./client.ts";
import { ollamaClient } from "./ollama.ts";
import { openaiClient } from "./openai.ts";
import { modelFeatures, PRICES_AS_OF, requestCost } from "./models.ts";
import { citationRepairNotice, firstMessage, limitNotice, repositoryBlock, systemPrompt } from "./prompt.ts";
import { defaultTranscriptDir, definitionsHash, saveTranscript, transcriptId } from "./transcript.ts";
import {
  AskError,
  DEFAULT_ASK_LIMITS,
  DEFAULT_ASK_MAP_TOKENS,
  DEFAULT_MODELS,
  DEFAULT_PROVIDER,
  DEFAULT_EFFORT,
  type AskEvent,
  type AskLimits,
  type AskOptions,
  type AskResult,
  type AskStopReason,
  type BetaContentBlock,
  type BetaMessage,
  type BetaMessageParam,
  type BetaToolResultBlockParam,
  type Citation,
  type CitationRepair,
  type ModelClient,
  type ModelRequest,
  type Provider,
  type TokenUsage,
  type ToolCallRecord,
  type Transcript,
  type TurnRecord,
} from "./types.ts";

/** Output cap of one response: room for thinking plus a long answer. */
const MAX_OUTPUT_TOKENS = 16_000;

/**
 * Server-side clearing of old tool results (context editing): once a request passes 60k input
 * tokens, the oldest results are replaced by a placeholder, keeping the 8 most recent, and only if
 * that frees at least 10k tokens (each clearing costs a new cache write, so small ones don't pay).
 */
const CLEAR_OLD_TOOL_RESULTS = {
  type: "clear_tool_uses_20250919",
  trigger: { type: "input_tokens", value: 60_000 },
  keep: { type: "tool_uses", value: 8 },
  clear_at_least: { type: "input_tokens", value: 10_000 },
} as const;
/**
 * Size cap of each tool result with a local model (instead of the tools' own 4,000): with an
 * 8k window, a 4,000-token result would leave room for almost nothing else.
 */
export const LOCAL_TOOL_RESPONSE_TOKENS = 1500;
const CONTEXT_EDITING_BETA = "context-management-2025-06-27";
const SERVER_FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** How errors name each provider (the run may fail on any of them, not only Anthropic). */
const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { openai: "la API de OpenAI", anthropic: "la API de Anthropic", ollama: "Ollama" };

type LimitName = "max_turns" | "max_tool_calls" | "max_total_tokens";

/** Answers a question about an indexed repository (see the module comment). */
export async function askRepo(repo: string, question: string, options: AskOptions = {}): Promise<AskResult> {
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const provider = options.provider ?? DEFAULT_PROVIDER;
  const anthropic = provider === "anthropic";
  const model = options.model ?? DEFAULT_MODELS[provider];
  const features = modelFeatures(provider, model);
  // Sent only to models that accept it; with Ollama it is recorded (and "low" turns thinking off).
  const effort = options.effort ?? (features.effort ? DEFAULT_EFFORT : null);
  const limits = { ...DEFAULT_ASK_LIMITS, ...options.limits };
  const mapTokens = options.mapTokens ?? DEFAULT_ASK_MAP_TOKENS[provider];
  const toolNames = selectTools(options.tools);
  const emit = (event: AskEvent) => options.onEvent?.(event);
  // A local model has a small window: its tool results are capped lower so a few of them fit.
  const ctx =
    options.toolContext ??
    createToolContext(repo, {
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      ...(provider === "ollama" ? { limits: { maxResponseTokens: LOCAL_TOOL_RESPONSE_TOKENS } } : {}),
      ...(options.semantic ? { semantic: options.semantic } : {}),
    });
  const ownsContext = options.toolContext === undefined;

  try {
    // ---- 1. the index: read, never built (indexing is a separate step) ----
    let index;
    try {
      index = await ctx.index();
    } catch (err) {
      if (err instanceof IndexNotFoundError) throw new AskError("no-index", err.message, { cause: err });
      throw err;
    }

    // ---- 2. the model: fail before doing any work if it cannot run (no API key, Ollama down, model missing) ----
    const client = options.client ?? clientFor(provider, options);
    await client.prepare?.(model);

    // ---- 3. what the model starts with: system prompt, tools, map + question ----
    const focus: RankFocus[] = [];
    for (const item of options.focus ?? []) {
      try {
        focus.push(await resolveFocus(index.reader, item));
      } catch (err) {
        throw new AskError("bad-focus", `--focus ${item}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // mapTokens 0: no preloaded map at all (not an empty one): the eval's "does the map help?" ablation.
    let mapText: string | null = null;
    try {
      if (mapTokens > 0) mapText = (await buildRepoMap(index.reader, { tokens: mapTokens, focus, countTokens: ctx.countTokens })).text;
    } catch (err) {
      if (err instanceof RankVersionError) throw new AskError("no-index", err.message, { cause: err });
      throw err;
    }
    const allowed = new Set(toolNames);
    const definitions = toolDefinitions(ALL_TOOLS).filter((d) => allowed.has(d.name));
    const prompt = systemPrompt({ tools: toolNames, map: mapText !== null });
    const tools: Anthropic.Beta.Messages.BetaTool[] = definitions.map((d) => ({
      name: d.name,
      description: d.description,
      input_schema: d.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
      // Inputs stream as generated; the API then does not validate them, runTool does.
      eager_input_streaming: true,
    }));
    // Cache breakpoints are Anthropic's; a local server just reuses the KV cache of an unchanged prefix.
    const system: Anthropic.Beta.Messages.BetaTextBlockParam[] = [
      { type: "text", text: prompt, ...(anthropic ? { cache_control: { type: "ephemeral" as const } } : {}) },
    ];
    const repository = repositoryBlock({ repoId: index.repo.repoId, commit: index.commit, mapText, focus: options.focus ?? [] });
    const messages: BetaMessageParam[] = [firstMessage(repository, question, { cache: anthropic })];
    const betas = [CONTEXT_EDITING_BETA, ...(features.serverFallback ? [SERVER_FALLBACK_BETA] : [])];
    emit({ type: "start", question, repoId: index.repo.repoId, commit: index.commit, model });

    // ---- 4. the loop ----
    const turns: TurnRecord[] = [];
    const toolCalls: ToolCallRecord[] = [];
    const errors: Transcript["errors"] = [];
    const totals: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let toolCallsDone = 0;
    // Declared through a cast: it is set inside `reachLimit`, which control-flow narrowing cannot see.
    let finalLimit = null as { limit: LimitName; detail: string } | null;
    let answer = "";
    let stop: Transcript["stop"] | null = null;
    let apiFailure: { message: string; status: number | null } | null = null;

    const reachLimit = (limit: LimitName, detail: string) => {
      finalLimit = { limit, detail };
      emit({ type: "limit", limit, detail });
      appendNotice(messages, limitNotice(limit, detail), features.systemMessages);
    };

    /**
     * One request to the model with the conversation so far. The response is recorded (usage,
     * turn record, events) and appended to the history as is; an API error is returned, not
     * thrown, so each caller decides what it means for the run.
     */
    const callModel = async (turn: number, final: boolean): Promise<{ response: BetaMessage; record: TurnRecord } | { error: unknown }> => {
      const request: ModelRequest = {
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        system,
        tools,
        messages,
        // Anthropic only: automatic caching of the growing conversation (breakpoint 3, after the two
        // explicit ones) and server-side clearing of old tool results. The Ollama adapter clears
        // old results itself when the local context window fills up.
        ...(anthropic ? { cache_control: { type: "ephemeral" as const }, context_management: { edits: [CLEAR_OLD_TOOL_RESULTS] }, betas } : {}),
        ...(effort ? { output_config: { effort } } : {}),
        ...(final ? { tool_choice: { type: "none" as const } } : {}),
        ...(features.serverFallback ? { fallbacks: "default" as const } : {}),
      };

      emit({ type: "turn_start", turn, final });
      const started = performance.now();
      let response: BetaMessage;
      try {
        response = await client.createMessage(request, {
          onText: (delta) => emit({ type: "text", turn, delta }),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (err) {
        return { error: err };
      }
      const usage = usageOf(response);
      addUsage(totals, usage);
      const record = turnRecord(turn, final, response, usage, performance.now() - started);
      turns.push(record);
      emit({ type: "turn_end", turn, stopReason: response.stop_reason, model: response.model, usage, clearedToolUses: record.clearedToolUses });
      // Append the response as is: thinking blocks must go back unchanged.
      messages.push({ role: "assistant", content: response.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
      return { response, record };
    };
    const isCancel = (err: unknown) => isAbort(err) || options.signal?.aborted === true;

    for (let turn = 1; ; turn++) {
      // The last allowed turn is always a final one: tools off, answer requested.
      if (turn >= limits.maxTurns && finalLimit === null) reachLimit("max_turns", `${limits.maxTurns} turns`);
      const final = finalLimit !== null;
      const outcome = await callModel(turn, final);
      if ("error" in outcome) {
        if (isCancel(outcome.error)) {
          stop = { reason: "aborted", detail: null };
        } else {
          apiFailure = describeApiError(outcome.error);
          errors.push({ turn, ...apiFailure });
          stop = { reason: "error", detail: apiFailure.message };
        }
        break;
      }
      const { response, record } = outcome;
      const usage = record.usage;

      if (response.stop_reason === "refusal") {
        answer = record.text;
        stop = { reason: "refusal", detail: record.refusalCategory };
        break;
      }
      if (response.stop_reason === "pause_turn") continue; // the model paused a long turn: send it back to resume
      const uses = response.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
      if (final || uses.length === 0) {
        answer = record.text;
        stop = finalLimit
          ? { reason: finalLimit.limit, detail: finalLimit.detail }
          : response.stop_reason === "max_tokens"
            ? { reason: "truncated", detail: `the response reached the ${MAX_OUTPUT_TOKENS}-token output cap` }
            : { reason: "answered", detail: null };
        break;
      }

      // Run the requested tools, in parallel, within the tool-call limit; ALL results go back in ONE message.
      const room = Math.max(0, limits.maxToolCalls - toolCallsDone);
      const cutOff = response.stop_reason === "max_tokens"; // the last tool input may be incomplete
      const results: BetaToolResultBlockParam[] = await Promise.all(
        uses.map(async (use, i): Promise<BetaToolResultBlockParam> => {
          let skipReason: string | null = null;
          if (cutOff) skipReason = "Not run: the response was cut off by the output limit before this call was complete. Call it again.";
          else if (i >= room) skipReason = `Not run: the limit of ${limits.maxToolCalls} tool calls for this question was reached.`;
          if (skipReason) {
            toolCalls.push({ turn, id: use.id, name: use.name, input: use.input, isError: true, truncated: false, skipped: true, resultText: skipReason, resultTokens: 0, ms: 0 });
            return { type: "tool_result", tool_use_id: use.id, content: skipReason, is_error: true };
          }
          emit({ type: "tool_call", turn, id: use.id, name: use.name, input: use.input });
          // A tool left out of this run (a subset) is refused like an unknown one: runTool would run it.
          const result = allowed.has(use.name) ? await runTool(ctx, use.name, use.input) : unavailableTool(use.name, toolNames);
          const call: ToolCallRecord = {
            turn,
            id: use.id,
            name: use.name,
            input: use.input,
            isError: result.isError,
            truncated: result.truncated,
            skipped: false,
            resultText: result.text,
            resultTokens: result.tokens,
            ms: Math.round(result.ms),
          };
          toolCalls.push(call);
          emit({ type: "tool_result", turn, id: use.id, name: use.name, text: result.text, isError: result.isError, truncated: result.truncated, tokens: result.tokens, ms: result.ms });
          return { type: "tool_result", tool_use_id: use.id, content: result.text, ...(result.isError ? { is_error: true } : {}) };
        }),
      );
      const executed = cutOff ? 0 : Math.min(room, uses.length);
      toolCallsDone += executed;
      messages.push({ role: "user", content: results });

      // Does the next request have to be the last one?
      if (!cutOff && (uses.length > room || toolCallsDone >= limits.maxToolCalls)) {
        reachLimit("max_tool_calls", `${limits.maxToolCalls} tool calls`);
      } else {
        const used = totalOf(totals);
        const resultTokens = toolCalls.filter((c) => c.turn === turn).reduce((sum, c) => sum + c.resultTokens, 0);
        const nextRequest = promptOf(usage) + usage.outputTokens + resultTokens;
        if (used + nextRequest > limits.maxTotalTokens) reachLimit("max_total_tokens", `${used} of ${limits.maxTotalTokens} tokens used`);
      }
    }

    // ---- 5. citations: checked against the index; missing or mostly invalid → one rewrite request ----
    let citations = answer ? await validateCitations(answer, ctx) : [];
    let citationRepair: CitationRepair | null = null;
    if (options.repairCitations !== false && stop !== null && needsCitationRepair(stop.reason, answer, citations, toolCalls)) {
      const before = citationCounts(citations);
      const original = { before, turn: null, after: null, kept: "original" as const, originalAnswer: answer };
      const noRoom = repairRoom(stop.reason, turns, totals, limits);
      if (noRoom !== null) {
        citationRepair = { ...original, note: noRoom };
      } else {
        // Appended like everything else (the history stays append-only); tools off: a rewrite, not more exploring.
        const turn = turns.length + 1;
        emit({ type: "citation_repair", turn, ...before });
        appendNotice(messages, citationRepairNotice(citations), features.systemMessages);
        const outcome = await callModel(turn, true);
        if ("error" in outcome) {
          // The first answer stands: a failed rewrite is recorded, not an error of the run (unless cancelled).
          if (isCancel(outcome.error)) stop = { reason: "aborted", detail: null };
          else errors.push({ turn, ...describeApiError(outcome.error) });
          citationRepair = { ...original, turn, note: "the rewrite request failed" };
        } else if (outcome.response.stop_reason !== "end_turn" || outcome.record.text.trim() === "") {
          citationRepair = { ...original, turn, note: `the rewrite did not finish (stop reason ${outcome.response.stop_reason ?? "none"})` };
        } else {
          const rewritten = await validateCitations(outcome.record.text, ctx);
          const after = citationCounts(rewritten);
          if (after.valid > before.valid) {
            answer = outcome.record.text;
            citations = rewritten;
            citationRepair = { ...original, turn, after, kept: "rewrite", note: null };
          } else {
            citationRepair = { ...original, turn, after, note: "the rewrite has no more valid citations than the first answer" };
          }
        }
      }
    }

    // ---- 6. cost, transcript ----
    const costs = turns.map((t) => requestCost(provider, t.model, t.usage, t.serviceTier));
    const unknownPrice = costs.some((c) => c === null);
    const transcript: Transcript = {
      schemaVersion: 1,
      id: transcriptId(startedAt, question),
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      question,
      repo: { input: repo, repoId: index.repo.repoId, commit: index.commit },
      provider,
      model,
      effort,
      limits,
      systemPrompt: prompt,
      tools: { names: definitions.map((d) => d.name), definitionsHash: definitionsHash(definitions) },
      context: { mapTokens, mapText: mapText ?? "", focus: [...(options.focus ?? [])] },
      turns,
      toolCalls,
      answer,
      citations,
      citationRepair,
      usage: { ...totals, totalTokens: totalOf(totals) },
      cost: {
        usd: unknownPrice ? null : costs.reduce<number>((sum, c) => sum + (c ?? 0), 0),
        pricesAsOf: PRICES_AS_OF[provider],
        note: unknownPrice ? `no price table for ${[...new Set(turns.filter((t) => requestCost(provider, t.model, t.usage, t.serviceTier) === null).map((t) => t.model))].join(", ")}` : null,
      },
      stop: stop ?? { reason: "error", detail: "the loop ended without a stop reason" },
      errors,
    };
    const transcriptPath = options.transcriptDir === false ? null : await saveTranscript(transcript, options.transcriptDir ?? defaultTranscriptDir());

    if (transcript.stop.reason === "aborted") throw new AskError("aborted", "La pregunta se canceló.", { transcript, transcriptPath });
    if (apiFailure) {
      throw new AskError("api", `Error de ${PROVIDER_NAMES[provider]}: ${apiFailure.message}`, {
        ...(apiFailure.status !== null ? { status: apiFailure.status } : {}),
        transcript,
        transcriptPath,
      });
    }
    const result: AskResult = {
      answer,
      citations,
      stop: transcript.stop,
      usage: transcript.usage,
      costUsd: transcript.cost.usd,
      turns: turns.length,
      toolCalls: toolCalls.filter((c) => !c.skipped).length,
      transcript,
      transcriptPath,
    };
    emit({ type: "done", result });
    return result;
  } finally {
    if (ownsContext) await ctx.close();
  }
}

/**
 * The tools of a run: all of them by default, or the subset in `options.tools` (the eval's
 * ablations, e.g. only code_grep + code_read_file), in registry order. An unknown name is an error
 * before anything runs, with the valid names.
 */
function selectTools(requested: readonly string[] | undefined): string[] {
  const all = ALL_TOOLS.map((t) => t.name);
  if (requested === undefined) return TOOLS.map((t) => t.name);
  const unknown = requested.filter((name) => !all.includes(name));
  if (unknown.length > 0) throw new AskError("bad-tools", `Tools desconocidas: ${unknown.join(", ")}. Las que hay: ${all.join(", ")}.`);
  if (requested.length === 0) throw new AskError("bad-tools", "Hace falta al menos una tool.");
  return all.filter((name) => requested.includes(name));
}

/** The result for a call to a tool this run does not have (as runTool answers an unknown tool). */
function unavailableTool(name: string, available: readonly string[]): ToolResult {
  return { tool: name, text: `Error: there is no tool "${name}" in this session. Available tools: ${available.join(", ")}.`, isError: true, truncated: false, tokens: 0, ms: 0 };
}

/** Stop reasons that come with an answer worth repairing (a refusal or a cut-off answer is left as is). */
const ANSWERED: ReadonlySet<AskStopReason> = new Set(["answered", "max_turns", "max_tool_calls", "max_total_tokens"]);
/** Room kept for the repair notice when estimating whether the rewrite fits within the token limit. */
const REPAIR_NOTICE_TOKENS = 500;

/**
 * Does the answer need the citation repair? Only if the model read code (at least one tool call
 * ran without error: otherwise there is nothing to cite) and its citations are missing, or more
 * of them are invalid than valid. A few bad ones among good ones are left for the eval to see.
 */
function needsCitationRepair(reason: AskStopReason, answer: string, citations: readonly Citation[], toolCalls: readonly ToolCallRecord[]): boolean {
  if (!ANSWERED.has(reason) || answer.trim() === "") return false;
  if (!toolCalls.some((c) => !c.isError && !c.skipped)) return false;
  const { valid, invalid } = citationCounts(citations);
  return valid === 0 || invalid > valid;
}

function citationCounts(citations: readonly Citation[]): { valid: number; invalid: number } {
  const valid = citations.filter((c) => c.valid).length;
  return { valid, invalid: citations.length - valid };
}

/**
 * Why the rewrite request does not fit within the limits, or null if it does. The limits are the
 * user's caps: the repair never goes past them. Its size is estimated from the last turn: the same
 * prompt plus the answer (now part of the history) and the notice, and about as much output again.
 */
function repairRoom(reason: AskStopReason, turns: readonly TurnRecord[], totals: TokenUsage, limits: AskLimits): string | null {
  if (reason === "max_turns" || turns.length >= limits.maxTurns) return `no turns left (max_turns ${limits.maxTurns})`;
  const noTokens = `no tokens left (max_total_tokens ${limits.maxTotalTokens})`;
  if (reason === "max_total_tokens") return noTokens;
  const last = turns[turns.length - 1];
  const estimate = last ? promptOf(last.usage) + 2 * last.usage.outputTokens + REPAIR_NOTICE_TOKENS : REPAIR_NOTICE_TOKENS;
  return totalOf(totals) + estimate > limits.maxTotalTokens ? noTokens : null;
}

/** The `ModelClient` of a provider, configured from the options. */
function clientFor(provider: Provider, options: AskOptions): ModelClient {
  if (provider === "openai") return openaiClient(options.serviceTier ? { serviceTier: options.serviceTier } : {});
  if (provider === "anthropic") return anthropicClient();
  // With Ollama, effort "low" turns the model's thinking off (faster; a local model thinks slowly).
  return ollamaClient({ ...options.ollama, ...(options.effort === "low" ? { think: false } : {}) });
}

/**
 * Appends the limit notice: as a mid-conversation `system` message (operator authority, keeps the
 * cache) where the model supports it; otherwise as a text block after the tool results of the
 * last user message. Either way it is appended, never inserted: the history stays append-only.
 */
function appendNotice(messages: BetaMessageParam[], text: string, systemMessages: boolean): void {
  if (systemMessages) {
    messages.push({ role: "system", content: text });
    return;
  }
  const last = messages[messages.length - 1];
  const block = { type: "text" as const, text: `<system-reminder>\n${text}\n</system-reminder>` };
  if (last && last.role === "user" && Array.isArray(last.content)) last.content.push(block);
  else messages.push({ role: "user", content: [block] });
}

function usageOf(response: BetaMessage): TokenUsage {
  const u = response.usage;
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

function addUsage(totals: TokenUsage, usage: TokenUsage): void {
  totals.inputTokens += usage.inputTokens;
  totals.outputTokens += usage.outputTokens;
  totals.cacheReadTokens += usage.cacheReadTokens;
  totals.cacheWriteTokens += usage.cacheWriteTokens;
}

/** Everything the model read in one request: uncached input + cache reads + cache writes. */
function promptOf(usage: TokenUsage): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

function totalOf(usage: TokenUsage): number {
  return promptOf(usage) + usage.outputTokens;
}

function textOf(content: readonly BetaContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function turnRecord(turn: number, final: boolean, response: BetaMessage, usage: TokenUsage, ms: number): TurnRecord {
  const cleared = (response.context_management?.applied_edits ?? []).filter((e) => "cleared_tool_uses" in e);
  return {
    turn,
    final,
    model: response.model,
    stopReason: response.stop_reason,
    refusalCategory: response.stop_details?.category ?? null,
    text: textOf(response.content),
    thinkingBlocks: response.content.filter((b) => b.type === "thinking" || b.type === "redacted_thinking").length,
    toolUseIds: response.content.filter((b) => b.type === "tool_use").map((b) => (b as Anthropic.Beta.Messages.BetaToolUseBlock).id),
    usage,
    serviceTier: (response.usage as { service_tier?: string | null }).service_tier ?? null,
    clearedToolUses: cleared.reduce((sum, e) => sum + ("cleared_tool_uses" in e ? e.cleared_tool_uses : 0), 0),
    clearedInputTokens: cleared.reduce((sum, e) => sum + ("cleared_input_tokens" in e ? e.cleared_input_tokens : 0), 0),
    ms: Math.round(ms),
  };
}
