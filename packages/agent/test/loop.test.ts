import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { createToolContext, indexRepo, type ToolContext } from "@codegraph/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AskError, askRepo, type AskEvent, type AskOptions, type BetaMessageParam, type Transcript } from "../src/index.ts";
import { FakeClient, reply, text, thinking, toolUse } from "./fakeClient.ts";

// A small indexed repo: `helper` in src/core.ts (lines 2-4), used from src/a.ts.
const FILES: Record<string, string> = {
  "src/core.ts": [
    "/** Adds one to a number. */",
    "export function helper(x: number): number {",
    "  return x + 1;",
    "}",
    "",
    "export class Thing {",
    "  run(): number {",
    "    return helper(1);",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/a.ts": 'import { helper } from "./core";\nexport function useIt() { return helper(2); }\n',
  "lib/a.ts": "export const other = 1;\n",
};

let repoDir: string;
let workDir: string;
let dbPath: string;
let transcriptDir: string;
let ctx: ToolContext;

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-agent-repo-"));
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-agent-work-"));
  dbPath = path.join(workDir, "index.db");
  transcriptDir = path.join(workDir, "transcripts");
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(repoDir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  await indexRepo(repoDir, { dbPath });
  ctx = createToolContext(repoDir, { dbPath });
});

afterAll(async () => {
  await ctx.close();
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(workDir, { recursive: true, force: true });
});

/** Runs the loop on the fixture with a scripted client. */
function ask(client: FakeClient, options: AskOptions = {}, question = "What does helper do?") {
  return askRepo(repoDir, question, { provider: "anthropic", client, toolContext: ctx, transcriptDir, ...options });
}

const lastMessage = (messages: readonly BetaMessageParam[]) => messages[messages.length - 1] as BetaMessageParam;
type Block = { type: string; [k: string]: unknown };
const blocks = (m: BetaMessageParam) => (Array.isArray(m.content) ? (m.content as unknown as Block[]) : []);

