/**
 * The OpenAI `ModelClient`: the Responses API through the official SDK (`openai`).
 *
 * Why the Responses API and not Chat Completions: OpenAI's current models reason before they
 * answer, and in a tool loop that reasoning must be passed back with the tool results (OpenAI
 * "highly recommends" it). Only the Responses API returns it, as `reasoning` items with an
 * encrypted copy of the reasoning. It runs stateless here (`store: false`): nothing is kept on
 * OpenAI's side, and the whole conversation is sent on every turn, as with the other providers.
 *
 * The loop speaks the Anthropic Messages shapes; this adapter translates both ways:
 *
 *   request (Anthropic)                     →  Responses API
 *   system blocks                           →  `instructions`
 *   user text blocks                        →  `{ role: "user" }` input message
 *   user `tool_result` blocks               →  `function_call_output` items (by `call_id`)
 *   mid-conversation `role: "system"`       →  `{ role: "developer" }` message (operator authority)
 *   assistant `tool_use` blocks             →  `function_call` items (arguments as a JSON string)
 *   assistant `thinking` blocks we produced →  the original `reasoning` items, unchanged
 *   `output_config.effort`                  →  `reasoning.effort`
 *   `tool_choice: none` (final answer)      →  `tool_choice: "none"` (tools stay: same prefix)
 *
 *   Responses output                        →  BetaMessage
 *   `reasoning` item                        →  `thinking` block; the item travels, opaque, in `signature`
 *   `message` item                          →  text block
 *   `function_call` item                    →  `tool_use` block (`id` = `call_id`, arguments parsed)
 *   `incomplete: max_output_tokens`         →  stop reason `max_tokens`
 *   usage                                   →  input (uncached), cache reads (`cached_tokens`), output
 *   `service_tier` of the response          →  `usage.service_tier` (what the request is priced by)
 *
 * Flex (`serviceTier: "flex"`): the same model at half the price, slower, and sometimes without
 * capacity ("Flex processing is temporarily unavailable", not charged). With it the SDK retries more
 * and waits longer before timing out; on top of that, a request Flex could not take is retried here
 * with growing waits and, if it still cannot, sent once on the standard tier (`flexFallback`), as
 * OpenAI's Flex guide suggests. Each request is priced by the tier that actually served it.
 *
 * Prompt caching is automatic at OpenAI (no breakpoints, no write cost); `prompt_cache_key` routes
 * requests that share the same prefix (same tools, system prompt and repository map) to the same
 * cache, so questions about the same snapshot hit it.
 */
import { createHash } from "node:crypto";
import OpenAI from "openai";
import { AskError, ProviderError, type BetaMessage, type ModelClient, type ModelRequest } from "./types.ts";

type ResponsesParams = OpenAI.Responses.ResponseCreateParamsNonStreaming;
type OpenAIResponse = OpenAI.Responses.Response;
type InputItem = OpenAI.Responses.ResponseInputItem;

export type OpenAIClientOptions = {
  /** Default: the OPENAI_API_KEY environment variable (or the .env loaded by the CLI). */
  apiKey?: string;
  /** SDK retries for rate limits, overload and network errors. Default 2 (6 with Flex). */
  maxRetries?: number;
  /** "flex": request OpenAI's Flex tier (half price, slower). Default: the project's standard tier. */
  serviceTier?: "flex";
  /**
   * Waits before retrying a request Flex could not take ("Flex processing is temporarily
   * unavailable"). Default 5, 10, 20 and 40 s. Tests pass zeros.
   */
  flexBackoffMs?: readonly number[];
  /**
   * After those retries, send that one request on the standard tier (priced as standard) instead of
   * failing. Default true: a run should not lose a question because Flex had no capacity.
   */
  flexFallback?: boolean;
  /**
   * Sends one request and returns the complete response, reporting text deltas. Default: the
   * SDK's streaming call. Tests replace it to check the translation without calling the API.
   */
  send?: (params: ResponsesParams, options: { onTextDelta?: (delta: string) => void; signal?: AbortSignal }) => Promise<OpenAIResponse>;
};

/**
 * Flex without capacity. It can come as an HTTP 429 (which the SDK already retries) or as an error
 * event in the middle of the stream, without an HTTP status, which the SDK does not retry — measured
 * on 2026-10-22: 5 of the first 8 eval answers failed that way. Both are retried here.
 */
const FLEX_UNAVAILABLE = /flex processing is temporarily unavailable/i;
const FLEX_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000];

function isFlexUnavailable(err: unknown): boolean {
  return err instanceof OpenAI.APIError && (FLEX_UNAVAILABLE.test(err.message) || err.status === 429);
}

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

