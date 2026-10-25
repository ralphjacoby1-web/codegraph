import type { Transcript } from "@codegraph/agent";
import { describe, expect, it } from "vitest";
import { covered, JUDGE_SYSTEM_PROMPT, judgeAnswer, judgeUserMessage, parseVerdict, ruleScore, toolLocations, type EvalCase, type ResolvedLocation } from "../src/index.ts";
import { message, scriptedClient } from "./helpers.ts";

const CASE: EvalCase = {
  id: "c1",
  repo: "r",
  set: "dev",
  type: "flow",
  question: "¿Qué pasa si indexo dos veces?",
  tags: [],
  confidence: "high",
  expected: {
    locations: [],
    facts: [
      { id: "rescans", text: "It scans again." },
      { id: "fast-path", text: "It takes the fast path." },
    ],
    forbidden: [{ id: "reparses", text: "It parses every file again." }],
  },
};

const verdict = (score: number, facts = ["present", "present"], forbidden = "not_made") =>
  JSON.stringify({
    facts: [
      { id: "rescans", verdict: facts[0], quote: "scans" },
      { id: "fast-path", verdict: facts[1], quote: "fast" },
    ],
    forbidden: [{ id: "reparses", verdict: forbidden, quote: "" }],
    score,
    justification: "ok",
  });

describe("juez: lectura del veredicto y regla del puntaje", () => {
  it("JSON con texto o bloque de código alrededor; ids faltantes o JSON roto son errores", () => {
    const ok = parseVerdict("Here:\n```json\n" + verdict(2) + "\n```", CASE);
    expect("verdict" in ok && ok.verdict.facts.map((f) => f.verdict)).toEqual(["present", "present"]);
    expect(parseVerdict("not json at all", CASE)).toEqual({ error: "no JSON object in the reply" });
    expect(parseVerdict("{ broken", CASE)).toMatchObject({ error: expect.stringContaining("no JSON object") });
    const missing = JSON.stringify({ facts: [{ id: "rescans", verdict: "present", quote: "" }], forbidden: [{ id: "reparses", verdict: "not_made" }], score: 1, justification: "" });
    expect(parseVerdict(missing, CASE)).toMatchObject({ error: expect.stringContaining("fast-path") });
    expect(parseVerdict(verdict(3), CASE)).toMatchObject({ error: expect.stringContaining("unexpected shape") });
  });

  it("la regla: 2 todos presentes; 1 alguno; 0 ninguno, alguno contradicho o una prohibida", () => {
    const v = (facts: string[], forbidden = "not_made") => ({
      facts: facts.map((verdict, i) => ({ id: `f${i}`, verdict: verdict as "present", quote: "" })),
      forbidden: [{ id: "x", verdict: forbidden as "made", quote: "" }],
    });
    expect(ruleScore(v(["present", "present"]))).toBe(2);
    expect(ruleScore(v(["present", "absent"]))).toBe(1);
    expect(ruleScore(v(["absent", "absent"]))).toBe(0);
    expect(ruleScore(v(["present", "contradicted"]))).toBe(0);
    expect(ruleScore(v(["present", "present"], "made"))).toBe(0);
  });

  it("el mensaje lleva pregunta, tipo, hechos, prohibidas y la respuesta en sus etiquetas", () => {
    const text = judgeUserMessage(CASE, "La respuesta.");
    expect(text).toContain("<question_type>flow</question_type>");
    expect(text).toContain("<key_facts>\nrescans: It scans again.\nfast-path: It takes the fast path.\n</key_facts>");
    expect(text).toContain("<forbidden_claims>\nreparses: It parses every file again.\n</forbidden_claims>");
    expect(text).toContain("<answer>\nLa respuesta.\n</answer>");
  });
});

