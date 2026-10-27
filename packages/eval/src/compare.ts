/**
 * Comparing two runs (A = before, B = after) without mistaking noise for a change.
 *
 * Per case, with d = mean(B) − mean(A) of a metric over its repetitions:
 *   se = s_p · √(1/n_A + 1/n_B)     s_p: the repetitions' standard deviation, pooled over A and B
 *   improved  if d ≥  max(MIN_DELTA, 2·se)
 *   worse     if d ≤ −max(MIN_DELTA, 2·se)
 *   same      otherwise
 * MIN_DELTA (0.25 = half a judge point on average) is needed because with 3 repetitions the three
 * often agree, the deviation comes out 0, and without a floor any difference would count.
 *
 * Overall: the mean of d over the cases, with a 95% interval by hierarchical bootstrap (cases and,
 * inside each, repetitions are resampled; seeded, so the same data gives the same interval). The
 * difference is "beyond the noise" only if the interval does not contain 0. A sign test on
 * improved vs worse cases goes alongside. Per question type the same, warning when there are few cases.
 *
 * Efficiency (tokens, tool calls, tool errors, cost, time) gets the same interval over the raw
 * per-answer values: a change can leave correctness where it was and still cost half as much.
 */
import { bootstrapMeanDiff, mean, sd, signTest } from "./stats.ts";
import type { CaseResult, RunMeta } from "./runStore.ts";

export const MIN_DELTA = 0.25;

export type MetricName = "correctness" | "factRecall" | "touchedRecall" | "citedRecall";

export type CaseComparison = {
  caseId: string;
  type: string;
  repo: string;
  a: number[];
  b: number[];
  delta: number | null;
  threshold: number | null;
  verdict: "improved" | "worse" | "same" | "missing";
  transcriptsA: (string | null)[];
  transcriptsB: (string | null)[];
};

/**
 * Per-answer efficiency measures. `inputTokens` counts everything the model read (uncached + cache
 * reads + cache writes): what grows with longer tool results and more turns, whatever the cache saves.
 * `uncachedInputTokens` is the part that did not come from the cache, which is what drives the cost
 * (a cached token costs a tenth): fewer tokens in total can still cost the same if fewer are cached.
 */
export type EfficiencyMetric = "inputTokens" | "uncachedInputTokens" | "outputTokens" | "toolCalls" | "toolErrors" | "agentUsd" | "agentMs";

export const EFFICIENCY_METRICS: readonly EfficiencyMetric[] = ["inputTokens", "uncachedInputTokens", "outputTokens", "toolCalls", "toolErrors", "agentUsd", "agentMs"];

export type DeltaInterval = { mean: number; low: number; high: number; beyondNoise: boolean; cases: number };

export type RunComparison = {
  metric: MetricName;
  cases: CaseComparison[];
  counts: { improved: number; worse: number; same: number; missing: number };
  overall: DeltaInterval & { meanA: number | null; meanB: number | null; signP: number };
  byType: Record<string, DeltaInterval>;
  secondary: Record<Exclude<MetricName, "correctness">, DeltaInterval | null>;
  /** Mean per answer in A and in B, and the interval of the difference (null: no data in one run). */
  efficiency: Record<EfficiencyMetric, (DeltaInterval & { meanA: number; meanB: number }) | null>;
  /** The configuration fields that differ (what the comparison is about). */
  differences: { field: string; a: string; b: string }[];
  /** Reasons the comparison may not mean what it seems (different judge, dataset…). */
  warnings: string[];
};

type RunData = { meta: RunMeta; results: readonly CaseResult[] };

/** The metric's value in one result (null: not applicable or not measured). */
export function metricValue(r: CaseResult, metric: MetricName): number | null {
  if (r.status !== "ok" || !r.metrics) return null;
  switch (metric) {
    case "correctness":
      return r.metrics.correctness;
    case "factRecall":
      return r.metrics.judge?.factRecall ?? null;
    case "touchedRecall":
      return r.metrics.locations.touchedRecall;
    case "citedRecall":
      return r.metrics.locations.citedRecall;
  }
}