/** Waits `ms`, or rejects as a cancellation as soon as the signal aborts. */
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    // The listener goes away when the wait ends too: a run shares one signal across many requests.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Marks a `thinking` block that carries an OpenAI reasoning item (serialized after the marker). */
const REASONING_CARRIER = "openai-reasoning:";

export function openaiClient(options: OpenAIClientOptions = {}): ModelClient {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey && !options.send) {
    throw new AskError(
      "missing-api-key",
      "Falta la API key de OpenAI: poné OPENAI_API_KEY=… en el archivo .env de la raíz del proyecto " +
        "(copiá .env.example) o definila como variable de entorno. Se crea en https://platform.openai.com/api-keys",
    );
  }
  const flex = options.serviceTier === "flex";
  // Flex can answer 429 "resource unavailable" (not charged) and is slower: more retries, longer timeout.
  const sdk = options.send ? null : new OpenAI({ apiKey, maxRetries: options.maxRetries ?? (flex ? 6 : 2), ...(flex ? { timeout: 15 * 60 * 1000 } : {}) });
  const send =
    options.send ??
    (async (params, { onTextDelta, signal }) => {
      // Same object; typed as the stream method expects (the SDK types disagree under exactOptionalPropertyTypes).
      const stream = (sdk as OpenAI).responses.stream(params as Parameters<OpenAI["responses"]["stream"]>[0], signal ? { signal } : {});
      if (onTextDelta) stream.on("response.output_text.delta", (event) => onTextDelta(event.delta));
      return stream.finalResponse();
    });

  return {
    async prepare(model) {
      // One cheap call that checks both the key and access to the model, before any work.
      if (!sdk) return;
      try {
        await sdk.models.retrieve(model);
      } catch (err) {
        throw new AskError("provider-unavailable", describeOpenAIError(err, model).message, { cause: err });
      }
    },

    async createMessage(request, { onText, signal }) {
      const base = toResponsesParams(request);
      const backoff = options.flexBackoffMs ?? FLEX_BACKOFF_MS;
      // Flex until it fails for lack of capacity past the retries; then (by default) standard for this request.
      let tier: "flex" | null = flex ? "flex" : null;
      for (let attempt = 0; ; attempt++) {
        try {
          const params = { ...base, ...(tier ? { service_tier: tier } : {}) };
          const response = await send(params, { ...(onText ? { onTextDelta: onText } : {}), ...(signal ? { signal } : {}) });
          return fromResponse(response);
        } catch (err) {
          if (err instanceof OpenAI.APIUserAbortError) throw abortError();
          if (tier === "flex" && isFlexUnavailable(err)) {
            // The request produced nothing and the conversation did not change: sending it again is safe.
            const wait = backoff[attempt];
            if (wait !== undefined) {
              await sleep(wait, signal);
              continue;
            }
            if (options.flexFallback !== false) {
              tier = null;
              continue;
            }
          }
          if (err instanceof OpenAI.APIError) {
            const { message, status } = describeOpenAIError(err, request.model, { flex });
            throw new ProviderError(message, status);
          }
          throw err;
        }
      }
    },
  };
}

/** The Anthropic-shaped request as Responses API parameters (see the table in the module comment). */
export function toResponsesParams(request: ModelRequest): ResponsesParams {
  const instructions = typeof request.system === "string" ? request.system : (request.system ?? []).map((b) => b.text).join("\n\n");
  const input: InputItem[] = [];
  for (const message of request.messages) {
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as unknown as Block[]);
    if (message.role === "system") {
      input.push({ role: "developer", content: textOf(blocks) });
    } else if (message.role === "user") {
      // Tool results first (they answer the previous turn's calls), then any text (e.g. the question).
      for (const b of blocks) {
        if (b.type === "tool_result") input.push({ type: "function_call_output", call_id: String(b.tool_use_id), output: resultText(b.content) });
      }
      const text = textOf(blocks);
      if (text) input.push({ role: "user", content: text });
    } else {
      // Assistant turn, in its original order: reasoning, text, function calls.
      for (const b of blocks) {
        if (b.type === "thinking" && typeof b.signature === "string" && b.signature.startsWith(REASONING_CARRIER)) {
          input.push(JSON.parse(b.signature.slice(REASONING_CARRIER.length)) as InputItem);
        } else if (b.type === "text" && b.text) {
          input.push({ role: "assistant", content: b.text });
        } else if (b.type === "tool_use") {
          input.push({ type: "function_call", call_id: String(b.id), name: String(b.name), arguments: JSON.stringify(b.input ?? {}) });
        }
      }
    }
  }
  const tools: OpenAI.Responses.FunctionTool[] = (request.tools ?? []).map((t) => {
    const tool = t as { name: string; description?: string; input_schema?: Record<string, unknown> };
    // Not `strict`: OpenAI's strict mode requires every parameter to be required; runTool validates.
    return { type: "function", name: tool.name, description: tool.description ?? "", parameters: tool.input_schema ?? { type: "object" }, strict: false };
  });
  const effort = request.output_config?.effort;
  return {
    model: request.model,
    instructions,
    input,
    // A request without tools (the eval's judge) sends neither: a tool_choice with no tools is pointless.
    ...(tools.length > 0 ? { tools, tool_choice: request.tool_choice?.type === "none" ? "none" : "auto" } : {}),
    max_output_tokens: request.max_tokens,
    store: false,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: cacheKey(instructions, request),
    ...(effort ? { reasoning: { effort } } : {}),
  } as ResponsesParams;
}

