/**
 * From results (one per case and repetition) to the numbers of a report.
 *
 * Two levels, on purpose:
 * - per case: the mean and standard deviation of each metric across its repetitions. The spread is
 *   the noise: how much the same question varies when asked again with the same configuration;
 * - per group (all, per question type, per repo, per language): the mean of the CASE means. Every
 *   case weighs the same, whatever its number of finished repetitions.
 *
 * Results with `status: "error"` (an API failure, a cancellation) are counted apart and left out of
 * the quality numbers: a failed request says nothing about how good the answers are.
 */
import { mean, sd } from "./stats.ts";
import type { CaseResult } from "./runStore.ts";

export type CaseSummary = {
  caseId: string;
  repo: string;
  language: string;
  type: string;
  set: string;
  /** Finished repetitions (ok) and failed ones. */
  reps: number;
  errors: number;
  /** Correctness (judge score / 2) of each judged repetition, in repetition order. */
  correctness: number[];
  correctnessMean: number | null;
  correctnessSd: number | null;
  factRecall: number | null;
  touchedRecall: number | null;
  citedRecall: number | null;
  transcripts: { rep: number; path: string | null; correctness: number | null }[];
};

export type GroupSummary = {
  cases: number;
  answers: number;
  /** Mean over cases of the mean correctness (0–1). */
  correctness: number | null;
  /** Mean over cases of the standard deviation between repetitions: the noise floor. */
  noise: number | null;
  /** Share of judged answers with score 2 / 0. */
  fullyCorrect: number | null;
  wrong: number | null;
  factRecall: number | null;
  touchedRecall: number | null;
  citedRecall: number | null;
  /** Answers that made a forbidden claim, or contradicted a key fact. */
  forbiddenAnswers: number;
  contradictingAnswers: number;
};

export type RunAggregate = {
  overall: GroupSummary;
  byType: Record<string, GroupSummary>;
  byRepo: Record<string, GroupSummary>;
  byLanguage: Record<string, GroupSummary>;
  cases: CaseSummary[];
  behavior: {
    answers: number;
    turnsMean: number | null;
    toolCallsMean: number | null;
    toolCallsByName: Record<string, number>;
    toolErrors: number;
    noToolAnswers: number;
    hitLimit: number;
    repairsRequested: number;
    repairsKept: number;
    citationsValid: number;
    citationsInvalid: number;
    requestsByTier: Record<string, number>;
  };
  judge: { judged: number; notJudged: number; inconsistent: number };
  errors: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  cost: { agentUsd: number; judgeUsd: number; totalUsd: number; unknown: boolean };
  time: { agentMs: number; judgeMs: number; agentMsMean: number | null };
};

/** Mean of the non-null values, or null if there are none. */
function meanOf(values: readonly (number | null)[]): number | null {
  const xs = values.filter((v): v is number => v !== null && !Number.isNaN(v));
  return xs.length === 0 ? null : mean(xs);
}

export function summarizeCases(results: readonly CaseResult[]): CaseSummary[] {
  const byCase = new Map<string, CaseResult[]>();
  for (const r of results) byCase.set(r.caseId, [...(byCase.get(r.caseId) ?? []), r]);
  return [...byCase.values()].map((rs) => {
    const first = rs[0] as CaseResult;
    const ok = rs.filter((r) => r.status === "ok" && r.metrics !== null).sort((a, b) => a.rep - b.rep);
    const correctness = ok.map((r) => r.metrics?.correctness ?? null).filter((v): v is number => v !== null);
    return {
      caseId: first.caseId,
      repo: first.repo,
      language: first.language,
      type: first.type,
      set: first.set,
      reps: ok.length,
      errors: rs.length - ok.length,
      correctness,
      correctnessMean: correctness.length > 0 ? mean(correctness) : null,
      correctnessSd: correctness.length > 0 ? sd(correctness) : null,
      factRecall: meanOf(ok.map((r) => r.metrics?.judge?.factRecall ?? null)),
      touchedRecall: meanOf(ok.map((r) => r.metrics?.locations.touchedRecall ?? null)),
      citedRecall: meanOf(ok.map((r) => r.metrics?.locations.citedRecall ?? null)),
      transcripts: rs.sort((a, b) => a.rep - b.rep).map((r) => ({ rep: r.rep, path: r.transcriptPath, correctness: r.metrics?.correctness ?? null })),
    };
  });
}

