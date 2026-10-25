import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { AskError, openaiClient, ProviderError, type BetaMessageParam, type ModelRequest } from "../src/index.ts";
import { fromResponse, toResponsesParams } from "../src/openai.ts";

type Params = Parameters<typeof toResponsesParams>[0];

/** A minimal Anthropic-shaped request. */
function request(messages: BetaMessageParam[], extra: Partial<ModelRequest> = {}): Params {
  return {
    model: "gpt-6-luna",
    max_tokens: 1000,
    system: [{ type: "text", text: "SYSTEM" }],
    tools: [{ name: "code_get_symbol", description: "Show code", input_schema: { type: "object", properties: { symbol: { type: "string" } } } }],
    messages,
    ...extra,
  } as Params;
}

/** A Responses API response with the given output items. */
function response(output: unknown[], extra: Record<string, unknown> = {}): OpenAI.Responses.Response {
  return {
    id: "resp_1",
    model: "gpt-6-luna",
    status: "completed",
    incomplete_details: null,
    output,
    usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 1000 }, output_tokens: 300, output_tokens_details: { reasoning_tokens: 200 }, total_tokens: 1500 },
    ...extra,
  } as unknown as OpenAI.Responses.Response;
}

const REASONING = { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "Need the code." }], encrypted_content: "ENCRYPTED" };

describe("respuesta de OpenAI → formato del loop", () => {
  it("razonamiento → thinking (con el ítem original guardado), texto, function_call → tool_use; uso con la caché aparte", () => {
    const message = fromResponse(
      response([
        REASONING,
        { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Let me look.", annotations: [] }] },
        { type: "function_call", id: "fc_1", call_id: "call_A", name: "code_get_symbol", arguments: '{"symbol":"helper"}' },
        { type: "function_call", id: "fc_2", call_id: "call_B", name: "code_grep", arguments: "{not json" },
      ]),
    );
    expect(message.content).toEqual([
      { type: "thinking", thinking: "Need the code.", signature: `openai-reasoning:${JSON.stringify(REASONING)}` },
      { type: "text", text: "Let me look.", citations: null },
      { type: "tool_use", id: "call_A", name: "code_get_symbol", input: { symbol: "helper" } },
      // Unparseable arguments still reach runTool, which answers with an actionable error.
      { type: "tool_use", id: "call_B", name: "code_grep", input: { _unparseable_arguments: "{not json" } },
    ]);
    expect(message).toMatchObject({
      stop_reason: "tool_use",
      model: "gpt-6-luna",
      usage: { input_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 300 },
    });
  });

  it("incompleta por max_output_tokens → max_tokens; filtrada por contenido → refusal", () => {
    const text = { type: "message", id: "m", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: "partial", annotations: [] }] };
    expect(fromResponse(response([text], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })).stop_reason).toBe("max_tokens");
    expect(fromResponse(response([], { status: "incomplete", incomplete_details: { reason: "content_filter" } })).stop_reason).toBe("refusal");
    expect(fromResponse(response([text])).stop_reason).toBe("end_turn");
  });
});