/** The Responses API output as an Anthropic-shaped message (see the table in the module comment). */
export function fromResponse(response: OpenAIResponse): BetaMessage {
  const content: unknown[] = [];
  let calls = 0;
  let refused = false;
  for (const item of response.output) {
    if (item.type === "reasoning") {
      content.push({ type: "thinking", thinking: item.summary.map((s) => s.text).join("\n"), signature: REASONING_CARRIER + JSON.stringify(item) });
    } else if (item.type === "message") {
      let text = "";
      for (const part of item.content) {
        if (part.type === "output_text") text += part.text;
        else if (part.type === "refusal") {
          text += part.refusal;
          refused = true;
        }
      }
      if (text) content.push({ type: "text", text, citations: null });
    } else if (item.type === "function_call") {
      calls++;
      content.push({ type: "tool_use", id: item.call_id, name: item.name, input: parseArguments(item.arguments) });
    }
  }
  const incomplete = response.status === "incomplete" ? response.incomplete_details?.reason : undefined;
  const stopReason =
    calls > 0 ? "tool_use" : incomplete === "max_output_tokens" ? "max_tokens" : incomplete === "content_filter" || refused ? "refusal" : "end_turn";
  const cached = response.usage?.input_tokens_details?.cached_tokens ?? 0;
  return {
    id: response.id,
    type: "message",
    role: "assistant",
    model: response.model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: stopReason === "refusal" ? { type: "refusal", category: incomplete ?? "refusal", explanation: null } : null,
    container: null,
    diagnostics: null,
    context_management: null,
    usage: {
      input_tokens: (response.usage?.input_tokens ?? 0) - cached,
      output_tokens: response.usage?.output_tokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
      // OpenAI's tier ("default", "flex"…) where Anthropic reports its own ("standard"…): the cost depends on it.
      service_tier: response.service_tier ?? null,
    },
  } as unknown as BetaMessage;
}

/** Function arguments arrive as a JSON string; unparseable ones reach runTool, which says what is wrong. */
function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { _unparseable_arguments: raw };
  }
}

/** Same tools + instructions + repository block → same key → same server-side cache. */
function cacheKey(instructions: string, request: ModelRequest): string {
  const first = request.messages[0];
  const repository = first && Array.isArray(first.content) ? JSON.stringify(first.content[0] ?? "") : "";
  const tools = JSON.stringify((request.tools ?? []).map((t) => (t as { name: string }).name));
  return `codegraph-${createHash("sha256").update(instructions).update(tools).update(repository).digest("hex").slice(0, 24)}`;
}

/** A readable description of an OpenAI API failure (Spanish, like the rest of the user-facing errors). */
export function describeOpenAIError(err: unknown, model: string, options: { flex?: boolean } = {}): { message: string; status: number | null } {
  if (err instanceof OpenAI.AuthenticationError) return { message: "la API key de OpenAI no es válida (401)", status: 401 };
  if (err instanceof OpenAI.PermissionDeniedError) return { message: `tu cuenta de OpenAI no tiene permiso para usar "${model}" (403)`, status: 403 };
  if (err instanceof OpenAI.NotFoundError) return { message: `el modelo "${model}" no existe o tu cuenta no tiene acceso (404)`, status: 404 };
  if (err instanceof OpenAI.RateLimitError) {
    if (options.flex) {
      return { message: "Flex no tuvo capacidad (429) aun después de reintentar; esos intentos no se cobran: probá más tarde o sin Flex", status: 429 };
    }
    return { message: "límite de uso de OpenAI (429) aun después de reintentar; si la cuenta es nueva, revisá que tenga saldo", status: 429 };
  }
  if (err instanceof OpenAI.BadRequestError) return { message: `OpenAI rechazó el pedido (400): ${err.message}`, status: 400 };
  if (err instanceof OpenAI.APIConnectionError) return { message: "no se pudo conectar con la API de OpenAI (red)", status: null };
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === "number" ? err.status : null;
    return { message: `error de la API de OpenAI${status ? ` (${status})` : ""}, aun después de reintentar: ${err.message}`, status };
  }
  return { message: err instanceof Error ? err.message : String(err), status: null };
}

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; signature?: string };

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
