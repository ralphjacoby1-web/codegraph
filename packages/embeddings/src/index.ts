/**
 * @codegraph/embeddings: the embedding providers of the semantic search (phase 11).
 *
 * `core` only knows the `EmbeddingProvider` interface (it never calls a model); this package has
 * the real ones, used by the CLI, the eval and the MCP server:
 *
 * - `ollamaEmbedder`: a local model through Ollama (`POST /api/embed`). Free, private (the code
 *   never leaves the machine), needs Ollama running with the model pulled.
 * - `openaiEmbedder`: OpenAI's embeddings API (`POST /v1/embeddings`). Paid per token, needs
 *   `OPENAI_API_KEY`, sends the code to OpenAI.
 * - `hashEmbedder`: a deterministic fake for tests (no model, no network).
 *
 * Only `fetch`, no SDK: an embeddings call is one POST, and the MCP server should not have to load
 * the OpenAI and Anthropic SDKs to embed a query.
 *
 * A provider is identified by an id stored next to every vector ("ollama:bge-m3",
 * "openai:text-embedding-3-small"): `embedderFromId` rebuilds the provider of stored vectors, so
 * `codegraph search` and the tools always embed the query with the same model as the code.
 */
import { createHash } from "node:crypto";
import type { EmbedBatch, EmbedderFactory, EmbeddingProvider, EmbedPurpose } from "@codegraph/core";

export type EmbedProvider = "ollama" | "openai";
export const EMBED_PROVIDERS: readonly EmbedProvider[] = ["ollama", "openai"];

/**
 * Default model of each provider. Ollama: bge-m3 (multilingual, 8k tokens of context, runs on the
 * Ollama 0.9 of this machine; qwen3-embedding needs a newer Ollama). OpenAI: the cheapest one.
 * Which one the eval uses is decided by measurement (DECISIONES-PENDIENTES.md).
 */
export const DEFAULT_EMBED_MODELS: Record<EmbedProvider, string> = { ollama: "bge-m3", openai: "text-embedding-3-small" };

/** US$ per million input tokens (standard tier). Unknown OpenAI models are priced as the most expensive. */
export const EMBEDDING_PRICES: Record<string, number> = {
  "text-embedding-3-small": 0.02,
  "text-embedding-3-large": 0.13,
  "text-embedding-ada-002": 0.1,
};
export const EMBEDDING_PRICES_AS_OF = "2026-10-25";

/** A failure the user can fix; messages in Spanish (the CLI prints them as they are). */
export class EmbedError extends Error {
  constructor(
    readonly code: "missing-api-key" | "unreachable" | "model-not-found" | "api" | "bad-model",
    message: string,
  ) {
    super(message);
    this.name = "EmbedError";
  }
}

type Fetch = typeof fetch;

// ---- Ollama -----------------------------------------------------------------------------------

/**
 * Prefixes some models were trained with: nomic-embed-text expects "search_query: " on questions
 * and "search_document: " on documents; without them its retrieval quality drops. bge-m3 needs none.
 */
const OLLAMA_PREFIXES: Record<string, Record<EmbedPurpose, string>> = {
  "nomic-embed-text": { query: "search_query: ", document: "search_document: " },
  "mxbai-embed-large": { query: "Represent this sentence for searching relevant passages: ", document: "" },
};

export type OllamaEmbedderOptions = {
  model?: string;
  /** Default: OLLAMA_HOST or http://localhost:11434. */
  host?: string;
  /**
   * Context window. Ollama's default (2048 tokens for some models) would silently cut long chunks;
   * our chunks are ≤ ~900 tokens, 8192 leaves room and every model we use supports it.
   */
  numCtx?: number;
  fetch?: Fetch;
};

export function ollamaHost(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OLLAMA_HOST?.trim() || "http://localhost:11434";
  return (raw.startsWith("http") ? raw : `http://${raw}`).replace(/\/+$/, "");
}

