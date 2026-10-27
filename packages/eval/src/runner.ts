/**
 * `eval run`: every selected case, N times, through `askRepo`, graded by the judge.
 *
 * Nothing of the agent loop is repeated here: each answer is one `askRepo` call with the run's
 * configuration, a `toolContext` shared by every question of the same repository (the index is
 * opened once), and the transcript written into the run's folder. The metrics are read from that
 * transcript.
 *
 * Before the first request: every repository must be checked out at its commit and indexed (`eval
 * prepare`), every expected location must resolve against that index, and both models must
 * answer `prepare` (API key, model access). A broken dataset or a missing key fails here, for free.
 *
 * Budget: a task only starts if what was spent, plus what the tasks already running are expected to
 * spend, plus this one's estimate, fits in the budget. When it does not, no new task starts, the
 * running ones finish and are saved, and the run is marked "stopped-budget": resuming it later (with
 * more budget) continues where it stopped. The estimate per task is the run's own average once three
 * results exist, the prior estimate before that.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  anthropicClient,
  AskError,
  askRepo,
  definitionsHash,
  LOCAL_TOOL_RESPONSE_TOKENS,
  ollamaClient,
  openaiClient,
  systemPrompt,
  type ModelClient,
  type Provider,
} from "@codegraph/agent";
import {
  ALL_TOOLS,
  CHUNKER_VERSION,
  createToolContext,
  EMBED_VERSION,
  EXTRACTOR_VERSION,
  hasUncommittedChanges,
  KEYWORD_QUERY_VERSION,
  RANK_VERSION,
  RESOLVER_VERSION,
  toolDefinitions,
  type EmbedderFactory,
  type ToolContext,
} from "@codegraph/core";
import { embedderFactory } from "@codegraph/embeddings";
import { aggregate } from "./aggregate.ts";
import { DatasetError, selectCases, type Dataset, type EvalCase } from "./dataset.ts";
import { JUDGE_PROMPT_HASH, judgeAnswer } from "./judge.ts";
import { resolveExpected, type ResolvedLocation } from "./locations.ts";
import { caseMetrics } from "./metrics.ts";
import { checkoutState } from "./prepare.ts";
import {
  createRun,
  newRunId,
  readResults,
  resumeKey,
  transcriptsDir,
  writeResult,
  writeSummary,
  type CaseResult,
  type RunConfig,
  type RunFingerprint,
  type RunHandle,
  type RunMeta,
  type RunState,
} from "./runStore.ts";

const exec = promisify(execFile);

/** A run cannot start: repositories not prepared, a key missing… The message says what to do. */
export class EvalSetupError extends Error {
  override name = "EvalSetupError";
}

export type RunEvent =
  | { type: "start"; run: RunHandle; total: number; pending: number; done: number }
  | { type: "task_done"; result: CaseResult; done: number; total: number; spentUsd: number }
  | { type: "budget_stop"; spentUsd: number; budgetUsd: number; notStarted: number }
  | { type: "done"; state: RunState };

/** Everything a run needs that is not in the dataset or the configuration, resolved once. */
export type PreparedRun = {
  cases: EvalCase[];
  repos: Map<string, { dir: string; language: string; context: ToolContext }>;
  expected: Map<string, ResolvedLocation[]>;
  fingerprint: RunFingerprint;
};

/**
 * Checks that the run can start and resolves what it needs: checkouts and indexes, expected
 * locations, the fingerprint. Used by the dry run too (it stops here and only estimates).
 */
