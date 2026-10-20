/**
 * The Ollama `ModelClient`: a local model (default qwen3:8b) through Ollama's REST API
 * (`POST /api/chat`, streamed as one JSON object per line). Plain `fetch`, no dependency.
 *
 * The loop speaks the Anthropic Messages shapes; this adapter translates both ways:
 *
 *   request (Anthropic)                     →  Ollama /api/chat
 *   system blocks                           →  one `system` message
 *   assistant text + `tool_use` blocks      →  `assistant` message with `tool_calls`
 *   user `tool_result` blocks               →  one `tool` message each (with `tool_name`)
 *   user text blocks                        →  a `user` message (after the tool messages)
 *   tools (`input_schema`)                  →  `{ type: "function", function: { parameters } }`
 *   `tool_choice: none` (final answer)      →  no tools sent at all
 *
 *   Ollama response                         →  BetaMessage
 *   `content` (minus `<think>` blocks)      →  a text block
 *   `tool_calls` (they have no ids)         →  `tool_use` blocks with generated ids
 *   `done_reason: "length"`                 →  stop reason `max_tokens`
 *   `prompt_eval_count` / `eval_count`      →  input / output tokens
 *
 * The context window is the trap: when a prompt is longer than `num_ctx`, Ollama silently drops
 * its BEGINNING — the system prompt and the repository map. So the window is always set
 * explicitly, and before sending, the adapter does locally what Anthropic's context editing does
 * on its server: if the prompt would pass `fillLimit` of the window, the oldest tool results are
 * replaced by a short placeholder in the copy it sends. The loop's own history is never touched
 * (it stays append-only), and the response reports the clearing as `context_management`.
 */
import { approxTokens } from "@codegraph/core";
import { AskError, ProviderError, type BetaMessage, type ModelClient, type ModelRequest } from "./types.ts";

export type OllamaClientOptions = {
  /** Default: the OLLAMA_HOST variable, else http://localhost:11434. */
  host?: string;
  /** Context window (`num_ctx`). Default 8192 (see `DEFAULT_NUM_CTX`). */
  numCtx?: number;
  /** Share of the window a prompt may fill before old tool results are cleared. Default 0.85 (the estimate already overcounts). */
  fillLimit?: number;
  /** Most recent tool results that are never cleared. Default 3. */
  keepToolResults?: number;
  /** Ollama's `think` flag; unset = the model's default (thinking text never reaches the answer). */
  think?: boolean;
  /** For tests. */
  fetch?: typeof fetch;
};

export const DEFAULT_OLLAMA_HOST = "http://localhost:11434";
/**
 * Measured with qwen3:8b on an 8 GB RTX 4060: the window decides whether the model fits in the GPU.
 * 6144: 40 tok/s (all on the GPU, but too little room for an agent); 8192: 26 tok/s (7% on the
 * CPU); 12288: 14 tok/s; 16384: 9 tok/s (25% on the CPU). 8192 is the balance; raise it with
 * --num-ctx on a bigger GPU, or with a quantized KV cache (OLLAMA_KV_CACHE_TYPE=q8_0).
 */
export const DEFAULT_NUM_CTX = 8192;

/** What replaces a cleared tool result (the model can call the tool again). */
const CLEARED = "[Old tool result cleared to fit the model's context window. Call the tool again if you need it.]";

type OllamaToolCall = { function: { name: string; arguments?: Record<string, unknown> } };
type OllamaMessage = { role: "system" | "user" | "assistant" | "tool"; content: string; tool_calls?: OllamaToolCall[]; tool_name?: string };
type OllamaChunk = {
  message?: { content?: string; thinking?: string; tool_calls?: OllamaToolCall[] };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
};