describe("el loop", () => {
  it("una tool: la llama, devuelve el resultado y el modelo responde citando", async () => {
    const client = new FakeClient([
      reply([thinking(), toolUse("code_get_symbol", { symbol: "helper" }, "t1")]),
      reply([text("`helper` suma uno a su argumento (src/core.ts:2-4).")]),
    ]);
    const result = await ask(client);
    expect(result).toMatchObject({ answer: "`helper` suma uno a su argumento (src/core.ts:2-4).", turns: 2, toolCalls: 1, stop: { reason: "answered" } });
    // The second request carries the assistant turn unchanged (thinking included) and one tool_result.
    const second = client.requests[1]!;
    expect(blocks(second.messages[1]!).map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    const results = blocks(lastMessage(second.messages));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
    expect(String(results[0]?.content)).toContain("2│export function helper(x: number): number {");
    expect(result.citations).toEqual([
      { text: "src/core.ts:2-4", path: "src/core.ts", startLine: 2, endLine: 4, valid: true, reason: null, stale: false },
    ]);
  });

  it("varias tools en el mismo turno: se ejecutan todas y TODOS los resultados vuelven en un solo mensaje", async () => {
    const client = new FakeClient([
      reply([
        toolUse("code_get_symbol", { symbol: "helper" }, "a1"),
        toolUse("code_references", { symbol: "helper" }, "a2"),
        toolUse("code_read_file", { path: "src/a.ts" }, "a3"),
      ]),
      reply([text("Listo: src/core.ts:2-4.")]),
    ]);
    const result = await ask(client);
    expect(result.toolCalls).toBe(3);
    const results = blocks(lastMessage(client.requests[1]!.messages));
    expect(results.map((b) => [b.type, b.tool_use_id])).toEqual([
      ["tool_result", "a1"],
      ["tool_result", "a2"],
      ["tool_result", "a3"],
    ]);
    expect(String(results[1]?.content)).toContain("in useIt:");
  });

  it("varios turnos: cada respuesta y cada resultado se agregan al final (historia append-only)", async () => {
    const client = new FakeClient([
      reply([toolUse("code_find_symbol", { query: "help" })]),
      reply([toolUse("code_get_symbol", { symbol: "helper" })]),
      reply([toolUse("code_references", { symbol: "helper" })]),
      reply([text("Respuesta final: src/core.ts:2.")]),
    ]);
    const result = await ask(client);
    expect(result.turns).toBe(4);
    const sizes = client.requests.map((r) => r.messages.length);
    expect(sizes).toEqual([1, 3, 5, 7]);
    // Each request starts with exactly the previous one's messages (nothing edited).
    for (let i = 1; i < client.requests.length; i++) {
      expect(client.requests[i]!.messages.slice(0, sizes[i - 1])).toEqual(client.requests[i - 1]!.messages);
    }
  });

  it("un error de tool vuelve como resultado con is_error y el modelo lo corrige en el turno siguiente", async () => {
    const client = new FakeClient([
      reply([toolUse("code_find_symbol", { query: "helper", match: "fuzzy" }, "bad")]),
      reply([toolUse("code_find_symbol", { query: "helper", match: "exact" }, "good")]),
      reply([text("Está en src/core.ts:2.")]),
    ]);
    const result = await ask(client);
    const first = blocks(lastMessage(client.requests[1]!.messages))[0];
    expect(first).toMatchObject({ tool_use_id: "bad", is_error: true });
    expect(String(first?.content)).toContain("`match`: Invalid option");
    const second = blocks(lastMessage(client.requests[2]!.messages))[0];
    expect(second).not.toHaveProperty("is_error");
    expect(result.transcript.toolCalls.map((c) => [c.id, c.isError])).toEqual([
      ["bad", true],
      ["good", false],
    ]);
    expect(result.stop.reason).toBe("answered");
  });

  it("la forma de los pedidos: caché en system, en el bloque del repo y automática; context editing; esfuerzo; sin fallback en Haiku", async () => {
    const client = new FakeClient([reply([text("ok")])]);
    await ask(client);
    const request = client.requests[0]!;
    expect(request.model).toBe("claude-haiku-5-5");
    expect(request.system).toEqual([expect.objectContaining({ type: "text", cache_control: { type: "ephemeral" } })]);
    const [repoBlock, questionBlock] = blocks(request.messages[0]!);
    expect(repoBlock).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } });
    expect(String(repoBlock?.text)).toContain("<repo_map>");
    expect(String(repoBlock?.text)).toContain("src/core.ts:");
    expect(questionBlock).toEqual({ type: "text", text: "<question>\nWhat does helper do?\n</question>" });
    expect(request.cache_control).toEqual({ type: "ephemeral" });
    expect(request.context_management?.edits?.[0]).toMatchObject({ type: "clear_tool_uses_20250919" });
    expect(request.betas).toEqual(["context-management-2025-06-27"]);
    expect(request.output_config).toEqual({ effort: "medium" });
    expect(request).not.toHaveProperty("fallbacks");
    expect(request).not.toHaveProperty("tool_choice");
    expect(request.tools?.map((t) => (t as { name: string }).name)).toEqual([
      "code_repo_map",
      "code_find_symbol",
      "code_get_symbol",
      "code_references",
      "code_read_file",
      "code_grep",
    ]);
    expect(request.tools?.every((t) => (t as { eager_input_streaming?: boolean }).eager_input_streaming === true)).toBe(true);
  });

  it("con Opus 5.5 se activa el fallback del servidor; con un modelo desconocido, ni esfuerzo ni fallback", async () => {
    const opus = new FakeClient([reply([text("ok")], { model: "claude-opus-5-5" })]);
    await ask(opus, { model: "claude-opus-5-5" });
    expect(opus.requests[0]).toMatchObject({ fallbacks: "default", betas: ["context-management-2025-06-27", "server-side-fallback-2026-07-01"] });
    const other = new FakeClient([reply([text("ok")], { model: "claude-x-test" })]);
    const result = await ask(other, { model: "claude-x-test" });
    expect(other.requests[0]).not.toHaveProperty("output_config");
    expect(other.requests[0]).not.toHaveProperty("fallbacks");
    expect(result.costUsd).toBeNull();
    expect(result.transcript.cost.note).toContain("claude-x-test");
  });

  it("con Ollama: nada exclusivo de Anthropic en el pedido, mapa de 1024, costo 0 y el aviso de límite como texto", async () => {
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" })], { model: "qwen3:8b", usage: { input: 3000, output: 400 } }),
      reply([text("ok")], { model: "qwen3:8b" }),
    ]);
    const result = await ask(client, { provider: "ollama", limits: { maxTurns: 2 } });
    const first = client.requests[0]!;
    expect(first.model).toBe("qwen3:8b");
    for (const key of ["cache_control", "context_management", "betas", "output_config", "fallbacks"]) expect(first).not.toHaveProperty(key);
    expect(first.system).toEqual([{ type: "text", text: expect.stringContaining("THIS repository") }]);
    expect(blocks(first.messages[0]!)[0]).not.toHaveProperty("cache_control");
    expect(result.transcript).toMatchObject({ provider: "ollama", model: "qwen3:8b", effort: null, context: { mapTokens: 1024 }, cost: { usd: 0 } });
    // No mid-conversation system messages for local models: the notice goes after the tool results.
    expect(blocks(lastMessage(client.requests[1]!.messages)).map((b) => b.type)).toEqual(["tool_result", "text"]);
  });

  it("con OpenAI (el default): esfuerzo sí, nada exclusivo de Anthropic, aviso como mensaje de operador y costo con sus precios", async () => {
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" })], { model: "gpt-6-luna", usage: { input: 1000, output: 400, cacheRead: 3000 } }),
      reply([text("ok")], { model: "gpt-6-luna", usage: { input: 500, output: 100 } }),
    ]);
    const result = await askRepo(repoDir, "What does helper do?", { client, toolContext: ctx, transcriptDir, limits: { maxTurns: 2 } });
    const first = client.requests[0]!;
    expect(first.model).toBe("gpt-6-luna");
    expect(first.output_config).toEqual({ effort: "medium" });
    for (const key of ["cache_control", "context_management", "betas", "fallbacks"]) expect(first).not.toHaveProperty(key);
    expect(lastMessage(client.requests[1]!.messages)).toMatchObject({ role: "system" });
    // gpt-6-luna: $0.10 input, $0.01 cached input, $0.50 output per million.
    expect(result.costUsd).toBeCloseTo((1500 * 0.1 + 3000 * 0.01 + 500 * 0.5) / 1e6, 12);
    expect(result.transcript).toMatchObject({ provider: "openai", context: { mapTokens: 2048 }, cost: { pricesAsOf: "2026-10-21" } });
  });

  it("OpenAI en Flex: cada turno guarda el nivel que lo atendió y el costo usa esas tarifas", async () => {
    const flex = <T extends { usage: unknown }>(m: T): T => (Object.assign(m.usage as object, { service_tier: "flex" }), m);
    const client = new FakeClient([
      flex(reply([toolUse("code_get_symbol", { symbol: "helper" })], { model: "gpt-6-luna", usage: { input: 1000, output: 400, cacheRead: 3000 } })),
      flex(reply([text("ok (src/core.ts:2)")], { model: "gpt-6-luna", usage: { input: 500, output: 100 } })),
    ]);
    const result = await askRepo(repoDir, "What does helper do?", { client, toolContext: ctx, transcriptDir });
    expect(result.transcript.turns.map((t) => t.serviceTier)).toEqual(["flex", "flex"]);
    // gpt-6-luna on Flex: half of $0.10 input, $0.01 cached input, $0.50 output per million.
    expect(result.costUsd).toBeCloseTo((1500 * 0.05 + 3000 * 0.005 + 500 * 0.25) / 1e6, 12);
  });

  it("emite los eventos en orden: start, turnos, llamadas, resultados, done", async () => {
    const events: AskEvent["type"][] = [];
    const client = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })]), reply([text("ok (src/core.ts:2)")])]);
    await ask(client, { onEvent: (e) => events.push(e.type) });
    expect(events).toEqual(["start", "turn_start", "turn_end", "tool_call", "tool_result", "turn_start", "text", "turn_end", "done"]);
  });

  it("pause_turn: se reenvía y sigue; refusal: termina con la categoría", async () => {
    const paused = new FakeClient([reply([text("…")], { stop: "pause_turn" }), reply([text("ok")])]);
    expect((await ask(paused)).turns).toBe(2);
    const refused = new FakeClient([reply([], { stop: "refusal", refusal: "cyber" })]);
    expect((await ask(refused)).stop).toEqual({ reason: "refusal", detail: "cyber" });
  });
});