describe("formato del loop → pedido a OpenAI", () => {
  const assistantTurn = fromResponse(
    response([REASONING, { type: "function_call", id: "fc_1", call_id: "call_A", name: "code_get_symbol", arguments: '{"symbol":"helper"}' }]),
  );
  const conversation: BetaMessageParam[] = [
    { role: "user", content: [{ type: "text", text: "<repository>map</repository>" }, { type: "text", text: "<question>q</question>" }] },
    { role: "assistant", content: assistantTurn.content as unknown as BetaMessageParam["content"] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_A", content: "code of helper" }] },
    { role: "system", content: "Limit reached: answer now." },
  ];

  it("instructions, mensajes, el razonamiento original de vuelta, function_call y su resultado, developer para el aviso", () => {
    const params = toResponsesParams(request(conversation, { output_config: { effort: "low" }, tool_choice: { type: "none" } }));
    expect(params).toMatchObject({
      model: "gpt-6-luna",
      instructions: "SYSTEM",
      store: false,
      tool_choice: "none",
      max_output_tokens: 1000,
      reasoning: { effort: "low" },
      include: ["reasoning.encrypted_content"],
    });
    expect(params.input).toEqual([
      { role: "user", content: "<repository>map</repository>\n\n<question>q</question>" },
      REASONING, // passed back unchanged, encrypted content included
      { type: "function_call", call_id: "call_A", name: "code_get_symbol", arguments: '{"symbol":"helper"}' },
      { type: "function_call_output", call_id: "call_A", output: "code of helper" },
      { role: "developer", content: "Limit reached: answer now." },
    ]);
    expect(params.tools).toEqual([
      { type: "function", name: "code_get_symbol", description: "Show code", parameters: { type: "object", properties: { symbol: { type: "string" } } }, strict: false },
    ]);
  });

  it("la clave de caché es la misma para dos preguntas sobre el mismo snapshot, y otra para otro repo", () => {
    const ask = (repo: string, question: string) =>
      toResponsesParams(request([{ role: "user", content: [{ type: "text", text: repo }, { type: "text", text: question }] }])).prompt_cache_key;
    expect(ask("<repository A>", "q1")).toBe(ask("<repository A>", "q2"));
    expect(ask("<repository A>", "q1")).not.toBe(ask("<repository B>", "q1"));
  });
});

describe("openaiClient", () => {
  it("manda el pedido traducido y reporta el texto en vivo", async () => {
    const sent: unknown[] = [];
    const client = openaiClient({
      send: async (params, { onTextDelta }) => {
        sent.push(params);
        onTextDelta?.("Hel");
        onTextDelta?.("lo");
        return response([{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [] }] }]);
      },
    });
    const deltas: string[] = [];
    const message = await client.createMessage(request([{ role: "user", content: "hi" }]) as ModelRequest, { onText: (d) => deltas.push(d) });
    expect(deltas.join("")).toBe("Hello");
    expect(message.content).toEqual([{ type: "text", text: "Hello", citations: null }]);
    expect(sent[0]).toMatchObject({ model: "gpt-6-luna", input: [{ role: "user", content: "hi" }] });
  });

  it("con Flex: el pedido lleva service_tier flex y el nivel que contestó queda en el uso", async () => {
    const sent: { service_tier?: string }[] = [];
    const client = openaiClient({
      serviceTier: "flex",
      send: async (params) => {
        sent.push(params as { service_tier?: string });
        return response([{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], { service_tier: "flex" });
      },
    });
    const message = await client.createMessage(request([{ role: "user", content: "hi" }]) as ModelRequest, {});
    expect(sent[0]?.service_tier).toBe("flex");
    expect((message.usage as { service_tier?: string }).service_tier).toBe("flex");
    const standard = openaiClient({ send: async (params) => (sent.push(params as { service_tier?: string }), response([])) });
    await standard.createMessage(request([{ role: "user", content: "hi" }]) as ModelRequest, {});
    expect(sent[1]).not.toHaveProperty("service_tier");
    // Without capacity Flex answers 429 (not charged): the message says so.
    const busy = openaiClient({ serviceTier: "flex", flexBackoffMs: [], flexFallback: false, send: async () => Promise.reject(new OpenAI.RateLimitError(429, { message: "busy" }, "busy", new Headers())) });
    await expect(busy.createMessage(request([{ role: "user", content: "hi" }]) as ModelRequest, {})).rejects.toThrow(/Flex no tuvo capacidad/);
  });

  it("Flex sin capacidad (error a mitad del stream, sin status): reintenta y, si sigue, ese pedido va en estándar", async () => {
    const unavailable = () => new OpenAI.APIError(undefined, undefined, "Flex processing is temporarily unavailable. Please try again later or use standard processing.", undefined);
    const ok = (tier: string) => response([{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], { service_tier: tier });
    const req = request([{ role: "user", content: "hi" }]) as ModelRequest;

    // Two failures, then Flex has capacity: three sends, all on Flex.
    const tiers: (string | undefined)[] = [];
    let failures = 2;
    const recovers = openaiClient({
      serviceTier: "flex",
      flexBackoffMs: [0, 0, 0],
      send: async (params) => {
        tiers.push((params as { service_tier?: string }).service_tier);
        if (failures-- > 0) throw unavailable();
        return ok("flex");
      },
    });
    expect((await recovers.createMessage(req, {})).usage).toMatchObject({ service_tier: "flex" });
    expect(tiers).toEqual(["flex", "flex", "flex"]);

    // Never any capacity: after the retries, this one request goes without service_tier (standard).
    const sent: (string | undefined)[] = [];
    const fallsBack = openaiClient({
      serviceTier: "flex",
      flexBackoffMs: [0, 0],
      send: async (params) => {
        sent.push((params as { service_tier?: string }).service_tier);
        if ((params as { service_tier?: string }).service_tier === "flex") throw unavailable();
        return ok("default");
      },
    });
    expect((await fallsBack.createMessage(req, {})).usage).toMatchObject({ service_tier: "default" });
    expect(sent).toEqual(["flex", "flex", "flex", undefined]);

    // Without the fallback the error reaches the caller, readable.
    const strict = openaiClient({ serviceTier: "flex", flexBackoffMs: [0], flexFallback: false, send: async () => Promise.reject(unavailable()) });
    await expect(strict.createMessage(req, {})).rejects.toThrow(/Flex processing is temporarily unavailable/);
  });

  it("errores de la API legibles; cancelar se reconoce como cancelación", async () => {
    const failWith = (err: Error) => openaiClient({ send: async () => Promise.reject(err) });
    const req = request([{ role: "user", content: "hi" }]) as ModelRequest;
    const unauthorized = new OpenAI.AuthenticationError(401, { message: "bad key" }, "bad key", new Headers());
    await expect(failWith(unauthorized).createMessage(req, {})).rejects.toBeInstanceOf(ProviderError);
    await expect(failWith(unauthorized).createMessage(req, {})).rejects.toThrow("la API key de OpenAI no es válida (401)");
    const noCredit = new OpenAI.RateLimitError(429, { message: "quota" }, "quota", new Headers());
    await expect(failWith(noCredit).createMessage(req, {})).rejects.toThrow(/revisá que tenga saldo/);
    const missing = new OpenAI.NotFoundError(404, { message: "no model" }, "no model", new Headers());
    await expect(failWith(missing).createMessage(req, {})).rejects.toThrow('el modelo "gpt-6-luna" no existe');
    await expect(failWith(new OpenAI.APIUserAbortError()).createMessage(req, {})).rejects.toMatchObject({ name: "AbortError" });
  });

  it("sin OPENAI_API_KEY: un error claro que dice dónde ponerla", () => {
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(() => openaiClient()).toThrow(AskError);
      expect(() => openaiClient()).toThrow(/OPENAI_API_KEY=… en el archivo \.env/);
    } finally {
      if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
    }
  });
});