export async function prepareRun(dataset: Dataset, config: RunConfig, options: { home?: string; embedderFor?: EmbedderFactory } = {}): Promise<PreparedRun> {
  const cases = selectCases(dataset, config.set);
  if (cases.length === 0) throw new EvalSetupError(`El dataset no tiene casos en el conjunto "${config.set}".`);
  const used = dataset.repos.filter((r) => cases.some((c) => c.repo === r.name));
  const notReady: string[] = [];
  const repos = new Map<string, { dir: string; language: string; context: ToolContext }>();
  for (const repo of used) {
    const state = await checkoutState(repo, options.home);
    if (!state.ready) notReady.push(`${repo.name} (${repo.commit.slice(0, 12)}): ${state.problem}`);
    else {
      // Same cap on tool results askRepo applies to a local model when it opens its own context.
      const limits = config.agent.provider === "ollama" ? { limits: { maxResponseTokens: LOCAL_TOOL_RESPONSE_TOKENS } } : {};
      const semantic = config.agent.semantic && config.agent.tools.includes("code_search_semantic")
        ? { semantic: { mode: config.agent.semantic.mode, preferModel: config.agent.semantic.model, embedderFor: options.embedderFor ?? embedderFactory() } }
        : {};
      repos.set(repo.name, { dir: state.dir, language: repo.language, context: createToolContext(state.dir, { ...limits, ...semantic }) });
    }
  }
  if (notReady.length > 0) {
    await closeAll(repos);
    throw new EvalSetupError(`Faltan repos por preparar:\n${notReady.map((n) => `  - ${n}`).join("\n")}\nCorré: pnpm codegraph eval prepare ${dataset.target}`);
  }

  // With code_search_semantic, every repo needs a complete semantic index of the configured model:
  // checked now, before spending anything (the tool would only answer "not available").
  if (config.agent.tools.includes("code_search_semantic")) {
    const missing: string[] = [];
    for (const [name, repo] of repos) {
      try {
        const semantic = await repo.context.semantic();
        if (config.agent.semantic && semantic.model !== null && semantic.model !== config.agent.semantic.model) {
          missing.push(`${name}: tiene vectores de ${semantic.model}, no de ${config.agent.semantic.model}`);
        }
      } catch (err) {
        missing.push(`${name}: ${err instanceof Error ? err.message.replace(/\. Corré: .*$/, "") : String(err)}`);
      }
    }
    if (missing.length > 0) {
      await closeAll(repos);
      throw new EvalSetupError(
        `Falta el índice semántico (code_search_semantic):\n${missing.map((m) => `  - ${m}`).join("\n")}\n` +
          `Corré: pnpm codegraph eval prepare ${dataset.target} --embed ${config.agent.semantic?.model ?? "ollama:bge-m3"}`,
      );
    }
  }

  const expected = new Map<string, ResolvedLocation[]>();
  const problems: string[] = [];
  for (const c of cases) {
    const repo = repos.get(c.repo) as { dir: string; context: ToolContext };
    const index = await repo.context.index();
    const { resolved, problems: p } = await resolveExpected(c.expected.locations, { reader: index.reader, repoPath: index.repoPath });
    expected.set(c.id, resolved);
    problems.push(...p.map((x) => `${c.id} › expected.locations › ${x}`));
  }
  if (problems.length > 0) {
    await closeAll(repos);
    throw new DatasetError(problems);
  }

  const tools = config.agent.tools;
  const fingerprint: RunFingerprint = {
    datasetHash: dataset.hash,
    systemPromptHash: hash(systemPrompt({ tools, map: config.agent.mapTokens > 0 })),
    toolsHash: definitionsHash(toolDefinitions(ALL_TOOLS).filter((d) => tools.includes(d.name))),
    judgePromptHash: JUDGE_PROMPT_HASH,
    extractorVersion: EXTRACTOR_VERSION,
    resolverVersion: RESOLVER_VERSION,
    rankVersion: RANK_VERSION,
    ...(await projectCommit()),
    repos: used.map((r) => ({ name: r.name, commit: r.commit, language: r.language, checkout: (repos.get(r.name) as { dir: string }).dir })),
    ...(tools.includes("code_search_semantic") ? { semantic: { chunkerVersion: CHUNKER_VERSION, embedVersion: EMBED_VERSION, keywordQueryVersion: KEYWORD_QUERY_VERSION } } : {}),
  };
  return { cases, repos, expected, fingerprint };
}

export function closeAll(repos: PreparedRun["repos"]): Promise<unknown> {
  return Promise.all([...repos.values()].map((r) => r.context.close()));
}

/** The model client of a provider (the same adapters `ask` uses); `flex` applies to OpenAI only. */
export function clientForProvider(provider: Provider, options: { flex?: boolean } = {}): ModelClient {
  if (provider === "openai") return openaiClient(options.flex ? { serviceTier: "flex" } : {});
  if (provider === "anthropic") return anthropicClient();
  return ollamaClient();
}

