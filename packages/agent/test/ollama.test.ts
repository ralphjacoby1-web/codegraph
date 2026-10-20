import { describe, expect, it } from "vitest";
import { AskError, ollamaClient, type BetaMessageParam, type ModelRequest } from "../src/index.ts";
import { fitWindow, ThinkFilter, toOllamaMessages } from "../src/ollama.ts";

/** A minimal Anthropic-shaped request. */
function request(messages: BetaMessageParam[], extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: "qwen3:8b",
    max_tokens: 1000,
    system: [{ type: "text", text: "SYSTEM" }],
    tools: [{ name: "code_get_symbol", description: "Show code", input_schema: { type: "object", properties: { symbol: { type: "string" } } } }],
    messages,
    ...extra,
  } as ModelRequest;
}

const CONVERSATION: BetaMessageParam[] = [
  { role: "user", content: [{ type: "text", text: "<repository>map</repository>" }, { type: "text", text: "<question>q</question>" }] },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "", signature: "s" },
      { type: "text", text: "Let me look." },
      { type: "tool_use", id: "t1", name: "code_get_symbol", input: { symbol: "a" } },
      { type: "tool_use", id: "t2", name: "code_grep", input: { pattern: "b" } },
    ],
  } as unknown as BetaMessageParam,
  {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "t1", content: "code of a" },
      { type: "tool_result", tool_use_id: "t2", content: "matches of b", is_error: true },
      { type: "text", text: "<system-reminder>limit</system-reminder>" },
    ],
  },
];

/** A fake `fetch` answering /api/chat with the given NDJSON chunks (split into several reads). */
function fakeFetch(chunks: object[], calls: { url: string; body: Record<string, unknown> }[] = []): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const lines = chunks.map((c) => `${JSON.stringify(c)}\n`).join("");
    // Deliver the bytes in 7-character pieces: lines and tags arrive split.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < lines.length; i += 7) controller.enqueue(new TextEncoder().encode(lines.slice(i, i + 7)));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;
}

describe("traducción Anthropic → Ollama", () => {
  it("system, texto, tool_use → tool_calls, tool_result → mensajes tool con su nombre, y el aviso después", () => {
    expect(toOllamaMessages(request(CONVERSATION))).toEqual([
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "<repository>map</repository>\n\n<question>q</question>" },
      {
        role: "assistant",
        content: "Let me look.",
        tool_calls: [
          { function: { name: "code_get_symbol", arguments: { symbol: "a" } } },
          { function: { name: "code_grep", arguments: { pattern: "b" } } },
        ],
      },
      { role: "tool", tool_name: "code_get_symbol", content: "code of a" },
      { role: "tool", tool_name: "code_grep", content: "matches of b" },
      { role: "user", content: "<system-reminder>limit</system-reminder>" },
    ]);
  });

  it("un mensaje role: system a mitad de la conversación sigue siendo system", () => {
    const out = toOllamaMessages(request([...CONVERSATION, { role: "system", content: "answer now" }]));
    expect(out.at(-1)).toEqual({ role: "system", content: "answer now" });
  });
});