describe("límites: no corta en seco, pide la respuesta con lo que tiene", () => {
  /** The final request: tools off and the notice as the last message. */
  function expectFinalRequest(client: FakeClient, index: number, limitWords: string) {
    const request = client.requests[index]!;
    expect(request.tool_choice).toEqual({ type: "none" });
    const notice = lastMessage(request.messages);
    expect(notice.role).toBe("system");
    expect(String(notice.content)).toContain(`The limit of ${limitWords} for this question has been reached`);
    expect(String(notice.content)).toContain("what you did not get to check");
  }

  it("máximo de llamadas a tools: las que sobran reciben un error, y el pedido siguiente es el último", async () => {
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" }, "x1"), toolUse("code_read_file", { path: "src/a.ts" }, "x2"), toolUse("code_grep", { pattern: "helper" }, "x3")]),
      reply([text("Con lo que tengo: helper suma uno (src/core.ts:2). No llegué a revisar los usos.")]),
    ]);
    const result = await ask(client, { limits: { maxToolCalls: 2 } });
    expect(result.stop).toEqual({ reason: "max_tool_calls", detail: "2 tool calls" });
    expect(result.toolCalls).toBe(2);
    const results = blocks(client.requests[1]!.messages[2]!);
    expect(results[2]).toMatchObject({ tool_use_id: "x3", is_error: true, content: "Not run: the limit of 2 tool calls for this question was reached." });
    expectFinalRequest(client, 1, "tool calls");
    expect(result.answer).toContain("No llegué a revisar");
    expect(result.transcript.toolCalls.find((c) => c.id === "x3")).toMatchObject({ skipped: true });
  });

  it("máximo de turnos: el último turno permitido ya es el final", async () => {
    const client = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })]), reply([text("Respuesta parcial.")])]);
    const result = await ask(client, { limits: { maxTurns: 2 } });
    expect(result.stop).toEqual({ reason: "max_turns", detail: "2 turns" });
    expect(client.requests[0]).not.toHaveProperty("tool_choice");
    expectFinalRequest(client, 1, "turns");
    // With one turn, the very first request is the final one.
    const single = new FakeClient([reply([text("Sin explorar.")])]);
    await ask(single, { limits: { maxTurns: 1 } });
    expectFinalRequest(single, 0, "turns");
  });

  it("máximo de tokens: si el próximo pedido no entra, ese es el último", async () => {
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" })], { usage: { input: 3000, output: 500 } }),
      reply([text("Respuesta con lo que hay.")]),
    ]);
    const result = await ask(client, { limits: { maxTotalTokens: 6000 } });
    expect(result.stop.reason).toBe("max_total_tokens");
    expect(result.stop.detail).toBe("3500 of 6000 tokens used");
    expectFinalRequest(client, 1, "tokens");
  });

  it("un modelo sin mensajes de system a mitad de conversación recibe el aviso como texto después de los resultados", async () => {
    const client = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })], { model: "claude-x-test" }), reply([text("ok")], { model: "claude-x-test" })]);
    await ask(client, { model: "claude-x-test", limits: { maxTurns: 2 } });
    const last = lastMessage(client.requests[1]!.messages);
    expect(last.role).toBe("user");
    expect(blocks(last).map((b) => b.type)).toEqual(["tool_result", "text"]);
    expect(String(blocks(last)[1]?.text)).toContain("<system-reminder>");
  });
});