export function ollamaEmbedder(options: OllamaEmbedderOptions = {}): EmbeddingProvider {
  const model = options.model ?? DEFAULT_EMBED_MODELS.ollama;
  const host = (options.host ?? ollamaHost()).replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const prefixes = OLLAMA_PREFIXES[model.replace(/:latest$/, "")] ?? { query: "", document: "" };
  return {
    id: `ollama:${model}`,
    maxBatch: 32,
    pricePerMillionTokens: 0,
    async embed(texts, purpose, signal): Promise<EmbedBatch> {
      let response: Response;
      try {
        response = await doFetch(`${host}/api/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: texts.map((t) => prefixes[purpose] + t), truncate: true, options: { num_ctx: options.numCtx ?? 8192 } }),
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new EmbedError("unreachable", `No se pudo conectar con Ollama en ${host} (¿está corriendo? \`ollama serve\`): ${err instanceof Error ? err.message : String(err)}`);
      }
      const body = (await response.json().catch(() => ({}))) as { embeddings?: number[][]; prompt_eval_count?: number; error?: string };
      if (!response.ok || !body.embeddings) {
        const detail = body.error ?? `HTTP ${response.status}`;
        if (response.status === 404 || /not found/i.test(detail)) throw new EmbedError("model-not-found", `Ollama no tiene el modelo ${model}. Corré: ollama pull ${model}`);
        throw new EmbedError("api", `Ollama falló al embeber con ${model}: ${detail}`);
      }
      return { vectors: body.embeddings.map((v) => Float32Array.from(v)), tokens: body.prompt_eval_count ?? null };
    },
  };
}

// ---- OpenAI -----------------------------------------------------------------------------------

export type OpenAIEmbedderOptions = {
  model?: string;
  apiKey: string;
  /** Shorter vectors (the text-embedding-3 models support it): a different size is a different id. */
  dimensions?: number;
  /** Default https://api.openai.com/v1 (or OPENAI_BASE_URL). */
  baseUrl?: string;
  fetch?: Fetch;
  /** Retries on 429, 5xx and network errors, with exponential backoff (1, 2, 4… s). */
  maxRetries?: number;
};

export function openaiEmbedder(options: OpenAIEmbedderOptions): EmbeddingProvider {
  const model = options.model ?? DEFAULT_EMBED_MODELS.openai;
  const baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const maxRetries = options.maxRetries ?? 4;
  return {
    id: `openai:${model}${options.dimensions ? `@${options.dimensions}` : ""}`,
    // 128 texts of ≤ ~900 tokens stays far below the API's limits (2048 inputs, 300k tokens per request).
    maxBatch: 128,
    pricePerMillionTokens: EMBEDDING_PRICES[model] ?? Math.max(...Object.values(EMBEDDING_PRICES)),
    async embed(texts, _purpose, signal): Promise<EmbedBatch> {
      const body = JSON.stringify({ model, input: texts, encoding_format: "float", ...(options.dimensions ? { dimensions: options.dimensions } : {}) });
      for (let attempt = 0; ; attempt++) {
        let response: Response | null = null;
        let networkError: unknown = null;
        try {
          response = await doFetch(`${baseUrl}/embeddings`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
            body,
            ...(signal ? { signal } : {}),
          });
        } catch (err) {
          if (signal?.aborted) throw err;
          networkError = err;
        }
        if (response?.ok) {
          const json = (await response.json()) as { data: { index: number; embedding: number[] }[]; usage?: { prompt_tokens?: number } };
          const vectors = [...json.data].sort((a, b) => a.index - b.index).map((d) => Float32Array.from(d.embedding));
          return { vectors, tokens: json.usage?.prompt_tokens ?? null };
        }
        const status = response?.status ?? 0;
        const retryable = networkError !== null || status === 429 || status >= 500;
        if (retryable && attempt < maxRetries) {
          await sleep(1000 * 2 ** attempt, signal);
          continue;
        }
        const detail = response ? await response.text().catch(() => "") : String(networkError);
        if (status === 401) throw new EmbedError("missing-api-key", "OpenAI rechazó la API key (401): revisá OPENAI_API_KEY.");
        if (status === 404) throw new EmbedError("model-not-found", `OpenAI no tiene el modelo de embeddings ${model} (404).`);
        if (status === 429) throw new EmbedError("api", `OpenAI: límite de pedidos o sin saldo (429) después de ${maxRetries} reintentos: ${detail.slice(0, 200)}`);
        throw new EmbedError("api", `OpenAI falló al embeber (${status || "red"}): ${detail.slice(0, 200)}`);
      }
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---- fake (tests) -----------------------------------------------------------------------------

/**
 * A deterministic stand-in for tests: each word (and each part of a camelCase/snake_case word)
 * adds 1 to a dimension chosen by hashing it ("the hashing trick"). Texts sharing words end up
 * close, which is enough to test ranking, fusion and caching without a model or a network.
 */
export function hashEmbedder(options: { dims?: number; id?: string } = {}): EmbeddingProvider & { calls: number; texts: number } {
  const dims = options.dims ?? 64;
  const provider = {
    id: options.id ?? `fake:hash@${dims}`,
    maxBatch: 16,
    pricePerMillionTokens: 0,
    calls: 0,
    texts: 0,
    async embed(texts: readonly string[]): Promise<EmbedBatch> {
      provider.calls++;
      provider.texts += texts.length;
      const vectors = texts.map((text) => {
        const v = new Float32Array(dims);
        const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? [];
        for (const w of words) {
          const h = createHash("md5").update(w).digest();
          v[h.readUInt32LE(0) % dims] = (v[h.readUInt32LE(0) % dims] as number) + 1;
        }
        return v;
      });
      return { vectors, tokens: texts.reduce((sum, t) => sum + Math.ceil(t.length / 4), 0) };
    },
  };
  return provider;
}

// ---- configuration ----------------------------------------------------------------------------

export type EmbedderSpec = { provider: EmbedProvider; model?: string; dimensions?: number };

/** Provider and model from CODEGRAPH_EMBED_PROVIDER / CODEGRAPH_EMBED_MODEL (default: Ollama). */
export function embedSpecFromEnv(env: NodeJS.ProcessEnv = process.env): EmbedderSpec {
  const provider = (env.CODEGRAPH_EMBED_PROVIDER?.trim() || "ollama") as EmbedProvider;
  if (!EMBED_PROVIDERS.includes(provider)) throw new EmbedError("bad-model", `CODEGRAPH_EMBED_PROVIDER="${provider}": tiene que ser ${EMBED_PROVIDERS.join(" u ")}.`);
  const model = env.CODEGRAPH_EMBED_MODEL?.trim();
  return { provider, ...(model ? { model } : {}) };
}

/** Builds a provider. Throws `EmbedError("missing-api-key")` for OpenAI without OPENAI_API_KEY. */
export function createEmbedder(spec: EmbedderSpec, env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch): EmbeddingProvider {
  if (spec.provider === "ollama") {
    return ollamaEmbedder({ ...(spec.model ? { model: spec.model } : {}), host: ollamaHost(env), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  }
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new EmbedError("missing-api-key", "Falta OPENAI_API_KEY para embeber con OpenAI (ponela en el .env de la raíz, o usá --provider ollama).");
  return openaiEmbedder({
    apiKey,
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.dimensions ? { dimensions: spec.dimensions } : {}),
    ...(env.OPENAI_BASE_URL ? { baseUrl: env.OPENAI_BASE_URL } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

/** "ollama:bge-m3" → its spec; "openai:text-embedding-3-small@512" → with dimensions; else null. */
export function parseEmbedderId(id: string): EmbedderSpec | null {
  const m = /^(ollama|openai):(.+?)(?:@(\d+))?$/.exec(id);
  if (!m) return null;
  return { provider: m[1] as EmbedProvider, model: m[2] as string, ...(m[3] ? { dimensions: Number(m[3]) } : {}) };
}

/**
 * The provider of stored vectors, or null if it cannot be used here (an OpenAI model without a key,
 * or an id this package does not know, like the tests' "fake:…").
 */
export function embedderFromId(id: string, env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch): EmbeddingProvider | null {
  const spec = parseEmbedderId(id);
  if (!spec) return null;
  try {
    return createEmbedder(spec, env, fetchImpl);
  } catch {
    return null;
  }
}

/** An `EmbedderFactory` for `createToolContext({ semantic: { embedderFor } })`. */
export function embedderFactory(env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch): EmbedderFactory {
  return (id) => embedderFromId(id, env, fetchImpl);
}
