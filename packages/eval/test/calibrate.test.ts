import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agreement, calibrationKey, estimateRun, readCalibrationFile, selectForCalibration, writeCalibrationFile, type CaseResult, type EvalCase, type Verdict } from "../src/index.ts";
import { result } from "./helpers.ts";

describe("estimación de costo", () => {
  it("sin historia: perfil de tokens con los precios de la tabla; con historia: lo gastado de verdad", () => {
    const e = estimateRun({ tasks: 60, agent: { provider: "openai", model: "gpt-5-nano" }, judge: { provider: "openai", model: "gpt-5.6-luna" } });
    // Agent: 7 turns × (2,600 × 0.05 + 10,700 × 0.005 + 650 × 0.4) / 1e6.
    const agent = (7 * (2600 * 0.05 + 10700 * 0.005 + 650 * 0.4)) / 1e6;
    const judge = (2500 * 0.2 + 900 * 1.2) / 1e6;
    expect(e.perTask.agent?.mean).toBeCloseTo(agent, 12);
    expect(e.perTask.judge?.mean).toBeCloseTo(judge, 12);
    expect(e.total?.mean).toBeCloseTo(60 * (agent + judge), 10);
    expect(e.total?.high).toBeGreaterThan(e.total?.mean ?? 0);
    expect(e.assumptions.join("\n")).toContain("perfil de tokens por defecto");

    const history = [0.001, 0.002, 0.003, 0.004, 0.01].map((usd) => ({ provider: "openai" as const, model: "gpt-5-nano-2025-08-07", usd }));
    const h = estimateRun({ tasks: 10, agent: { provider: "openai", model: "gpt-5-nano" }, judge: { provider: "openai", model: "gpt-5.6-luna" }, agentHistory: history });
    expect(h.perTask.agent?.mean).toBeCloseTo(0.004, 12);
    expect(h.assumptions[0]).toContain("5 respuestas de corridas anteriores");
  });

  it("con Flex: tarifas a la mitad, y solo cuenta la historia que también corrió en Flex", () => {
    const standard = estimateRun({ tasks: 60, agent: { provider: "openai", model: "gpt-6-luna" }, judge: { provider: "openai", model: "gpt-5.6-luna" } });
    const flex = estimateRun({ tasks: 60, agent: { provider: "openai", model: "gpt-6-luna" }, judge: { provider: "openai", model: "gpt-5.6-luna" }, flex: true });
    expect(flex.total?.mean).toBeCloseTo((standard.total?.mean ?? 0) / 2, 12);
    expect(flex.assumptions[0]).toContain("gpt-6-luna en Flex");
    const history = [1, 2, 3, 4, 5].map((usd) => ({ provider: "openai" as const, model: "gpt-6-luna", usd, flex: false }));
    const ignored = estimateRun({ tasks: 1, agent: { provider: "openai", model: "gpt-6-luna" }, judge: { provider: "openai", model: "gpt-5.6-luna" }, agentHistory: history, flex: true });
    expect(ignored.assumptions[0]).toContain("perfil de tokens por defecto");
  });

  it("modelo local: 0; modelo sin precios: desconocido", () => {
    expect(estimateRun({ tasks: 5, agent: { provider: "ollama", model: "qwen3:8b" }, judge: { provider: "openai", model: "gpt-5.6-luna" } }).agent).toEqual({ mean: 0, high: 0 });
    const unknown = estimateRun({ tasks: 5, agent: { provider: "openai", model: "gpt-unknown" }, judge: { provider: "openai", model: "gpt-5.6-luna" } });
    expect(unknown.agent).toBeNull();
    expect(unknown.total).toBeNull();
  });
});

const CASES: EvalCase[] = ["flow", "absent", "locate"].flatMap((type) =>
  [1, 2, 3].map((n) => ({
    id: `${type}-${n}`,
    repo: "r",
    set: "dev",
    type: type as EvalCase["type"],
    question: `Q ${type} ${n}?`,
    tags: [],
    confidence: "high",
    expected: { locations: [], facts: [{ id: "f1", text: "Fact one." }, { id: "f2", text: "Fact two." }], forbidden: [{ id: "x", text: "Wrong claim." }] },
  })),
);

const from = (run: string, results: CaseResult[]) => results.map((result) => ({ run, result }));