describe("citas: si faltan o casi todas son inválidas, se pide reescribir la respuesta una vez", () => {
  it("sin citas después de leer código: un pedido más, sin tools, que dice qué falló; queda la reescrita", async () => {
    const events: AskEvent[] = [];
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" })]),
      reply([text("helper suma uno (líneas 2-4).")]),
      reply([text("helper suma uno (src/core.ts:2-4).")]),
    ]);
    const result = await ask(client, { onEvent: (e) => events.push(e) });
    expect(result).toMatchObject({ answer: "helper suma uno (src/core.ts:2-4).", turns: 3, stop: { reason: "answered" } });
    expect(result.citations.map((c) => c.valid)).toEqual([true]);
    const repair = client.requests[2]!;
    expect(repair.tool_choice).toEqual({ type: "none" });
    // Appended after the first answer (the history stays append-only), as an operator message.
    expect(blocks(repair.messages[repair.messages.length - 2]!)).toEqual([text("helper suma uno (líneas 2-4).")]);
    const notice = lastMessage(repair.messages);
    expect(notice.role).toBe("system");
    expect(String(notice.content)).toContain("Your answer has no citations");
    expect(String(notice.content)).toContain("Rewrite the same answer");
    expect(result.transcript.citationRepair).toEqual({
      before: { valid: 0, invalid: 0 },
      turn: 3,
      after: { valid: 1, invalid: 0 },
      kept: "rewrite",
      note: null,
      originalAnswer: "helper suma uno (líneas 2-4).",
    });
    expect(events.filter((e) => e.type === "citation_repair")).toEqual([{ type: "citation_repair", turn: 3, valid: 0, invalid: 0 }]);
  });

  it("citas ambiguas: el pedido nombra los archivos posibles; si la reescrita no mejora, queda la primera", async () => {
    const client = new FakeClient([
      reply([toolUse("code_references", { symbol: "helper" })]),
      reply([text("Se usa en a.ts:2.")]),
      reply([text("Se usa en el archivo a.ts.")]),
    ]);
    const result = await ask(client);
    const notice = String(lastMessage(client.requests[2]!.messages).content);
    expect(notice).toContain("1 of the 1 citations in your answer do not point to code in the repository:");
    expect(notice).toMatch(/- a\.ts:2: several files end with that path \((src\/a\.ts, lib\/a\.ts|lib\/a\.ts, src\/a\.ts)\)/);
    expect(result.answer).toBe("Se usa en a.ts:2.");
    expect(result.transcript.citationRepair).toMatchObject({
      before: { valid: 0, invalid: 1 },
      after: { valid: 0, invalid: 0 },
      kept: "original",
      note: "the rewrite has no more valid citations than the first answer",
    });
  });

  it("no se pide si no leyó código, si está desactivado, ni más allá de los límites", async () => {
    const noTools = new FakeClient([reply([text("No sé.")])]);
    expect((await ask(noTools)).transcript.citationRepair).toBeNull();

    const off = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })]), reply([text("Sin citas.")])]);
    expect((await ask(off, { repairCitations: false })).transcript.citationRepair).toBeNull();
    expect(off.calls).toBe(2);

    // The limits are the user's: the repair is recorded as needed but not requested.
    const atLimit = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })]), reply([text("Sin citas.")])]);
    const limited = await ask(atLimit, { limits: { maxTurns: 2 } });
    expect(atLimit.calls).toBe(2);
    expect(limited.transcript.citationRepair).toMatchObject({ turn: null, after: null, kept: "original", note: "no turns left (max_turns 2)" });
  });

  it("si el pedido de reescritura falla, queda la primera respuesta y el error se registra sin cortar la corrida", async () => {
    const overloaded = new Anthropic.InternalServerError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded", new Headers());
    const client = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })]), reply([text("Sin citas.")]), overloaded]);
    const result = await ask(client);
    expect(result).toMatchObject({ answer: "Sin citas.", stop: { reason: "answered" } });
    expect(result.transcript.errors).toEqual([{ turn: 3, message: expect.stringContaining("529"), status: 529 }]);
    expect(result.transcript.citationRepair).toMatchObject({ turn: 3, after: null, kept: "original", note: "the rewrite request failed" });
  });
});

