/**
 * The metrics of one answer (one case, one repetition). Everything except correctness comes from
 * the transcript `askRepo` already writes, with no LLM; correctness comes from the judge.
 *
 * Kept as plain numbers and lists so a result file can be read, aggregated and compared without
 * the transcript, which stays referenced by path for when a number needs explaining.
 */
import type { Transcript } from "@codegraph/agent";
import type { JudgeResult } from "./judge.ts";
import { citedLocations, covered, toolLocations, type ResolvedLocation } from "./locations.ts";

export type CaseMetrics = {
  /** Expected locations; recalls are null when the case has none (some "absent" questions). */
  locations: { total: number; touched: string[]; cited: string[]; touchedRecall: number | null; citedRecall: number | null };
  citations: { valid: number; invalid: number; repairRequested: boolean; repairKept: boolean };
  /** Null when the judge produced no verdict (`judge.error`). */
  judge: { score: 0 | 1 | 2; factRecall: number; contradicted: number; forbiddenMade: number; consistent: boolean } | null;
  /** score / 2: the main number to compare configurations (0–1). Null without a verdict. */
  correctness: number | null;
  behavior: {
    turns: number;
    toolCalls: number;
    toolCallsByName: Record<string, number>;
    toolErrors: number;
    /** Answered without a single successful tool call: from the map and general knowledge only. */
    noToolAnswer: boolean;
    stopReason: string;
    hitLimit: boolean;
    /** The agent's requests by the tier that served them ("flex", "default"…): Flex can fall back to standard. */
    requestsByTier: Record<string, number>;
  };
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  cost: { agentUsd: number | null; judgeUsd: number | null };
  time: { agentMs: number; judgeMs: number };
};

const LIMITS = new Set(["max_turns", "max_tool_calls", "max_total_tokens"]);

/** The part of the metrics that comes from the judge (what `eval rejudge` replaces). */
export function judgeMetrics(judge: JudgeResult): Pick<CaseMetrics, "judge" | "correctness"> {
  const v = judge.verdict;
  return {
    judge: v
      ? {
          score: v.score,
          factRecall: v.facts.length === 0 ? 0 : v.facts.filter((f) => f.verdict === "present").length / v.facts.length,
          contradicted: v.facts.filter((f) => f.verdict === "contradicted").length,
          forbiddenMade: v.forbidden.filter((f) => f.verdict === "made").length,
          consistent: judge.consistent === true,
        }
      : null,
    correctness: v ? v.score / 2 : null,
  };
}

export function caseMetrics(transcript: Transcript, expected: readonly ResolvedLocation[], judge: JudgeResult): CaseMetrics {
  const touched = covered(expected, toolLocations(transcript));
  const cited = covered(expected, citedLocations(transcript));
  const total = expected.length;
  const executed = transcript.toolCalls.filter((c) => !c.skipped);
  const byName: Record<string, number> = {};
  for (const c of executed) byName[c.name] = (byName[c.name] ?? 0) + 1;
  const valid = transcript.citations.filter((c) => c.valid).length;
  const byTier: Record<string, number> = {};
  for (const t of transcript.turns) byTier[t.serviceTier ?? "unknown"] = (byTier[t.serviceTier ?? "unknown"] ?? 0) + 1;
  const repair = transcript.citationRepair;
  return {
    locations: {
      total,
      touched,
      cited,
      touchedRecall: total === 0 ? null : touched.length / total,
      citedRecall: total === 0 ? null : cited.length / total,
    },
    citations: {
      valid,
      invalid: transcript.citations.length - valid,
      repairRequested: repair !== null && repair.turn !== null,
      repairKept: repair?.kept === "rewrite",
    },
    ...judgeMetrics(judge),
    behavior: {
      turns: transcript.turns.length,
      toolCalls: executed.length,
      toolCallsByName: byName,
      toolErrors: executed.filter((c) => c.isError).length,
      noToolAnswer: !executed.some((c) => !c.isError),
      stopReason: transcript.stop.reason,
      hitLimit: LIMITS.has(transcript.stop.reason),
      requestsByTier: byTier,
    },
    usage: {
      inputTokens: transcript.usage.inputTokens,
      outputTokens: transcript.usage.outputTokens,
      cacheReadTokens: transcript.usage.cacheReadTokens,
      cacheWriteTokens: transcript.usage.cacheWriteTokens,
    },
    cost: { agentUsd: transcript.cost.usd, judgeUsd: judge.costUsd },
    time: { agentMs: transcript.durationMs, judgeMs: Math.round(judge.ms) },
  };
}