/** An efficiency measure of one answer (null: the answer failed with an API error, or its cost is unknown). */
export function efficiencyValue(r: CaseResult, metric: EfficiencyMetric): number | null {
  if (r.status !== "ok" || !r.metrics) return null;
  const m = r.metrics;
  switch (metric) {
    case "inputTokens":
      return m.usage.inputTokens + m.usage.cacheReadTokens + m.usage.cacheWriteTokens;
    case "uncachedInputTokens":
      return m.usage.inputTokens + m.usage.cacheWriteTokens;
    case "outputTokens":
      return m.usage.outputTokens;
    case "toolCalls":
      return m.behavior.toolCalls;
    case "toolErrors":
      return m.behavior.toolErrors;
    case "agentUsd":
      return m.cost.agentUsd;
    case "agentMs":
      return m.time.agentMs;
  }
}

function valuesOf(results: readonly CaseResult[], caseId: string, metric: MetricName): { values: number[]; transcripts: (string | null)[] } {
  const rs = results.filter((r) => r.caseId === caseId).sort((x, y) => x.rep - y.rep);
  return {
    values: rs.map((r) => metricValue(r, metric)).filter((v): v is number => v !== null),
    transcripts: rs.map((r) => r.transcriptPath),
  };
}

/** Classifies one case (see the module comment). */
export function classifyCase(a: readonly number[], b: readonly number[], minDelta = MIN_DELTA): { delta: number | null; threshold: number | null; verdict: CaseComparison["verdict"] } {
  if (a.length === 0 || b.length === 0) return { delta: null, threshold: null, verdict: "missing" };
  const delta = mean(b) - mean(a);
  const dfA = a.length - 1;
  const dfB = b.length - 1;
  const pooled = dfA + dfB > 0 ? Math.sqrt((dfA * sd(a) ** 2 + dfB * sd(b) ** 2) / (dfA + dfB)) : 0;
  const se = pooled * Math.sqrt(1 / a.length + 1 / b.length);
  const threshold = Math.max(minDelta, 2 * se);
  // A tiny epsilon so 0.25 computed as 0.2499999… still counts.
  const verdict = delta >= threshold - 1e-9 ? "improved" : delta <= -threshold + 1e-9 ? "worse" : "same";
  return { delta, threshold, verdict };
}

function interval(pairs: { a: number[]; b: number[] }[], seed: number): DeltaInterval {
  const usable = pairs.filter((p) => p.a.length > 0 && p.b.length > 0);
  const ci = bootstrapMeanDiff(usable, { seed });
  return { ...ci, beyondNoise: usable.length > 0 && (ci.low > 0 || ci.high < 0), cases: usable.length };
}

export function compareRuns(a: RunData, b: RunData, options: { metric?: MetricName; seed?: number; minDelta?: number } = {}): RunComparison {
  const metric = options.metric ?? "correctness";
  const seed = options.seed ?? 1;
  const ids = [...new Set([...a.results, ...b.results].map((r) => r.caseId))].sort();
  const info = new Map([...a.results, ...b.results].map((r) => [r.caseId, { type: r.type, repo: r.repo }]));

  const cases: CaseComparison[] = ids.map((caseId) => {
    const va = valuesOf(a.results, caseId, metric);
    const vb = valuesOf(b.results, caseId, metric);
    const meta = info.get(caseId) as { type: string; repo: string };
    return { caseId, ...meta, a: va.values, b: vb.values, ...classifyCase(va.values, vb.values, options.minDelta), transcriptsA: va.transcripts, transcriptsB: vb.transcripts };
  });
  const count = (v: CaseComparison["verdict"]) => cases.filter((c) => c.verdict === v).length;
  const counts = { improved: count("improved"), worse: count("worse"), same: count("same"), missing: count("missing") };
  const paired = cases.filter((c) => c.verdict !== "missing");

  const overall = interval(paired, seed);
  const byType: Record<string, DeltaInterval> = {};
  for (const type of [...new Set(paired.map((c) => c.type))].sort()) byType[type] = interval(paired.filter((c) => c.type === type), seed);

  const secondary = {} as RunComparison["secondary"];
  for (const m of ["factRecall", "touchedRecall", "citedRecall"] as const) {
    const pairs = ids.map((id) => ({ a: valuesOf(a.results, id, m).values, b: valuesOf(b.results, id, m).values }));
    secondary[m] = pairs.some((p) => p.a.length > 0 && p.b.length > 0) ? interval(pairs, seed) : null;
  }

  const efficiency = {} as RunComparison["efficiency"];
  for (const m of EFFICIENCY_METRICS) {
    const of = (results: readonly CaseResult[], id: string) =>
      results
        .filter((r) => r.caseId === id)
        .map((r) => efficiencyValue(r, m))
        .filter((v): v is number => v !== null);
    const pairs = ids.map((id) => ({ a: of(a.results, id), b: of(b.results, id) })).filter((p) => p.a.length > 0 && p.b.length > 0);
    efficiency[m] = pairs.length > 0 ? { ...interval(pairs, seed), meanA: mean(pairs.map((p) => mean(p.a))), meanB: mean(pairs.map((p) => mean(p.b))) } : null;
  }

  return {
    metric,
    cases,
    counts,
    overall: {
      ...overall,
      meanA: paired.length ? mean(paired.map((c) => mean(c.a))) : null,
      meanB: paired.length ? mean(paired.map((c) => mean(c.b))) : null,
      signP: signTest(counts.improved, counts.worse),
    },
    byType,
    secondary,
    efficiency,
    differences: configDifferences(a.meta, b.meta),
    warnings: comparisonWarnings(a, b, counts.missing),
  };
}