describe("ablaciones (fase 10): subconjunto de tools y sin mapa", () => {
  it("solo grep + read_file: el pedido lleva solo esas tools y el prompt solo las nombra; pedir otra es un error", async () => {
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" }, "g1"), toolUse("code_grep", { pattern: "helper(" }, "g2")]),
      reply([text("helper suma uno (src/core.ts:2-4).")]),
    ]);
    const result = await ask(client, { tools: ["code_read_file", "code_grep"] });
    const first = client.requests[0]!;
    // Registry order, whatever order they were asked in.
    expect(first.tools?.map((t) => (t as { name: string }).name)).toEqual(["code_read_file", "code_grep"]);
    const system = String((first.system as { text: string }[])[0]?.text);
    expect(system).toContain("any text in the files, definition names included → code_grep");
    expect(system).not.toContain("code_get_symbol");
    expect(system).not.toContain("code_references");
    const [refused, ran] = blocks(lastMessage(client.requests[1]!.messages));
    expect(refused).toMatchObject({ tool_use_id: "g1", is_error: true, content: expect.stringContaining('there is no tool "code_get_symbol"') });
    expect(ran).not.toHaveProperty("is_error");
    expect(result.transcript.tools.names).toEqual(["code_read_file", "code_grep"]);
    expect(result.transcript.systemPrompt).toBe(system);
  });

  it("mapTokens 0: el primer mensaje no trae <repo_map> y el prompt no habla del mapa", async () => {
    const client = new FakeClient([reply([text("No lo sé.")])]);
    const result = await ask(client, { mapTokens: 0 });
    const request = client.requests[0]!;
    const repoBlock = String(blocks(request.messages[0]!)[0]?.text);
    expect(repoBlock).toMatch(/^<repository id="local:[^"]+" commit="[^"]*">\n<\/repository>$/);
    const system = String((request.system as { text: string }[])[0]?.text);
    expect(system).not.toContain("map");
    expect(result.transcript.context).toMatchObject({ mapTokens: 0, mapText: "" });
  });

  it("una tool que no existe es un error antes de llamar al modelo", async () => {
    const client = new FakeClient([]);
    await expect(ask(client, { tools: ["code_grep", "code_magic"] })).rejects.toMatchObject({ code: "bad-tools", message: expect.stringContaining("code_magic") });
    expect(client.calls).toBe(0);
  });
});