describe("judgeAnswer", () => {
  it("un JSON inválido se reintenta una vez con el error; costo con los precios del juez; esfuerzo bajo", async () => {
    const replies = ["sorry, here it goes", verdict(1, ["present", "absent"])];
    const client = scriptedClient(() => message([{ type: "text", text: replies.shift() as string }], { model: "gpt-5.6-luna", input: 2500, output: 300 }));
    const seen: unknown[] = [];
    const spy = { createMessage: async (req: never, opts: never) => (seen.push(structuredClone(req)), client.createMessage(req, opts)) };
    const r = await judgeAnswer({ client: spy, config: { provider: "openai", model: "gpt-5.6-luna", effort: "low" }, case: CASE, answer: "It scans again." });
    expect(r).toMatchObject({ error: null, consistent: true, attempts: 2, verdict: { score: 1 } });
    // gpt-5.6-luna: $0.20 input, $1.20 output per million, twice.
    expect(r.costUsd).toBeCloseTo((2 * (2500 * 0.2 + 300 * 1.2)) / 1e6, 12);
    const first = seen[0] as { system: { text: string }[]; output_config: unknown; messages: unknown[] };
    expect(first.system[0]?.text).toBe(JUDGE_SYSTEM_PROMPT);
    expect(first.output_config).toEqual({ effort: "low" });
    const retry = seen[1] as { messages: { role: string; content: unknown }[] };
    expect(retry.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(String(retry.messages[2]?.content)).toContain("no JSON object in the reply");
  });

  it("un puntaje que no sigue la regla se marca inconsistente; dos fallos dejan la respuesta sin juzgar", async () => {
    const lenient = scriptedClient(() => message([{ type: "text", text: verdict(2, ["present", "absent"]) }]));
    const r = await judgeAnswer({ client: lenient, config: { provider: "openai", model: "gpt-5.6-luna", effort: null }, case: CASE, answer: "x" });
    expect(r).toMatchObject({ consistent: false, verdict: { score: 2 } });
    const broken = scriptedClient(() => message([{ type: "text", text: "no" }]));
    const failed = await judgeAnswer({ client: broken, config: { provider: "openai", model: "gpt-5.6-luna", effort: null }, case: CASE, answer: "x" });
    expect(failed).toMatchObject({ verdict: null, consistent: null, attempts: 2, error: expect.stringContaining("unusable after a retry") });
  });

  it("una respuesta vacía vale 0 sin llamar al modelo", async () => {
    const client = scriptedClient(() => message([]));
    const r = await judgeAnswer({ client, config: { provider: "openai", model: "gpt-5.6-luna", effort: null }, case: CASE, answer: "  " });
    expect(client.calls).toBe(0);
    expect(r).toMatchObject({ verdict: { score: 0 }, costUsd: 0, attempts: 0 });
  });
});

describe("ubicaciones vistas en los resultados de las tools", () => {
  const call = (name: string, resultText: string, extra: object = {}) => ({ turn: 1, id: name, name, input: {}, isError: false, truncated: false, skipped: false, resultText, resultTokens: 1, ms: 1, ...extra });
  const transcript = {
    toolCalls: [
      call("code_get_symbol", "src/core.ts:helper — function at src/core.ts:2-4, exported\n2│export function helper() {"),
      call("code_read_file", "src/a.ts:10-12 (the file has 40 lines):\n10│x"),
      call("code_grep", '2 matches in 2 files for "x":\nlib/r.js-339- \nlib/r.js:340 [ip]: defineGetter(req, \'ip\'\n\nsrc/b.ts:7: x'),
      call("code_references", "src/core.ts:helper — 1 uses in 1 files:\n  in format:\n    src/c.ts:3  call  return helper(n);"),
      call("code_find_symbol", "1 definitions match \"scan\" (substring):\npackages/x/list.ts:scanRepo  function, exported  L40  export async function scanRepo()"),
      call("code_read_file", "pkg/secret.ts:1-5 (the file has 5 lines):", { isError: true }),
    ],
  } as unknown as Transcript;

  it("lee path:línea de todas las tools (y el contexto de grep y las filas de find_symbol), sin las que fallaron", () => {
    const seen = toolLocations(transcript);
    const keys = seen.map((s) => `${s.path}:${s.start}-${s.end}`);
    expect(keys).toEqual(
      expect.arrayContaining(["src/core.ts:2-4", "src/a.ts:10-12", "lib/r.js:340-340", "lib/r.js:339-339", "src/b.ts:7-7", "src/c.ts:3-3", "packages/x/list.ts:40-40"]),
    );
    expect(keys.some((k) => k.startsWith("pkg/secret.ts"))).toBe(false);
    const expected: ResolvedLocation[] = [
      { label: "src/core.ts:helper", path: "src/core.ts", start: 2, end: 4 },
      { label: "lib/r.js:340-343", path: "lib/r.js", start: 340, end: 343 },
      { label: "README.md", path: "README.md", start: null, end: null },
      { label: "src/a.ts:20-30", path: "src/a.ts", start: 20, end: 30 },
    ];
    expect(covered(expected, seen)).toEqual(["src/core.ts:helper", "lib/r.js:340-343"]);
  });
});