export type RunEvalOptions = {
  dataset: Dataset;
  config: RunConfig;
  home?: string;
  /** Continue this run instead of creating one (same configuration required). */
  resume?: RunHandle;
  /** Already prepared (the CLI prepares once for the estimate). Closed when the run ends. */
  prepared?: PreparedRun;
  /** Cost to reserve per task against the budget until the run has its own average. */
  estimatePerTaskUsd?: number;
  /** Injected in tests (scripted, no API). Default: the provider's real client. */
  agentClient?: ModelClient;
  judgeClient?: ModelClient;
  onEvent?: (event: RunEvent) => void;
  signal?: AbortSignal;
};

export async function runEval(options: RunEvalOptions): Promise<{ run: RunHandle; state: RunState; results: CaseResult[] }> {
  const { dataset, config } = options;
  const emit = (e: RunEvent) => options.onEvent?.(e);
  const prepared = options.prepared ?? (await prepareRun(dataset, config, options.home !== undefined ? { home: options.home } : {}));
  try {
    // Both models must answer before anything is spent (missing key, unknown model).
    const agentClient = options.agentClient ?? clientForProvider(config.agent.provider, { flex: config.flex });
    const judgeClient = options.judgeClient ?? clientForProvider(config.judge.provider, { flex: config.flex });
    try {
      await agentClient.prepare?.(config.agent.model);
      await judgeClient.prepare?.(config.judge.model);
    } catch (err) {
      throw new EvalSetupError(err instanceof Error ? err.message : String(err));
    }

    const meta: RunMeta = {
      id: newRunId(config.name),
      createdAt: new Date().toISOString(),
      dataset: { target: dataset.target, cases: prepared.cases.length },
      config,
      fingerprint: prepared.fingerprint,
    };
    let run: RunHandle;
    if (options.resume) {
      run = options.resume;
      if (resumeKey(run.meta) !== resumeKey(meta)) {
        throw new EvalSetupError(
          `La corrida ${run.id} se hizo con otra configuración (modelo, tools, mapa, prompt, dataset o versiones): no se puede retomar con esta. Empezá una nueva.`,
        );
      }
    } else {
      run = await createRun(meta, options.home);
    }

    // Tasks: every (case, repetition) without a finished result. Failed ones (API errors) run again.
    const existing = await readResults(run);
    const finished = new Set(existing.filter((r) => r.status === "ok").map((r) => `${r.caseId}#${r.rep}`));
    const tasks: { c: EvalCase; rep: number }[] = [];
    for (const c of prepared.cases) for (let rep = 1; rep <= config.repeat; rep++) if (!finished.has(`${c.id}#${rep}`)) tasks.push({ c, rep });
    const total = prepared.cases.length * config.repeat;
    let done = total - tasks.length;
    let spent = existing.filter((r) => r.status === "ok").reduce((s, r) => s + costOf(r), 0);
    const costs: number[] = [];
    let reserved = 0;
    // Declared through a cast: the workers set it, which control-flow narrowing cannot see.
    let stopReason = null as "budget" | "interrupted" | null;
    emit({ type: "start", run, total, pending: tasks.length, done });
    await writeSummary(run, { state: state("running", done, total, spent), aggregate: null });

    const perTask = () => (costs.length >= 3 ? costs.reduce((a, b) => a + b, 0) / costs.length : (options.estimatePerTaskUsd ?? 0));
    let next = 0;
    const worker = async () => {
      while (stopReason === null && next < tasks.length) {
        if (options.signal?.aborted) {
          stopReason = "interrupted";
          break;
        }
        const reserve = perTask();
        if (config.budgetUsd !== null && spent + reserved + reserve > config.budgetUsd) {
          stopReason = "budget";
          emit({ type: "budget_stop", spentUsd: spent, budgetUsd: config.budgetUsd, notStarted: tasks.length - next });
          break;
        }
        const task = tasks[next++] as { c: EvalCase; rep: number };
        reserved += reserve;
        let result: CaseResult;
        try {
          result = await runTask(task.c, task.rep, run, prepared, config, agentClient, judgeClient, options.signal);
        } finally {
          reserved -= reserve;
        }
        if (result.error === "aborted") stopReason = "interrupted";
        await writeResult(run, result);
        const cost = costOf(result);
        spent += cost;
        if (result.status === "ok") {
          costs.push(cost);
          done++;
        }
        emit({ type: "task_done", result, done, total, spentUsd: spent });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(config.concurrency, tasks.length)) }, worker));

    const results = await readResults(run);
    const finishedNow = results.filter((r) => r.status === "ok").length;
    const final = state(
      stopReason === "budget" ? "stopped-budget" : stopReason === "interrupted" ? "interrupted" : "complete",
      finishedNow,
      total,
      spent,
      stopReason === "budget" ? `Tope de US$ ${config.budgetUsd} alcanzado.` : finishedNow < total ? `${total - finishedNow} respuestas fallaron (errores de la API): retomá la corrida para repetirlas.` : null,
    );
    await writeSummary(run, { state: final, aggregate: aggregate(results) });
    emit({ type: "done", state: final });
    return { run, state: final, results };
  } finally {
    await closeAll(prepared.repos);
  }
}