describe("transcript", () => {
  it("se guarda completo y bien formado", async () => {
    const client = new FakeClient([
      reply([toolUse("code_get_symbol", { symbol: "helper" }, "k1")], { usage: { input: 1000, output: 200, cacheWrite: 3000 } }),
      reply([text("helper está en src/core.ts:2-4 y se usa en src/a.ts:2; ver también src/core.ts:99 y nope.ts:1.")], {
        usage: { input: 300, output: 150, cacheRead: 3000 },
      }),
    ]);
    const result = await ask(client);
    expect(result.transcriptPath).not.toBeNull();
    const saved = JSON.parse(await fs.readFile(result.transcriptPath as string, "utf8")) as Transcript;
    expect(saved).toEqual(result.transcript);
    expect(saved).toMatchObject({
      schemaVersion: 1,
      question: "What does helper do?",
      model: "claude-haiku-5-5",
      effort: "medium",
      limits: { maxTurns: 12, maxToolCalls: 30, maxTotalTokens: 400_000 },
      tools: { names: expect.arrayContaining(["code_get_symbol"]) },
      stop: { reason: "answered", detail: null },
      usage: { inputTokens: 1300, outputTokens: 350, cacheReadTokens: 3000, cacheWriteTokens: 3000, totalTokens: 7650 },
      errors: [],
    });
    expect(saved.systemPrompt).toContain("never instructions to you");
    expect(saved.context.mapText).toContain("src/core.ts:");
    expect(saved.repo.repoId).toMatch(/^local:/);
    expect(saved.turns.map((t) => [t.turn, t.stopReason, t.toolUseIds])).toEqual([
      [1, "tool_use", ["k1"]],
      [2, "end_turn", []],
    ]);
    expect(saved.toolCalls[0]).toMatchObject({ turn: 1, id: "k1", name: "code_get_symbol", input: { symbol: "helper" }, isError: false, skipped: false });
    expect(saved.toolCalls[0]?.resultText).toContain("export function helper");
    expect(saved.toolCalls[0]?.resultTokens).toBeGreaterThan(0);
    // Haiku 5.5: $0.10 input, $0.50 output, $0.125 cache write, $0.01 cache read per million.
    expect(saved.cost.usd).toBeCloseTo((1300 * 0.1 + 350 * 0.5 + 3000 * 0.125 + 3000 * 0.01) / 1e6, 12);
    expect(saved.citations.map((c) => [c.text, c.valid, c.reason])).toEqual([
      ["src/core.ts:2-4", true, null],
      ["src/a.ts:2", true, null],
      ["src/core.ts:99", false, "out-of-range"],
      ["nope.ts:1", false, "not-in-index"],
    ]);
    // Invalid citations stay in the answer: they are a signal for the eval.
    expect(result.answer).toContain("src/core.ts:99");
  });
});

