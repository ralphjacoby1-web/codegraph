/**
 * `eval rejudge`: grades again, with the judge, the answers a run already has — against the
 * dataset as it is now. The agent is not asked again.
 *
 * Why it exists: reading a run's verdicts is how the dataset's defects show up (a key fact that
 * asks for more than the question does, a forbidden claim that is actually true). Fixing the
 * dataset must not mean paying for every agent answer again; re-grading costs only the judge.
 * Location metrics are kept as the run computed them (in memory, from the live transcript) unless
 * the case's expected locations changed; only then are they recomputed from the saved transcript.
 *
 * The run keeps its answers and transcripts; its results get the new verdicts and metrics, and its
 * fingerprint the new dataset hash (with the previous one recorded), so it compares with runs
 * graded against the same dataset version.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { ModelClient, Transcript } from "@codegraph/agent";
import { aggregate } from "./aggregate.ts";
import type { Dataset } from "./dataset.ts";
import { judgeAnswer } from "./judge.ts";
import { caseMetrics, judgeMetrics } from "./metrics.ts";
import type { ResolvedLocation } from "./locations.ts";
import { clientForProvider, closeAll, prepareRun } from "./runner.ts";
import { readResults, readSummary, writeResult, writeSummary, type CaseResult, type RunHandle } from "./runStore.ts";

/**
 * Did the case's expected locations stay the same? Same count, and every location the run saw as
 * touched or cited still exists. (Results keep only those labels, not the whole expected list.)
 */
function sameLocations(old: { total: number; touched: string[]; cited: string[] }, expected: readonly ResolvedLocation[]): boolean {
  const labels = new Set(expected.map((e) => e.label));
  return old.total === expected.length && [...old.touched, ...old.cited].every((l) => labels.has(l));
}

export type RejudgeEvent = { type: "rejudged"; result: CaseResult; previousScore: number | null; done: number; total: number; spentUsd: number };

export async function rejudgeRun(options: {
  run: RunHandle;
  dataset: Dataset;
  /** Injected in tests; default: the run's judge provider (with Flex if the run used it). */
  judgeClient?: ModelClient;
  concurrency?: number;
  /** Only the answers the judge could not grade before (a reply without every verdict twice in a row). */
  onlyUnjudged?: boolean;
  onEvent?: (event: RejudgeEvent) => void;
}): Promise<{ results: CaseResult[]; spentUsd: number; skipped: string[] }> {
  const { run, dataset } = options;
  const config = run.meta.config;
  const prepared = await prepareRun(dataset, config);
  try {
    const client = options.judgeClient ?? clientForProvider(config.judge.provider, { flex: config.flex });
    await client.prepare?.(config.judge.model);
    const cases = new Map(dataset.cases.map((c) => [c.id, c]));
    const results = (await readResults(run)).filter((r) => r.status === "ok");
    const skipped = [...new Set(results.filter((r) => !cases.has(r.caseId)).map((r) => r.caseId))];
    const todo = results.filter((r) => cases.has(r.caseId) && r.transcriptPath && (!options.onlyUnjudged || !r.judge?.verdict));
    let spent = 0;
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const old = todo[next++] as CaseResult;
        const c = cases.get(old.caseId) as Dataset["cases"][number];
        const expected = prepared.expected.get(c.id) ?? [];
        const judge = await judgeAnswer({ client, config: config.judge, case: c, answer: old.answer });
        const metrics =
          old.metrics && sameLocations(old.metrics.locations, expected)
            ? { ...old.metrics, ...judgeMetrics(judge), cost: { ...old.metrics.cost, judgeUsd: judge.costUsd }, time: { ...old.metrics.time, judgeMs: Math.round(judge.ms) } }
            : caseMetrics(JSON.parse(await fs.readFile(old.transcriptPath as string, "utf8")) as Transcript, expected, judge);
        const result: CaseResult = {
          ...old,
          type: c.type,
          set: c.set,
          metrics,
          judge: { verdict: judge.verdict, error: judge.error, model: judge.model, attempts: judge.attempts },
        };
        await writeResult(run, result);
        spent += judge.costUsd ?? 0;
        done++;
        options.onEvent?.({ type: "rejudged", result, previousScore: old.judge?.verdict?.score ?? null, done, total: todo.length, spentUsd: spent });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, todo.length)) }, worker));

    // The run now reflects this dataset version: record it, with the one it had before.
    const previous = run.meta.fingerprint.datasetHash;
    const meta = {
      ...run.meta,
      fingerprint: { ...run.meta.fingerprint, datasetHash: dataset.hash },
      rejudged: [...((run.meta as { rejudged?: unknown[] }).rejudged ?? []), { at: new Date().toISOString(), previousDatasetHash: previous, judgeUsd: spent }],
    };
    await fs.writeFile(path.join(run.dir, "config.json"), `${JSON.stringify(meta, null, 2)}\n`);
    run.meta.fingerprint.datasetHash = dataset.hash;
    const all = await readResults(run);
    const state = (await readSummary(run))?.state;
    if (state) await writeSummary(run, { state, aggregate: aggregate(all) });
    return { results: all, spentUsd: spent, skipped };
  } finally {
    await closeAll(prepared.repos);
  }
}
