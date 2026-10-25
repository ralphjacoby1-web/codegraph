import { describe, expect, it } from "vitest";
import { createEmbedder, EmbedError, embedderFromId, hashEmbedder, ollamaEmbedder, openaiEmbedder, parseEmbedderId } from "../src/index.ts";

/** A fake `fetch` that records each request and answers with the next scripted response. */
function scriptedFetch(responses: (() => Response)[]) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
    const next = responses.shift();
    if (!next) throw new Error("no more scripted responses");
    return next();
  }) as typeof fetch;
  return { impl, calls };
}

const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("ollamaEmbedder", () => {
  it("manda /api/embed con truncate y num_ctx, y agrega los prefijos que pide nomic", async () => {
    const f = scriptedFetch([json(200, { embeddings: [[1, 2]], prompt_eval_count: 7 })]);
    const e = ollamaEmbedder({ model: "nomic-embed-text", host: "http://h:1", fetch: f.impl });
    const out = await e.embed(["how is stock allocated"], "query");
    expect(e.id).toBe("ollama:nomic-embed-text");
    expect(f.calls[0]?.url).toBe("http://h:1/api/embed");
    expect(f.calls[0]?.body).toMatchObject({ model: "nomic-embed-text", input: ["search_query: how is stock allocated"], truncate: true, options: { num_ctx: 8192 } });
    expect([...(out.vectors[0] as Float32Array)]).toEqual([1, 2]);
    expect(out.tokens).toBe(7);
  });

  it("modelo que falta → error con el comando para bajarlo; servidor caído → unreachable", async () => {
    const missing = scriptedFetch([json(404, { error: 'model "bge-m3" not found, try pulling it first' })]);
    await expect(ollamaEmbedder({ model: "bge-m3", host: "http://h", fetch: missing.impl }).embed(["x"], "document")).rejects.toMatchObject({ code: "model-not-found" });
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(ollamaEmbedder({ host: "http://h", fetch: down }).embed(["x"], "document")).rejects.toMatchObject({ code: "unreachable" });
  });
});

describe("openaiEmbedder", () => {
  it("ordena por index, devuelve los tokens y el id lleva las dimensiones", async () => {
    const f = scriptedFetch([json(200, { data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 12 } })]);
    const e = openaiEmbedder({ apiKey: "k", dimensions: 2, baseUrl: "http://o/v1", fetch: f.impl });
    const out = await e.embed(["a", "b"], "document");
    expect(e.id).toBe("openai:text-embedding-3-small@2");
    expect(e.pricePerMillionTokens).toBe(0.02);
    expect(f.calls[0]?.url).toBe("http://o/v1/embeddings");
    expect(f.calls[0]?.headers.authorization).toBe("Bearer k");
    expect(f.calls[0]?.body).toMatchObject({ model: "text-embedding-3-small", input: ["a", "b"], dimensions: 2 });
    expect(out.vectors.map((v) => [...v])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(out.tokens).toBe(12);
  });

  it("reintenta un 429 y un 500; un 401 es error de key sin reintentar", async () => {
    const f = scriptedFetch([json(429, {}), json(500, {}), json(200, { data: [{ index: 0, embedding: [1] }] })]);
    const e = openaiEmbedder({ apiKey: "k", fetch: f.impl, maxRetries: 2 });
    // Backoff of 1 s and 2 s: keep the test fast by checking only that it eventually succeeds.
    const out = await e.embed(["a"], "document");
    expect(f.calls).toHaveLength(3);
    expect(out.vectors).toHaveLength(1);
    const unauthorized = scriptedFetch([json(401, { error: { message: "bad key" } })]);
    await expect(openaiEmbedder({ apiKey: "bad", fetch: unauthorized.impl }).embed(["a"], "document")).rejects.toMatchObject({ code: "missing-api-key" });
    expect(unauthorized.calls).toHaveLength(1);
  }, 10_000);
});

describe("configuración", () => {
  it("parsea ids y reconstruye el proveedor de vectores guardados; sin key, null", () => {
    expect(parseEmbedderId("ollama:bge-m3")).toEqual({ provider: "ollama", model: "bge-m3" });
    expect(parseEmbedderId("openai:text-embedding-3-small@512")).toEqual({ provider: "openai", model: "text-embedding-3-small", dimensions: 512 });
    expect(parseEmbedderId("fake:hash@64")).toBeNull();
    expect(embedderFromId("openai:text-embedding-3-small", {})).toBeNull();
    expect(embedderFromId("openai:text-embedding-3-small", { OPENAI_API_KEY: "k" })?.id).toBe("openai:text-embedding-3-small");
    expect(embedderFromId("ollama:bge-m3", {})?.id).toBe("ollama:bge-m3");
    expect(() => createEmbedder({ provider: "openai" }, {})).toThrow(EmbedError);
  });

  it("hashEmbedder: textos con las mismas palabras dan el mismo vector", async () => {
    const e = hashEmbedder({ dims: 16 });
    const out = await e.embed(["sort stocks", "sortStocks"], "document");
    expect([...(out.vectors[0] as Float32Array)]).toEqual([...(out.vectors[1] as Float32Array)]);
    expect(e.texts).toBe(2);
  });
});