/** The fields of the configuration and fingerprint that differ between the two runs. */
export function configDifferences(a: RunMeta, b: RunMeta): { field: string; a: string; b: string }[] {
  const fields: [string, (m: RunMeta) => unknown][] = [
    ["agent.provider", (m) => m.config.agent.provider],
    ["agent.model", (m) => m.config.agent.model],
    ["agent.effort", (m) => m.config.agent.effort],
    ["agent.mapTokens", (m) => m.config.agent.mapTokens],
    ["agent.tools", (m) => m.config.agent.tools.join(",")],
    ["agent.limits", (m) => JSON.stringify(m.config.agent.limits)],
    ["systemPromptHash", (m) => m.fingerprint.systemPromptHash],
    ["toolsHash", (m) => m.fingerprint.toolsHash],
    ["judge.model", (m) => m.config.judge.model],
    ["flex", (m) => m.config.flex],
    ["judgePromptHash", (m) => m.fingerprint.judgePromptHash],
    ["set", (m) => m.config.set],
    ["repeat", (m) => m.config.repeat],
    ["datasetHash", (m) => m.fingerprint.datasetHash],
    ["versions", (m) => `${m.fingerprint.extractorVersion}/${m.fingerprint.resolverVersion}/${m.fingerprint.rankVersion}`],
    ["agent.semantic", (m) => (m.config.agent.semantic ? `${m.config.agent.semantic.mode} ${m.config.agent.semantic.model}` : "—")],
    // chunker/embed/BM25 query: a different query version finds other chunks in the bm25 and hybrid modes.
    ["semanticVersions", (m) => {
      const s = m.fingerprint.semantic;
      return s ? `${s.chunkerVersion}/${s.embedVersion}/${s.keywordQueryVersion ?? "1"}` : "—";
    }],
    ["codegraphCommit", (m) => `${m.fingerprint.codegraphCommit?.slice(0, 12) ?? "?"}${m.fingerprint.codegraphDirty ? " (con cambios)" : ""}`],
  ];
  return fields.map(([field, get]) => ({ field, a: String(get(a)), b: String(get(b)) })).filter((d) => d.a !== d.b);
}

function comparisonWarnings(a: RunData, b: RunData, missing: number): string[] {
  const w: string[] = [];
  if (a.meta.config.judge.model !== b.meta.config.judge.model || a.meta.fingerprint.judgePromptHash !== b.meta.fingerprint.judgePromptHash) {
    w.push("Las corridas usaron otro juez o prompt del juez: las diferencias de corrección pueden ser del juez, no del agente.");
  }
  if (a.meta.fingerprint.datasetHash !== b.meta.fingerprint.datasetHash) w.push("El dataset cambió entre las corridas (otras preguntas o verdades de referencia).");
  if (a.meta.config.flex !== b.meta.config.flex) w.push("Una corrida usó Flex y la otra no: los tiempos no son comparables (Flex es más lento); el resto sí.");
  if (missing > 0) w.push(`${missing} casos no están en las dos corridas (o no tienen respuestas juzgadas en alguna): quedan fuera de la comparación.`);
  return w;
}

/** Few cases: the interval is wide and a "no difference" means "not enough data", not "equal". */
export function fewCases(interval: DeltaInterval): boolean {
  return interval.cases < 5;
}