function group(cases: readonly CaseSummary[], results: readonly CaseResult[]): GroupSummary {
  const ids = new Set(cases.map((c) => c.caseId));
  const judged = results.filter((r) => ids.has(r.caseId) && r.status === "ok" && r.metrics?.judge);
  const scores = judged.map((r) => r.metrics?.judge?.score);
  return {
    cases: cases.length,
    answers: results.filter((r) => ids.has(r.caseId) && r.status === "ok").length,
    correctness: meanOf(cases.map((c) => c.correctnessMean)),
    noise: meanOf(cases.filter((c) => c.correctness.length > 1).map((c) => c.correctnessSd)),
    fullyCorrect: judged.length === 0 ? null : scores.filter((s) => s === 2).length / judged.length,
    wrong: judged.length === 0 ? null : scores.filter((s) => s === 0).length / judged.length,
    factRecall: meanOf(cases.map((c) => c.factRecall)),
    touchedRecall: meanOf(cases.map((c) => c.touchedRecall)),
    citedRecall: meanOf(cases.map((c) => c.citedRecall)),
    forbiddenAnswers: judged.filter((r) => (r.metrics?.judge?.forbiddenMade ?? 0) > 0).length,
    contradictingAnswers: judged.filter((r) => (r.metrics?.judge?.contradicted ?? 0) > 0).length,
  };
}

function groupBy(cases: readonly CaseSummary[], results: readonly CaseResult[], key: (c: CaseSummary) => string): Record<string, GroupSummary> {
  const keys = [...new Set(cases.map(key))].sort();
  return Object.fromEntries(keys.map((k) => [k, group(cases.filter((c) => key(c) === k), results)]));
}

export function aggregate(results: readonly CaseResult[]): RunAggregate {
  const cases = summarizeCases(results);
  const ok = results.filter((r) => r.status === "ok" && r.metrics !== null);
  const m = ok.map((r) => r.metrics as NonNullable<CaseResult["metrics"]>);
  const byName: Record<string, number> = {};
  for (const x of m) for (const [name, n] of Object.entries(x.behavior.toolCallsByName)) byName[name] = (byName[name] ?? 0) + n;
  const byTier: Record<string, number> = {};
  for (const x of m) for (const [tier, n] of Object.entries(x.behavior.requestsByTier ?? {})) byTier[tier] = (byTier[tier] ?? 0) + n;
  const sum = (f: (x: (typeof m)[number]) => number) => m.reduce((s, x) => s + f(x), 0);
  const agentCosts = results.map((r) => r.metrics?.cost.agentUsd ?? null);
  const judgeCosts = results.map((r) => r.metrics?.cost.judgeUsd ?? null);
  const agentUsd = agentCosts.reduce<number>((s, c) => s + (c ?? 0), 0);
  const judgeUsd = judgeCosts.reduce<number>((s, c) => s + (c ?? 0), 0);
  return {
    overall: group(cases, results),
    byType: groupBy(cases, results, (c) => c.type),
    byRepo: groupBy(cases, results, (c) => c.repo),
    byLanguage: groupBy(cases, results, (c) => c.language),
    cases,
    behavior: {
      answers: m.length,
      turnsMean: m.length ? sum((x) => x.behavior.turns) / m.length : null,
      toolCallsMean: m.length ? sum((x) => x.behavior.toolCalls) / m.length : null,
      toolCallsByName: byName,
      toolErrors: sum((x) => x.behavior.toolErrors),
      noToolAnswers: m.filter((x) => x.behavior.noToolAnswer).length,
      hitLimit: m.filter((x) => x.behavior.hitLimit).length,
      repairsRequested: m.filter((x) => x.citations.repairRequested).length,
      repairsKept: m.filter((x) => x.citations.repairKept).length,
      citationsValid: sum((x) => x.citations.valid),
      citationsInvalid: sum((x) => x.citations.invalid),
      requestsByTier: byTier,
    },
    judge: {
      judged: m.filter((x) => x.judge !== null).length,
      notJudged: m.filter((x) => x.judge === null).length,
      inconsistent: m.filter((x) => x.judge !== null && !x.judge.consistent).length,
    },
    errors: results.filter((r) => r.status === "error").length,
    usage: {
      inputTokens: sum((x) => x.usage.inputTokens),
      outputTokens: sum((x) => x.usage.outputTokens),
      cacheReadTokens: sum((x) => x.usage.cacheReadTokens),
      cacheWriteTokens: sum((x) => x.usage.cacheWriteTokens),
    },
    // "unknown": some finished answer had no price (a model missing from the price table).
    cost: { agentUsd, judgeUsd, totalUsd: agentUsd + judgeUsd, unknown: m.some((x) => x.cost.agentUsd === null || x.cost.judgeUsd === null) },
    time: { agentMs: sum((x) => x.time.agentMs), judgeMs: sum((x) => x.time.judgeMs), agentMsMean: m.length ? sum((x) => x.time.agentMs) / m.length : null },
  };
}
