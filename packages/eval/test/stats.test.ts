import { describe, expect, it } from "vitest";
import { aggregate, bootstrapMeanDiff, classifyCase, cohenKappa, compareRuns, mean, sd, signTest, type RunMeta } from "../src/index.ts";
import { result } from "./helpers.ts";

describe("estadística básica", () => {
  it("media, desvío muestral, test de signos y kappa", () => {
    expect(mean([1, 2, 3])).toBe(2);
    expect(sd([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.138, 3);
    expect(sd([1])).toBe(0);
    // 7 better, 1 worse: P(≤1 of 8 | p = 0.5) = 9/256, two-sided 18/256.
    expect(signTest(7, 1)).toBeCloseTo(18 / 256, 10);
    expect(signTest(0, 0)).toBe(1);
    expect(cohenKappa([0, 1, 2, 2], [0, 1, 2, 2], 3)).toBe(1);
    // Ordinal: a 0-vs-2 disagreement weighs more than a 1-vs-2 one.
    const near = cohenKappa([0, 1, 2, 2, 1, 0], [0, 1, 1, 2, 1, 0], 3, { weights: "quadratic" });
    const far = cohenKappa([0, 1, 2, 2, 1, 0], [0, 1, 0, 2, 1, 0], 3, { weights: "quadratic" });
    expect(near).toBeGreaterThan(far);
    expect(Number.isNaN(cohenKappa([1, 1], [1, 1], 3))).toBe(true);
  });

  it("bootstrap: misma semilla, mismo intervalo; una diferencia clara no incluye 0 y el ruido sí", () => {
    const clear = Array.from({ length: 8 }, () => ({ a: [0, 0.5, 0], b: [1, 1, 0.5] }));
    const ci = bootstrapMeanDiff(clear, { seed: 3 });
    expect(bootstrapMeanDiff(clear, { seed: 3 })).toEqual(ci);
    expect(ci.low).toBeGreaterThan(0);
    const noise = [
      { a: [1, 0, 1], b: [0, 1, 1] },
      { a: [0.5, 1, 0], b: [1, 0, 0.5] },
      { a: [1, 1, 0], b: [1, 0, 1] },
    ];
    const n = bootstrapMeanDiff(noise, { seed: 3 });
    expect(n.low).toBeLessThan(0);
    expect(n.high).toBeGreaterThan(0);
  });
});

describe("agregación", () => {
  it("por caso: media y desvío entre repeticiones; por grupo: media de los casos; los errores aparte", () => {
    const results = [
      result("a", 1, 1, { type: "flow" }),
      result("a", 2, 0.5, { type: "flow" }),
      result("a", 3, 1, { type: "flow" }),
      result("b", 1, 0, { type: "absent" }),
      result("b", 2, null, { type: "absent", status: "error" }),
    ];
    const agg = aggregate(results);
    const a = agg.cases.find((c) => c.caseId === "a");
    expect(a).toMatchObject({ reps: 3, errors: 0, correctness: [1, 0.5, 1] });
    expect(a?.correctnessMean).toBeCloseTo(2.5 / 3, 10);
    expect(agg.cases.find((c) => c.caseId === "b")).toMatchObject({ reps: 1, errors: 1, correctnessMean: 0 });
    // Each case weighs the same: (0.833 + 0) / 2.
    expect(agg.overall.correctness).toBeCloseTo(2.5 / 6, 10);
    expect(agg.byType.flow?.correctness).toBeCloseTo(2.5 / 3, 10);
    expect(agg.errors).toBe(1);
    expect(agg.behavior.answers).toBe(4);
    expect(agg.cost.agentUsd).toBeCloseTo(0.008, 10);
    expect(agg.overall.fullyCorrect).toBeCloseTo(2 / 4, 10);
  });
});

const meta = (over: Partial<RunMeta["config"]> = {}, judgePromptHash = "j1"): RunMeta =>
  ({
    id: "x",
    createdAt: "",
    dataset: { target: "evals", cases: 3 },
    config: {
      name: "x",
      set: "dev",
      repeat: 3,
      agent: { provider: "openai", model: "gpt-5-nano", effort: "medium", mapTokens: 2048, tools: ["code_grep"], limits: { maxTurns: 12, maxToolCalls: 30, maxTotalTokens: 400_000 } },
      judge: { provider: "openai", model: "gpt-5.6-luna", effort: "low" },
      flex: false,
      concurrency: 3,
      budgetUsd: null,
      ...over,
    },
    fingerprint: {
      datasetHash: "d1",
      systemPromptHash: "s1",
      toolsHash: "t1",
      judgePromptHash,
      extractorVersion: "1",
      resolverVersion: "2",
      rankVersion: "1",
      codegraphCommit: "abc",
      codegraphDirty: false,
      repos: [],
    },
  }) as RunMeta;

describe("comparación contra el ruido", () => {
  it("un caso mejora o empeora solo si pasa el piso de 0,25 y 2 errores estándar", () => {
    expect(classifyCase([0.5, 0.5, 0.5], [1, 1, 1]).verdict).toBe("improved");
    expect(classifyCase([1, 1, 1], [0.5, 0.5, 0.5]).verdict).toBe("worse");
    // d = −0.17 < 0.25: within the noise.
    expect(classifyCase([1, 1, 0.5], [1, 0.5, 0.5]).verdict).toBe("same");
    // d = 0.33 but the repetitions vary a lot: 2·se > 0.33.
    const noisy = classifyCase([0, 1, 0], [1, 0, 1]);
    expect(noisy.delta).toBeCloseTo(1 / 3, 10);
    expect(noisy.verdict).toBe("same");
    expect(classifyCase([], [1]).verdict).toBe("missing");
  });

  it("compara corrida contra corrida: cuenta casos, intervalo global, diferencias de configuración y avisos", () => {
    const a = [
      ...[1, 2, 3].map((rep) => result("c1", rep, 0.5)),
      ...[1, 2, 3].map((rep) => result("c2", rep, 1)),
      ...[1, 2, 3].map((rep) => result("c3", rep, 0, { type: "absent" })),
    ];
    const b = [
      ...[1, 2, 3].map((rep) => result("c1", rep, 1)),
      ...[1, 2, 3].map((rep) => result("c2", rep, 1)),
      ...[1, 2, 3].map((rep) => result("c3", rep, 1, { type: "absent" })),
    ];
    const cmp = compareRuns({ meta: meta(), results: a }, { meta: meta({ agent: { ...meta().config.agent, mapTokens: 0 }, flex: true }, "j2"), results: b });
    expect(cmp.counts).toEqual({ improved: 2, worse: 0, same: 1, missing: 0 });
    expect(cmp.overall.meanA).toBeCloseTo(0.5, 10);
    expect(cmp.overall.meanB).toBeCloseTo(1, 10);
    expect(cmp.overall.mean).toBeCloseTo(0.5, 10);
    // Three cases, one unchanged: a resample can pick that one three times, so the interval touches
    // 0. With so few cases "beyond the noise" cannot be claimed, and the method says so.
    expect(cmp.overall.beyondNoise).toBe(false);
    const many = (values: number) => Array.from({ length: 8 }, (_, i) => [1, 2, 3].map((rep) => result(`m${i}`, rep, i === 0 ? 1 : values)));
    const wide = compareRuns({ meta: meta(), results: many(0.5).flat() }, { meta: meta(), results: many(1).flat() });
    expect(wide.overall.beyondNoise).toBe(true);
    expect(wide.overall.low).toBeGreaterThan(0);
    expect(cmp.cases.find((c) => c.caseId === "c1")?.transcriptsB).toEqual(["/t/c1-1.json", "/t/c1-2.json", "/t/c1-3.json"]);
    expect(cmp.differences.map((d) => d.field)).toEqual(["agent.mapTokens", "flex", "judgePromptHash"]);
    expect(cmp.warnings[0]).toContain("otro juez");
    expect(cmp.warnings[1]).toContain("Flex");
    expect(Object.keys(cmp.byType)).toEqual(["absent", "flow"]);
  });

  it("compara la eficiencia por respuesta: entrada con caché incluida, tools, errores; las respuestas con error de la API no cuentan", () => {
    const withUsage = (caseId: string, rep: number, input: number, toolCalls: number, toolErrors: number) => {
      const r = result(caseId, rep, 1);
      return { ...r, metrics: { ...r.metrics!, usage: { ...r.metrics!.usage, inputTokens: input }, behavior: { ...r.metrics!.behavior, toolCalls, toolErrors } } };
    };
    const ids = Array.from({ length: 8 }, (_, i) => `e${i}`);
    const a = ids.flatMap((id) => [1, 2, 3].map((rep) => withUsage(id, rep, 1000, 8, 0)));
    const b = [...ids.flatMap((id) => [1, 2, 3].map((rep) => withUsage(id, rep, 500, 4, 1))), result("e0", 4, null, { status: "error" })];
    const cmp = compareRuns({ meta: meta(), results: a }, { meta: meta(), results: b });
    // inputTokens + cacheReadTokens (10 in the helper) + cacheWriteTokens (0).
    expect(cmp.efficiency.inputTokens?.meanA).toBe(1010);
    expect(cmp.efficiency.inputTokens?.meanB).toBe(510);
    expect(cmp.efficiency.inputTokens?.beyondNoise).toBe(true);
    expect(cmp.efficiency.uncachedInputTokens?.meanB).toBe(500);
    expect(cmp.efficiency.toolCalls?.mean).toBe(-4);
    expect(cmp.efficiency.toolErrors?.mean).toBe(1);
    // Identical in both runs: a difference of 0, with an interval that is the single point 0.
    expect(cmp.efficiency.outputTokens).toMatchObject({ mean: 0, low: 0, high: 0, beyondNoise: false });
  });
});