describe("calibración", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-eval-calibrate-"));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("elige respuestas de todos los tipos y puntajes, un caso por vez, y no muestra lo que dijo el juez", async () => {
    const results = CASES.flatMap((c, i) => [1, 2].map((rep) => result(c.id, rep, [0, 0.5, 1][(i + rep) % 3] as number, { type: c.type })));
    const items = selectForCalibration(from("base", results), CASES, 6);
    expect(items).toHaveLength(6);
    expect(items.map((i) => i.ref)).toEqual(["r01", "r02", "r03", "r04", "r05", "r06"]);
    const scores = items.map((i) => results.find((r) => r.caseId === i.caseId && r.rep === i.rep)?.judge?.verdict?.score);
    expect([0, 1, 2].map((s) => scores.filter((x) => x === s).length)).toEqual([2, 2, 2]);
    expect(new Set(items.map((i) => i.type))).toEqual(new Set(["flow", "absent", "locate"]));
    expect(new Set(items.map((i) => i.caseId)).size).toBe(6);
    const file = path.join(dir, "calibration.yaml");
    await writeCalibrationFile(file, items);
    const text = await fs.readFile(file, "utf8");
    expect(text).toContain("# Calibración del juez");
    expect(text).not.toContain("justification");
    expect(text).not.toContain("base");
    expect(text).not.toContain("flow-1");
    // Not filled yet: every item is reported as incomplete.
    const empty = await readCalibrationFile(file);
    expect(empty.items).toHaveLength(0);
    expect(empty.problems[0]).toContain('facts.f1: "" (present | absent | contradicted)');
  });

  it("coincidencia: exacta, kappa ponderado, por hecho, desacuerdos con la justificación del juez", async () => {
    const items = selectForCalibration(from("base", CASES.map((c) => result(c.id, 1, 1, { type: c.type }))), CASES, 4);
    const file = path.join(dir, "filled.yaml");
    await writeCalibrationFile(file, items);
    const doc = YAML.parse((await fs.readFile(file, "utf8")).replace(/^#.*$/gm, "")) as { items: { grade: { facts: Record<string, string>; forbidden: Record<string, string>; score: number | null } }[] };
    const human = [2, 1, 0, 2];
    doc.items.forEach((it, i) => {
      it.grade.facts = { f1: "present", f2: human[i] === 2 ? "present" : "absent" };
      it.grade.forbidden = { x: human[i] === 0 ? "made" : "not_made" };
      it.grade.score = human[i] as number;
    });
    await fs.writeFile(file, YAML.stringify(doc));
    const read = await readCalibrationFile(file, { key: calibrationKey(items) });
    expect(read.problems).toEqual([]);
    expect(read.items.map((it) => `${it.run}/${it.caseId}#${it.rep}`)).toEqual(items.map((it) => `base/${it.caseId}#${it.rep}`));
    const judge = [2, 1, 1, 2];
    const verdicts = new Map<string, Verdict>(
      read.items.map((it, i) => [
        it.ref,
        {
          facts: [
            { id: "f1", verdict: "present", quote: "a" },
            { id: "f2", verdict: judge[i] === 2 ? "present" : "absent", quote: "" },
          ],
          forbidden: [{ id: "x", verdict: "not_made", quote: "" }],
          score: judge[i] as 0 | 1 | 2,
          justification: `judge says ${judge[i]}`,
        },
      ]),
    );
    const a = agreement(read.items, verdicts);
    expect(a).toMatchObject({ items: 4, scoreExact: 0.75, facts: 8, factExact: 1, forbidden: 4, forbiddenExact: 0.75 });
    expect(a.scoreConfusion).toEqual([
      [0, 1, 0],
      [0, 1, 0],
      [0, 0, 2],
    ]);
    expect(a.scoreKappa).toBeGreaterThan(0.5);
    expect(a.disagreements).toEqual([{ ref: read.items[2]?.ref, human: 0, judge: 1, justification: "judge says 1", factDiffs: [] }]);
    expect(a.humanRuleBreaks).toEqual([]);
  });

  it("un puntaje que la corrida no tiene se toma de otra; si nadie lo tiene, su parte va a los otros", () => {
    // The main run is all 1s and 2s (like the baseline: no 0 at all); another run has 0s.
    const main = from("base", CASES.map((c, i) => result(c.id, 1, i % 2 === 0 ? 1 : 0.5, { type: c.type })));
    const other = from("nano", CASES.map((c) => result(c.id, 2, 0, { type: c.type })));
    const items = selectForCalibration(main, CASES, 6, { extra: other });
    const runs = items.map((i) => i.run);
    expect(runs.filter((r) => r === "nano")).toHaveLength(2);
    expect(runs.filter((r) => r === "base")).toHaveLength(4);
    // Without the other run, the 0s' share goes to 1 and 2.
    expect(selectForCalibration(main, CASES, 6)).toHaveLength(6);
  });

  it("un archivo viejo sin clave: la ref es caso#rep de la corrida", async () => {
    const file = path.join(dir, "old.yaml");
    await fs.writeFile(file, YAML.stringify({ items: [{ ref: "flow-1#3", type: "flow", question: "Q", facts: [{ id: "f1", text: "F" }], forbidden: [], answer: "A", grade: { facts: { f1: "present" }, forbidden: {}, score: 2, note: "" } }] }));
    const read = await readCalibrationFile(file, { defaultRun: "base" });
    expect(read.items[0]).toMatchObject({ ref: "flow-1#3", run: "base", caseId: "flow-1", rep: 3 });
  });
});