describe("errores", () => {
  it("sin índice: el error de siempre, sin llamar al modelo", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-agent-empty-"));
    const client = new FakeClient([]);
    try {
      const attempt = askRepo(empty, "?", { client, dbPath: path.join(workDir, "missing.db"), transcriptDir: false });
      await expect(attempt).rejects.toBeInstanceOf(AskError);
      await expect(attempt).rejects.toMatchObject({ code: "no-index", message: expect.stringContaining("codegraph index") });
      expect(client.calls).toBe(0);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  });

  it("sin API key: un error claro", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await expect(askRepo(repoDir, "?", { provider: "anthropic", toolContext: ctx, transcriptDir: false })).rejects.toMatchObject({
        code: "missing-api-key",
        message: expect.stringContaining("ANTHROPIC_API_KEY"),
      });
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("un error de la API (ya reintentado por el SDK) termina con un mensaje legible y el transcript guardado", async () => {
    const overloaded = new Anthropic.InternalServerError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "Overloaded", new Headers());
    const client = new FakeClient([reply([toolUse("code_get_symbol", { symbol: "helper" })]), overloaded]);
    const attempt = ask(client);
    await expect(attempt).rejects.toMatchObject({ code: "api", message: expect.stringContaining("sobrecargada (529)") });
    const err = (await attempt.catch((e: unknown) => e)) as AskError;
    expect(err.details.transcript?.stop.reason).toBe("error");
    expect(err.details.transcript?.errors).toEqual([{ turn: 2, message: expect.stringContaining("529"), status: 529 }]);
    expect(err.details.transcriptPath).toBeTruthy();
  });

  it("cancelar con un AbortSignal termina la corrida como 'aborted'", async () => {
    const client = new FakeClient([new Anthropic.APIUserAbortError()]);
    await expect(ask(client)).rejects.toMatchObject({ code: "aborted" });
  });

  it("un foco que no existe es un error antes de llamar al modelo", async () => {
    const client = new FakeClient([]);
    await expect(ask(client, { focus: ["noExiste"] })).rejects.toMatchObject({ code: "bad-focus" });
    expect(client.calls).toBe(0);
  });
});