export function ollamaClient(options: OllamaClientOptions = {}): ModelClient {
  const host = (options.host ?? process.env.OLLAMA_HOST ?? DEFAULT_OLLAMA_HOST).replace(/\/+$/, "");
  const base = /^https?:\/\//.test(host) ? host : `http://${host}`;
  const numCtx = options.numCtx ?? DEFAULT_NUM_CTX;
  const fillLimit = options.fillLimit ?? 0.85;
  const keep = options.keepToolResults ?? 3;
  const doFetch = options.fetch ?? fetch;
  let nextId = 0;

  /** POST to Ollama, turning network and HTTP failures into readable errors. */
  async function post(endpoint: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(`${base}${endpoint}`, { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw new ProviderError(`no se pudo conectar con Ollama en ${base}: ¿está corriendo? (abrí la app de Ollama o corré "ollama serve")`, null);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const message = (() => {
        try {
          return String((JSON.parse(detail) as { error?: string }).error ?? detail);
        } catch {
          return detail;
        }
      })();
      const model = (body as { model?: string }).model ?? "";
      if (res.status === 404) throw new ProviderError(`el modelo "${model}" no está instalado en Ollama: corré "ollama pull ${model}"`, 404);
      throw new ProviderError(`Ollama respondió ${res.status}: ${message}`, res.status);
    }
    return res;
  }

  return {
    async prepare(model) {
      try {
        await post("/api/show", { model });
      } catch (err) {
        throw new AskError("provider-unavailable", err instanceof Error ? err.message : String(err), { cause: err });
      }
    },

    async createMessage(request, { onText, signal }) {
      const messages = toOllamaMessages(request);
      const tools = request.tool_choice?.type === "none" ? [] : toOllamaTools(request);
      const cleared = fitWindow(messages, tools, Math.floor(numCtx * fillLimit), keep);
      const res = await post(
        "/api/chat",
        {
          model: request.model,
          messages,
          ...(tools.length > 0 ? { tools } : {}),
          stream: true,
          options: { num_ctx: numCtx, num_predict: request.max_tokens },
          ...(options.think !== undefined ? { think: options.think } : {}),
        },
        signal,
      );

      // Read the stream: text deltas (without thinking), tool calls, and the final counts.
      const filter = new ThinkFilter();
      let text = "";
      const calls: OllamaToolCall[] = [];
      let last: OllamaChunk = {};
      for await (const chunk of readLines(res, signal)) {
        if (chunk.error) throw new ProviderError(`Ollama: ${chunk.error}`, null);
        const delta = chunk.message?.content ?? "";
        if (delta) {
          const visible = filter.push(delta);
          text += visible;
          if (visible) onText?.(visible);
        }
        calls.push(...(chunk.message?.tool_calls ?? []));
        last = chunk;
      }
      const rest = filter.flush();
      text += rest;
      if (rest) onText?.(rest);

      const content: unknown[] = [];
      if (text.trim() !== "") content.push({ type: "text", text: text.trim(), citations: null });
      for (const call of calls) {
        content.push({ type: "tool_use", id: `toolu_ollama_${++nextId}`, name: call.function.name, input: call.function.arguments ?? {} });
      }
      return {
        id: `msg_ollama_${nextId}_${Date.now()}`,
        type: "message",
        role: "assistant",
        model: request.model,
        content,
        stop_reason: calls.length > 0 ? "tool_use" : last.done_reason === "length" ? "max_tokens" : "end_turn",
        stop_sequence: null,
        stop_details: null,
        container: null,
        diagnostics: null,
        context_management: cleared.uses > 0 ? { applied_edits: [{ type: "clear_tool_uses_20250919", cleared_tool_uses: cleared.uses, cleared_input_tokens: cleared.tokens }] } : null,
        usage: { input_tokens: last.prompt_eval_count ?? 0, output_tokens: last.eval_count ?? 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      } as unknown as BetaMessage;
    },
  };
}

/** The Anthropic-shaped conversation as Ollama chat messages (see the table in the module comment). */
export function toOllamaMessages(request: ModelRequest): OllamaMessage[] {
  const out: OllamaMessage[] = [];
  const system = typeof request.system === "string" ? request.system : (request.system ?? []).map((b) => b.text).join("\n\n");
  if (system) out.push({ role: "system", content: system });
  const toolNames = new Map<string, string>(); // tool_use id → tool name, for the `tool` messages
  for (const message of request.messages) {
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as unknown as Block[]);
    if (message.role === "system") {
      out.push({ role: "system", content: textOf(blocks) });
    } else if (message.role === "assistant") {
      const calls: OllamaToolCall[] = [];
      for (const b of blocks) {
        if (b.type !== "tool_use") continue;
        toolNames.set(String(b.id), String(b.name));
        calls.push({ function: { name: String(b.name), arguments: (b.input ?? {}) as Record<string, unknown> } });
      }
      out.push({ role: "assistant", content: textOf(blocks), ...(calls.length > 0 ? { tool_calls: calls } : {}) });
    } else {
      // Tool results first (they answer the previous assistant turn), then any text (e.g. a notice).
      for (const b of blocks) {
        if (b.type === "tool_result") out.push({ role: "tool", tool_name: toolNames.get(String(b.tool_use_id)) ?? "", content: resultText(b.content) });
      }
      const text = textOf(blocks);
      if (text) out.push({ role: "user", content: text });
    }
  }
  return out;
}

/** The request's tools in Ollama's (OpenAI-style) function format. */
export function toOllamaTools(request: ModelRequest): { type: "function"; function: { name: string; description: string; parameters: unknown } }[] {
  return (request.tools ?? []).map((t) => {
    const tool = t as { name: string; description?: string; input_schema?: unknown };
    return { type: "function", function: { name: tool.name, description: tool.description ?? "", parameters: tool.input_schema ?? { type: "object" } } };
  });
}

/**
 * Keeps the prompt under `limit` tokens (estimated with `approxTokens`, which overestimates) by
 * clearing the oldest tool results, keeping the `keep` most recent. Mutates `messages` (the copy
 * being sent). Throws if even that is not enough: sending it would make Ollama drop the start.
 */
export function fitWindow(messages: OllamaMessage[], tools: unknown[], limit: number, keep: number): { uses: number; tokens: number } {
  const size = () => approxTokens(JSON.stringify(tools)) + messages.reduce((sum, m) => sum + approxTokens(m.content) + (m.tool_calls ? approxTokens(JSON.stringify(m.tool_calls)) : 0) + 4, 0);
  let total = size();
  const cleared = { uses: 0, tokens: 0 };
  const toolMessages = messages.filter((m) => m.role === "tool");
  for (const m of toolMessages.slice(0, Math.max(0, toolMessages.length - keep))) {
    if (total <= limit) break;
    const before = approxTokens(m.content);
    if (m.content === CLEARED) continue;
    m.content = CLEARED;
    cleared.uses++;
    cleared.tokens += before - approxTokens(CLEARED);
    total = size();
  }
  if (total > limit) {
    throw new ProviderError(
      `la conversación ya no entra en la ventana de contexto del modelo (~${total} tokens de ${limit} permitidos): subí --num-ctx o bajá --map-tokens`,
      null,
    );
  }
  return cleared;
}

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown };

function textOf(blocks: readonly Block[]): string {
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n\n");
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return (content as Block[]).map((b) => b.text ?? "").join("\n");
  return "";
}

/** The NDJSON stream of Ollama: one chunk per line. */
async function* readLines(res: Response, signal?: AbortSignal): AsyncGenerator<OllamaChunk> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    buffer += decoder.decode(bytes, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line) as OllamaChunk;
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) yield JSON.parse(buffer) as OllamaChunk;
}

/**
 * Removes `<think>…</think>` from streamed text (some models put their reasoning in the content).
 * Tags can be split across chunks, so a possible partial tag at the end is held back until the
 * next chunk shows what it is.
 */
export class ThinkFilter {
  private pending = "";
  private inside = false;

  push(delta: string): string {
    this.pending += delta;
    let out = "";
    for (;;) {
      const tag = this.inside ? "</think>" : "<think>";
      const at = this.pending.indexOf(tag);
      if (at !== -1) {
        if (!this.inside) out += this.pending.slice(0, at);
        this.pending = this.pending.slice(at + tag.length);
        this.inside = !this.inside;
        continue;
      }
      // Keep a tail that could be the start of the tag; release the rest.
      const hold = partialTagLength(this.pending, tag);
      const release = this.pending.slice(0, this.pending.length - hold);
      if (!this.inside) out += release;
      this.pending = this.pending.slice(this.pending.length - hold);
      return out;
    }
  }

  flush(): string {
    const rest = this.inside ? "" : this.pending;
    this.pending = "";
    return rest;
  }
}

/** Length of the longest suffix of `text` that is a prefix of `tag`. */
function partialTagLength(text: string, tag: string): number {
  for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) if (tag.startsWith(text.slice(-n))) return n;
  return 0;
}