/** One answer: ask, judge, measure. Never throws: a failed request becomes an "error" result. */
async function runTask(
  c: EvalCase,
  rep: number,
  run: RunHandle,
  prepared: PreparedRun,
  config: RunConfig,
  agentClient: ModelClient,
  judgeClient: ModelClient,
  signal: AbortSignal | undefined,
): Promise<CaseResult> {
  const repo = prepared.repos.get(c.repo) as { dir: string; language: string; context: ToolContext };
  const startedAt = new Date().toISOString();
  const base = { caseId: c.id, rep, repo: c.repo, language: repo.language, type: c.type, set: c.set, startedAt };
  const { agent } = config;
  try {
    const answer = await askRepo(repo.dir, c.question, {
      provider: agent.provider,
      model: agent.model,
      ...(agent.effort ? { effort: agent.effort } : {}),
      mapTokens: agent.mapTokens,
      tools: agent.tools,
      limits: agent.limits,
      toolContext: repo.context,
      client: agentClient,
      transcriptDir: transcriptsDir(run),
      ...(signal ? { signal } : {}),
    });
    const judge = await judgeAnswer({ client: judgeClient, config: config.judge, case: c, answer: answer.answer, ...(signal ? { signal } : {}) });
    return {
      ...base,
      status: "ok",
      error: null,
      answer: answer.answer,
      transcriptPath: answer.transcriptPath,
      metrics: caseMetrics(answer.transcript, prepared.expected.get(c.id) ?? [], judge),
      judge: { verdict: judge.verdict, error: judge.error, model: judge.model, attempts: judge.attempts },
      errorCostUsd: 0,
      finishedAt: new Date().toISOString(),
    };
  } catch (err) {
    const aborted = err instanceof AskError && err.code === "aborted";
    const transcript = err instanceof AskError ? err.details.transcript : undefined;
    return {
      ...base,
      status: "error",
      error: aborted ? "aborted" : err instanceof Error ? err.message : String(err),
      answer: "",
      transcriptPath: err instanceof AskError ? (err.details.transcriptPath ?? null) : null,
      metrics: null,
      judge: null,
      errorCostUsd: transcript?.cost.usd ?? 0,
      finishedAt: new Date().toISOString(),
    };
  }
}

/** What a result cost: agent + judge, or what a failed request spent before failing. */
function costOf(r: CaseResult): number {
  if (r.metrics) return (r.metrics.cost.agentUsd ?? 0) + (r.metrics.cost.judgeUsd ?? 0);
  return r.errorCostUsd;
}

function state(s: RunState["state"], done: number, total: number, spentUsd: number, note: string | null = null): RunState {
  return { state: s, done, total, spentUsd, updatedAt: new Date().toISOString(), note };
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** This project's commit and whether it has uncommitted changes (part of the run's fingerprint). */
async function projectCommit(): Promise<{ codegraphCommit: string | null; codegraphDirty: boolean }> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  try {
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });
    return { codegraphCommit: stdout.trim(), codegraphDirty: await hasUncommittedChanges(root) };
  } catch {
    return { codegraphCommit: null, codegraphDirty: false };
  }
}
