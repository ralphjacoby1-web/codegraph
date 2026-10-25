/**
 * The whole run against a real repository: a git fixture is checked out at its commit and indexed
 * (`prepareRepo`), then `runEval` asks every case through the real `askRepo` and the real tools,
 * with scripted model clients (no API). CODEGRAPH_HOME points to a temporary directory, so indexes,
 * checkouts and runs never touch the real ones.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_ASK_LIMITS } from "@codegraph/agent";
import { TOOLS } from "@codegraph/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkoutState,
  DatasetError,
  EvalSetupError,
  loadDataset,
  openRun,
  prepareRepo,
  prepareRun,
  readResults,
  readSummary,
  rejudgeRun,
  runEval,
  type Dataset,
  type RunConfig,
} from "../src/index.ts";
import { agentScript, gitFixture, happyJudge, message, scriptedClient } from "./helpers.ts";

let tmp: string;
let savedHome: string | undefined;
let dataset: Dataset;

const config = (over: Partial<RunConfig> = {}, agent: Partial<RunConfig["agent"]> = {}): RunConfig => ({
  name: "test",
  set: "dev",
  repeat: 2,
  agent: { provider: "openai", model: "gpt-5-nano", effort: "medium", mapTokens: 512, tools: TOOLS.map((t) => t.name), limits: DEFAULT_ASK_LIMITS, ...agent },
  judge: { provider: "openai", model: "gpt-5.6-luna", effort: "low" },
  flex: false,
  concurrency: 2,
  budgetUsd: null,
  ...over,
});

const answer = () => "helper suma uno a su argumento (src/core.ts:2-4).";

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-eval-run-"));
  savedHome = process.env.CODEGRAPH_HOME;
  process.env.CODEGRAPH_HOME = path.join(tmp, "home");
  const repo = await gitFixture(path.join(tmp, "repo"), {
    "src/core.ts": "/** Adds one. */\nexport function helper(x: number): number {\n  return x + 1;\n}\n",
    "src/a.ts": 'import { helper } from "./core";\nexport function useIt() { return helper(2); }\n',
  });
  await fs.mkdir(path.join(tmp, "evals"));
  await fs.writeFile(
    path.join(tmp, "evals", "demo.yaml"),
    `repo: { name: demo, source: ../repo, commit: ${repo.commit}, language: typescript }
cases:
  - id: demo-locate
    set: dev
    type: locate
    question: "¿Dónde se define helper?"
    confidence: high
    expected:
      locations: [{ path: src/core.ts, symbol: helper }]
      facts: [{ id: where, text: helper is defined in src/core.ts. }]
  - id: demo-usages
    set: dev
    type: usages
    question: "¿Quién usa helper?"
    confidence: high
    expected:
      locations: [{ path: src/a.ts, lines: 2 }]
      facts: [{ id: who, text: useIt in src/a.ts calls helper. }]
  - id: demo-absent
    set: holdout
    type: absent
    question: "¿Dónde está la autenticación?"
    confidence: high
    expected:
      facts: [{ id: none, text: There is no authentication. }]
`,
  );
  dataset = await loadDataset(path.join(tmp, "evals"));
  await prepareRepo(dataset.repos[0] as Dataset["repos"][number]);
}, 60_000);

afterAll(async () => {
  if (savedHome === undefined) delete process.env.CODEGRAPH_HOME;
  else process.env.CODEGRAPH_HOME = savedHome;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
});

describe("eval prepare", () => {
  it("clona en el commit fijado e indexa; preparar de nuevo no vuelve a clonar", async () => {
    const repo = dataset.repos[0] as Dataset["repos"][number];
    expect(await checkoutState(repo)).toMatchObject({ ready: true, problem: null });
    const again = await prepareRepo(repo);
    expect(again.cloned).toBe(false);
    expect(again.index.run.upToDate).toBe(true);
  }, 30_000);
});