describe("ollamaClient", () => {
  it("manda la ventana y las tools; el streaming llega sin <think> y las tool calls con ids", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const client = ollamaClient({
      host: "http://ollama.test:1234",
      numCtx: 4096,
      fetch: fakeFetch(
        [
          { message: { content: "<think>let me " } },
          { message: { content: "think</think>Hello " } },
          { message: { content: "world" } },
          { message: { content: "", tool_calls: [{ function: { name: "code_get_symbol", arguments: { symbol: "x" } } }] } },
          { done: true, done_reason: "stop", prompt_eval_count: 321, eval_count: 45 },
        ],
        calls,
      ),
    });
    const deltas: string[] = [];
    const message = await client.createMessage(request([{ role: "user", content: "hi" }]), { onText: (d) => deltas.push(d) });
    expect(calls[0]?.url).toBe("http://ollama.test:1234/api/chat");
    expect(calls[0]?.body).toMatchObject({ model: "qwen3:8b", stream: true, options: { num_ctx: 4096, num_predict: 1000 } });
    expect(calls[0]?.body.tools).toEqual([
      { type: "function", function: { name: "code_get_symbol", description: "Show code", parameters: { type: "object", properties: { symbol: { type: "string" } } } } },
    ]);
    expect(calls[0]?.body).not.toHaveProperty("think");
    expect(deltas.join("")).toBe("Hello world");
    expect(message.content).toEqual([
      { type: "text", text: "Hello world", citations: null },
      { type: "tool_use", id: expect.stringMatching(/^toolu_ollama_\d+$/), name: "code_get_symbol", input: { symbol: "x" } },
    ]);
    expect(message).toMatchObject({ stop_reason: "tool_use", model: "qwen3:8b", usage: { input_tokens: 321, output_tokens: 45, cache_read_input_tokens: 0 } });
  });

  it("tool_choice none (la respuesta final) no manda tools; los ids no se repiten entre respuestas; length → max_tokens", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const client = ollamaClient({
      fetch: fakeFetch([{ message: { content: "partial" } }, { done: true, done_reason: "length", prompt_eval_count: 10, eval_count: 1000 }], calls),
    });
    const final = await client.createMessage(request([{ role: "user", content: "hi" }], { tool_choice: { type: "none" } }), {});
    expect(calls[0]?.body).not.toHaveProperty("tools");
    expect(final.stop_reason).toBe("max_tokens");

    const twoCalls = ollamaClient({
      fetch: fakeFetch([{ message: { content: "", tool_calls: [{ function: { name: "a", arguments: {} } }, { function: { name: "b", arguments: {} } }] } }, { done: true }]),
    });
    const r1 = await twoCalls.createMessage(request([{ role: "user", content: "hi" }]), {});
    const r2 = await twoCalls.createMessage(request([{ role: "user", content: "hi" }]), {});
    const ids = [...r1.content, ...r2.content].map((b) => (b as { id: string }).id);
    expect(new Set(ids).size).toBe(4);
  });

  it("think solo se manda si se pide (los modelos sin razonamiento lo rechazan)", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    await ollamaClient({ think: false, fetch: fakeFetch([{ message: { content: "ok" } }, { done: true }], calls) }).createMessage(request([{ role: "user", content: "hi" }]), {});
    expect(calls[0]?.body.think).toBe(false);
  });

  it("si el pedido no entra en la ventana, recorta los resultados de tools más viejos y lo informa", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const big = "x".repeat(3000); // ~1000 tokens each
    const messages: BetaMessageParam[] = [{ role: "user", content: "q" }];
    for (let i = 1; i <= 6; i++) {
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "code_grep", input: {} }] } as unknown as BetaMessageParam);
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: big }] });
    }
    const client = ollamaClient({ numCtx: 5000, fillLimit: 1, keepToolResults: 2, fetch: fakeFetch([{ message: { content: "ok" } }, { done: true }], calls) });
    const message = await client.createMessage(request(messages), {});
    const sent = calls[0]?.body.messages as { role: string; content: string }[];
    const toolContents = sent.filter((m) => m.role === "tool").map((m) => (m.content === big ? "BIG" : "CLEARED"));
    expect(toolContents.slice(-2)).toEqual(["BIG", "BIG"]); // the most recent results are kept
    expect(toolContents.filter((c) => c === "CLEARED").length).toBeGreaterThan(0);
    const cleared = message.context_management?.applied_edits[0] as { cleared_tool_uses: number };
    expect(cleared.cleared_tool_uses).toBe(toolContents.filter((c) => c === "CLEARED").length);
    // The loop's own history was not touched.
    expect((messages[2]?.content as { content: string }[])[0]?.content).toBe(big);
  });

  it("si ni recortando entra, es un error claro (mandarlo haría que Ollama corte el principio)", () => {
    const messages = [{ role: "system" as const, content: "x".repeat(30_000) }];
    expect(() => fitWindow(messages, [], 1000, 2)).toThrow(/ya no entra en la ventana de contexto/);
  });

  it("errores legibles: Ollama apagado, modelo no instalado (y prepare los convierte en AskError)", async () => {
    const down = ollamaClient({ fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    await expect(down.createMessage(request([{ role: "user", content: "hi" }]), {})).rejects.toThrow(/no se pudo conectar con Ollama en http:\/\/localhost:11434/);
    const missing = ollamaClient({ fetch: (async () => new Response(JSON.stringify({ error: "model 'nope' not found" }), { status: 404 })) as unknown as typeof fetch });
    await expect(missing.prepare?.("nope")).rejects.toBeInstanceOf(AskError);
    await expect(missing.prepare?.("nope")).rejects.toMatchObject({ code: "provider-unavailable", message: expect.stringContaining('ollama pull nope') });
  });
});

describe("ThinkFilter", () => {
  it("saca el razonamiento aunque las etiquetas lleguen partidas entre pedazos", () => {
    const filter = new ThinkFilter();
    const pieces = ["Hi <th", "ink>secret ", "stuff</thi", "nk> there <", "b>ok"];
    const out = pieces.map((p) => filter.push(p)).join("") + filter.flush();
    expect(out).toBe("Hi  there <b>ok");
  });

  it("sin etiquetas deja pasar todo; un razonamiento sin cerrar no se muestra", () => {
    const plain = new ThinkFilter();
    expect(plain.push("a < b") + plain.flush()).toBe("a < b");
    const open = new ThinkFilter();
    expect(open.push("<think>never closed") + open.flush()).toBe("");
  });
});
