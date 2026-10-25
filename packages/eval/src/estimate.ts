/**
 * Cost estimate of a run, before spending anything: tasks × (agent + judge), as an expected value
 * and a high value (what to plan the budget with).
 *
 * Where the per-answer cost comes from, best source first:
 * 1. what previous eval runs actually spent with the same model (mean and 90th percentile), once
 *    there are at least `MIN_HISTORY` results;
 * 2. otherwise a token profile turned into dollars with the price table of the agent package. The
 *    agent profile is the average of the phase 9 runs with gpt-5-nano (32 questions: ~7 requests of
 *    ~2,600 uncached + ~10,700 cached input tokens and ~650 output tokens each); the judge profile
 *    is ~2,500 input and ~900 output tokens (rubric + reference + answer; reasoning included).
 * A local model (Ollama) costs 0; a model without known prices makes the estimate "unknown". With
 * Flex, the profile uses the Flex rates and only past answers that also ran on Flex count.
 */
import { requestCost, type Provider, type TokenUsage } from "@codegraph/agent";
import { mean, quantile } from "./stats.ts";

export type CostRange = { mean: number; high: number };

export type CostEstimate = {
  tasks: number;
  /** Null when a model has no known prices. */
  agent: CostRange | null;
  judge: CostRange | null;
  total: CostRange | null;
  perTask: { agent: CostRange | null; judge: CostRange | null };
  /** Where each number came from, in Spanish, for the CLI. */
  assumptions: string[];
};

/** A past answer's cost, from a previous run's results (`flex`: it ran on OpenAI's Flex tier). */
export type PastCost = { provider: Provider; model: string; usd: number; flex?: boolean };

const MIN_HISTORY = 5;
const AGENT_TURNS = 7;
const AGENT_TURN: TokenUsage = { inputTokens: 2_600, cacheReadTokens: 10_700, cacheWriteTokens: 0, outputTokens: 650 };
const JUDGE_CALL: TokenUsage = { inputTokens: 2_500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 900 };
/** The 90th percentile of the measured agent costs was ~1.8× their mean; the judge varies less. */
const AGENT_HIGH = 2;
const JUDGE_HIGH = 1.6;

export function estimateRun(input: {
  tasks: number;
  agent: { provider: Provider; model: string };
  judge: { provider: Provider; model: string };
  agentHistory?: readonly PastCost[];
  judgeHistory?: readonly PastCost[];
  /** OpenAI's Flex tier (half price). */
  flex?: boolean;
}): CostEstimate {
  const assumptions: string[] = [];
  const flex = input.flex === true;
  const sameTier = (h: PastCost) => (h.flex === true) === flex;
  const agent = perAnswer("agente", input.agent, (input.agentHistory ?? []).filter(sameTier), profileCost(input.agent, AGENT_TURN, AGENT_TURNS, flex), AGENT_HIGH, assumptions, flex);
  const judge = perAnswer("juez", input.judge, (input.judgeHistory ?? []).filter(sameTier), profileCost(input.judge, JUDGE_CALL, 1, flex), JUDGE_HIGH, assumptions, flex);
  const times = (r: CostRange | null) => (r ? { mean: r.mean * input.tasks, high: r.high * input.tasks } : null);
  const total = agent && judge ? { mean: (agent.mean + judge.mean) * input.tasks, high: (agent.high + judge.high) * input.tasks } : null;
  return { tasks: input.tasks, agent: times(agent), judge: times(judge), total, perTask: { agent, judge }, assumptions };
}

function perAnswer(
  role: string,
  model: { provider: Provider; model: string },
  history: readonly PastCost[],
  profile: number | null,
  highFactor: number,
  assumptions: string[],
  flex: boolean,
): CostRange | null {
  if (model.provider === "ollama") {
    assumptions.push(`${role}: ${model.model} es local, US$ 0`);
    return { mean: 0, high: 0 };
  }
  const past = history.filter((h) => h.provider === model.provider && sameModel(h.model, model.model)).map((h) => h.usd).sort((a, b) => a - b);
  if (past.length >= MIN_HISTORY) {
    assumptions.push(`${role}: ${model.model}, lo gastado en ${past.length} respuestas de corridas anteriores (media US$ ${mean(past).toFixed(4)}, p90 US$ ${quantile(past, 0.9).toFixed(4)})`);
    return { mean: mean(past), high: Math.max(quantile(past, 0.9), mean(past)) };
  }
  if (profile === null) {
    assumptions.push(`${role}: ${model.model} no tiene precios conocidos: costo desconocido`);
    return null;
  }
  assumptions.push(`${role}: ${model.model}${flex && model.provider === "openai" ? " en Flex" : ""}, perfil de tokens por defecto (sin historia suficiente): ~US$ ${profile.toFixed(4)} por respuesta, alto ×${highFactor}`);
  return { mean: profile, high: profile * highFactor };
}

function profileCost(model: { provider: Provider; model: string }, turn: TokenUsage, turns: number, flex: boolean): number | null {
  const one = requestCost(model.provider, model.model, turn, flex && model.provider === "openai" ? "flex" : null);
  return one === null ? null : one * turns;
}

/** "gpt-5-nano" and the "gpt-5-nano-2025-08-07" snapshot that answered are the same model. */
function sameModel(answered: string, requested: string): boolean {
  return answered === requested || answered.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "") === requested;
}