describe("eval run", () => {
  it("corre casos × repeticiones con askRepo y el juez, y guarda resultado, transcript y resumen", async () => {
    const agent = agentScript({ name: "code_get_symbol", input: { symbol: "helper" } }, answer);
    const judge = happyJudge();
    const events: string[] = [];
    const { run, state, results } = await runEval({ dataset, config: config(), agentClient: agent, judgeClient: judge, onEvent: (e) => events.push(e.type) });
    expect(state).toMatchObject({ state: "complete", done: 4, total: 4 });
    expect(results).toHaveLength(4);
    expect(agent.calls).toBe(8); // 4 answers × (tool call + answer)
    expect(judge.calls).toBe(4);
    const locate = results.find((r) => r.caseId === "demo-locate" && r.rep === 1);
    expect(locate?.metrics).toMatchObject({
      correctness: 1,
      locations: { total: 1, touched: ["src/core.ts:helper"], cited: ["src/core.ts:helper"], touchedRecall: 1, citedRecall: 1 },
      citations: { valid: 1, invalid: 0 },
      behavior: { toolCalls: 1, noToolAnswer: false, stopReason: "answered" },
    });
    // gpt-5-nano: 2 requests of 1000 in / 200 out; gpt-5.6-luna judge: 2500 in / 300 out.
    expect(locate?.metrics?.cost.agentUsd).toBeCloseTo((2 * (1000 * 0.05 + 200 * 0.4)) / 1e6, 12);
    expect(locate?.metrics?.cost.judgeUsd).toBeCloseTo((2500 * 0.2 + 300 * 1.2) / 1e6, 12);
    const usages = results.find((r) => r.caseId === "demo-usages");
    expect(usages?.metrics?.locations).toMatchObject({ touched: [], touchedRecall: 0 });
    expect(await fs.stat(locate?.transcriptPath as string)).toBeTruthy();
    expect(path.dirname(locate?.transcriptPath as string)).toBe(path.join(run.dir, "transcripts"));
    const summary = await readSummary(run);
    expect(summary?.state.state).toBe("complete");
    expect(summary?.aggregate).toMatchObject({ overall: { cases: 2, answers: 4 } });
    expect(run.meta.fingerprint).toMatchObject({ datasetHash: dataset.hash, judgePromptHash: expect.any(String), repos: [{ name: "demo" }] });
    expect(events[0]).toBe("start");
    expect(events.at(-1)).toBe("done");
    expect((await openRun(run.id)).meta.id).toBe(run.id);
  }, 60_000);

  it("el tope de presupuesto frena antes de pasarse, guarda lo hecho, y la corrida se retoma sin repetirlo", async () => {
    const agent = agentScript({ name: "code_get_symbol", input: { symbol: "helper" } }, answer);
    // Each task costs ~US$0.0011; reserving 0.01 per task, a 0.012 budget lets 2 tasks start.
    const first = await runEval({ dataset, config: config({ budgetUsd: 0.012, concurrency: 1, name: "budget" }), estimatePerTaskUsd: 0.01, agentClient: agent, judgeClient: happyJudge() });
    expect(first.state).toMatchObject({ state: "stopped-budget", done: 2, total: 4 });
    expect(first.state.spentUsd).toBeLessThanOrEqual(0.012);

    const resumedAgent = agentScript({ name: "code_get_symbol", input: { symbol: "helper" } }, answer);
    const resumed = await runEval({ dataset, config: config({ budgetUsd: null, concurrency: 1, name: "budget" }), resume: first.run, agentClient: resumedAgent, judgeClient: happyJudge() });
    expect(resumed.state).toMatchObject({ state: "complete", done: 4 });
    expect(resumedAgent.calls).toBe(4); // only the 2 missing answers
    expect(await readResults(first.run)).toHaveLength(4);

    // A different configuration cannot continue that run.
    await expect(runEval({ dataset, config: config({}, { mapTokens: 0 }), resume: first.run, agentClient: resumedAgent, judgeClient: happyJudge() })).rejects.toBeInstanceOf(EvalSetupError);
  }, 60_000);

  it("rejudge: califica de nuevo las respuestas guardadas contra el dataset corregido, sin volver a llamar al agente", async () => {
    const agent = agentScript({ name: "code_get_symbol", input: { symbol: "helper" } }, answer);
    const { run } = await runEval({ dataset, config: config({ name: "rejudge", repeat: 1 }), agentClient: agent, judgeClient: happyJudge() });
    const callsBefore = agent.calls;
    // The dataset after a review: one fact rewritten (new hash).
    const fixed: Dataset = {
      ...dataset,
      hash: "fixed-hash",
      cases: dataset.cases.map((c) => (c.id === "demo-locate" ? { ...c, expected: { ...c.expected, facts: [{ id: "where", text: "helper lives in src/core.ts." }] } } : c)),
    };
    const strict = scriptedClient(() =>
      message([{ type: "text", text: JSON.stringify({ facts: [{ id: "where", verdict: "absent", quote: "" }], forbidden: [], score: 0, justification: "no" }), citations: null }], { model: "gpt-5.6-luna" }),
    );
    const out = await rejudgeRun({ run, dataset: fixed, judgeClient: strict, concurrency: 1 });
    expect(agent.calls).toBe(callsBefore);
    const locate = out.results.find((r) => r.caseId === "demo-locate");
    expect(locate?.metrics).toMatchObject({ correctness: 0, locations: { touchedRecall: 1 } });
    const reopened = await openRun(run.id);
    expect(reopened.meta.fingerprint.datasetHash).toBe("fixed-hash");
    expect((reopened.meta as { rejudged?: { previousDatasetHash: string }[] }).rejudged?.[0]?.previousDatasetHash).toBe(dataset.hash);
  }, 60_000);

  it("antes de gastar: repos sin preparar y ubicaciones que no existen en el commit son errores claros", async () => {
    const broken: Dataset = {
      ...dataset,
      cases: dataset.cases.map((c) => (c.id === "demo-locate" ? { ...c, expected: { ...c.expected, locations: [{ path: "src/core.ts", symbol: "helpr" }, { path: "src/a.ts", lines: { start: 1, end: 99 } }] } } : c)),
    };
    const err = (await prepareRun(broken, config()).catch((e: unknown) => e)) as DatasetError;
    expect(err).toBeInstanceOf(DatasetError);
    expect(err.issues.join("\n")).toContain('demo-locate › expected.locations › src/core.ts: el símbolo "helpr" no existe');
    expect(err.issues.join("\n")).toContain("las líneas 1-99 no existen (el archivo tiene 2)");

    const elsewhere: Dataset = { ...dataset, repos: dataset.repos.map((r) => ({ ...r, name: "other" })), cases: dataset.cases.map((c) => ({ ...c, repo: "other" })) };
    await expect(prepareRun(elsewhere, config())).rejects.toThrow(/Faltan repos por preparar[\s\S]*other[\s\S]*no está clonado[\s\S]*eval prepare/);
  }, 30_000);
});
