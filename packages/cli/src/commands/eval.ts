/**
 * `codegraph eval …` — phase 10: measures how well the agent answers, so changes are decided with
 * numbers. A thin adapter over @codegraph/eval:
 *
 *   eval prepare <dataset>               clone every repo at its pinned commit and index it
 *   eval run <dataset> [options]         run the cases N times, judge them, save everything
 *   eval report <run> [--compare <run>]  the report of a run, or the comparison of two
 *   eval calibrate <run>                 grade answers by hand and measure the judge's agreement
 *
 * Money is spent only by `run` (and `calibrate --judge-model`), and only after showing the
 * estimate and getting a "yes" (or `--yes`). `--dry-run` validates and estimates without calling
 * any API.
 */
import { setMaxListeners } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_ASK_LIMITS,
  DEFAULT_ASK_MAP_TOKENS,
  DEFAULT_EFFORT,
  DEFAULT_MODELS,
  DEFAULT_PROVIDER,
  modelFeatures,
  type Effort,
  type Provider,
} from "@codegraph/agent";
import { ALL_TOOLS, embedRepo, SEARCH_MODES, TOOLS, type SearchMode } from "@codegraph/core";
import { embedderFromId, parseEmbedderId } from "@codegraph/embeddings";
import { confirm } from "../shared.ts";
import {
  agreement,
  aggregate,
  answerId,
  calibrationKey,
  allPreviousResults,
  clientForProvider,
  closeAll,
  compareRuns,
  DatasetError,
  estimateRun,
  EvalSetupError,
  inferProvider,
  judgeAnswer,
  loadDataset,
  openRun,
  prepareRepo,
  prepareRun,
  readCalibrationFile,
  readResults,
  readSummary,
  rejudgeRun,
  runEval,
  selectCases,
  selectForCalibration,
  writeCalibrationFile,
  type CalibrationCandidate,
  type CalibrationKey,
  type CaseResult,
  type Dataset,
  type EvalSet,
  type PastCost,
  type RunConfig,
  type RunHandle,
  type Verdict,
} from "@codegraph/eval";
import { InvalidArgumentError, Option, type Command } from "commander";
import { configLine, formatAgreement, formatComparison, formatEstimate, formatReport, usd } from "./evalFormat.ts";

/** The judge by default: OpenAI, and different from the models that answer (gpt-6-luna, gpt-5-nano). */
const DEFAULT_JUDGE_MODEL = "gpt-5.6-luna";
const DEFAULT_JUDGE_EFFORT: Effort = "low";

type RunCliOptions = {
  set: EvalSet | "all";
  provider: Provider;
  model?: string;
  effort?: Effort;
  repeat: number;
  mapTokens?: number;
  tools?: string;
  judgeModel: string;
  judgeProvider?: Provider;
  judgeEffort: Effort;
  budget?: number;
  flex: boolean;
  concurrency?: number;
  name?: string;
  resume?: string;
  dryRun?: boolean;
  yes?: boolean;
  semanticMode: SearchMode;
  embedModel: string;
};

/** Embedding model of code_search_semantic in the eval when none is given (see DECISIONES-PENDIENTES.md). */
const DEFAULT_EVAL_EMBED_MODEL = "openai:text-embedding-3-small";

export function registerEvalCommands(program: Command): void {
  const evalCmd = program.command("eval").description("Mide qué tan bien responde el agente sobre un dataset de preguntas con su verdad de referencia (fase 10)");

  evalCmd
    .command("prepare")
    .description("Clona cada repo del dataset en su commit fijado y lo indexa (paso previo a eval run)")
    .argument("<dataset>", "archivo .yaml o carpeta con varios (por ejemplo evals/)")
    .option("--embed <modelo>", "además arma el índice semántico de cada repo con este modelo (ollama:bge-m3, openai:text-embedding-3-small) para code_search_semantic")
    .option("--yes", "no preguntar antes de gastar (con --embed de un modelo pago)")
    .action(async (target: string, opts: { embed?: string; yes?: boolean }) => {
      const dataset = await loadOrExit(target);
      if (!dataset) return;
      const embedder = opts.embed ? embedderFromId(opts.embed) : null;
      if (opts.embed && !embedder) {
        console.error(`Error: --embed ${opts.embed}: no es un modelo válido o falta su API key (formato: ollama:<modelo> u openai:<modelo>)`);
        process.exitCode = 1;
        return;
      }
      for (const repo of dataset.repos) {
        const started = performance.now();
        process.stderr.write(`${repo.name} (${repo.language}) @ ${repo.commit.slice(0, 12)}\n`);
        const r = await prepareRepo(repo, { onStep: (s) => process.stderr.write(`  · ${s}\n`) });
        const run = r.index.run;
        console.log(
          `  ${r.dir}\n  ${run.upToDate ? "índice al día" : `indexado: ${run.filesNew + run.filesChanged + run.filesUnchanged} archivos, ${run.symbolCount} símbolos`} · ${((performance.now() - started) / 1000).toFixed(1)} s`,
        );
        if (embedder) {
          // A paid model: estimate first and ask (the eval spends real money).
          if (embedder.pricePerMillionTokens > 0) {
            const dry = await embedRepo(r.dir, { embedder, dryRun: true });
            const cost = (dry.vectors.estimatedTokens / 1e6) * embedder.pricePerMillionTokens;
            if (dry.vectors.pending > 0 && !(await confirm(opts.yes, `¿Embeber ${repo.name} con ${embedder.id} por ≈ US$ ${cost.toFixed(4)}? (s/N) `))) continue;
          }
          const e = await embedRepo(r.dir, { embedder });
          console.log(
            `  semántico ${embedder.id}: ${e.chunks} chunks · ${e.vectors.embedded} vectores nuevos, ${e.vectors.cached} del caché · US$ ${e.costUsd.toFixed(4)} · ${(e.timings.totalMs / 1000).toFixed(1)} s`,
          );
        }
      }
      console.log(`\nListo: ${dataset.repos.length} repos, ${dataset.cases.length} casos. Siguiente paso: pnpm codegraph eval run ${target} --dry-run`);
    });

  evalCmd
    .command("run")
    .description("Corre los casos N veces con el agente, los califica con el juez y guarda todo en <home>/evals/runs/<id>")
    .argument("<dataset>", "archivo .yaml o carpeta con varios (por ejemplo evals/)")
    .addOption(new Option("--set <conjunto>", "dev, holdout o all").choices(["dev", "holdout", "all"]).default("dev"))
    .addOption(new Option("--provider <proveedor>", "proveedor del agente").choices(["openai", "ollama", "anthropic"]).default(DEFAULT_PROVIDER))
    .option("--model <modelo>", `modelo del agente (default: el de ask, ${DEFAULT_MODELS.openai} con openai)`)
    .addOption(new Option("--effort <nivel>", "esfuerzo del agente").choices(["low", "medium", "high", "xhigh", "max"]))
    .option("--repeat <n>", "repeticiones por caso (la variación entre ellas es el ruido)", positiveInt, 3)
    .option("--map-tokens <n>", "tamaño del mapa precargado; 0 = sin mapa", nonNegativeInt)
    .option("--tools <lista>", "solo estas tools, separadas por coma (grep,read_file; con o sin el prefijo code_); search_semantic la agrega")
    .addOption(new Option("--semantic-mode <modo>", "con search_semantic: cómo rankea").choices([...SEARCH_MODES]).default("hybrid"))
    .option("--embed-model <id>", "con search_semantic: modelo de los vectores (ollama:bge-m3, openai:text-embedding-3-small)", DEFAULT_EVAL_EMBED_MODEL)
    .option("--judge-model <modelo>", "modelo del juez (conviene que sea distinto del que responde)", DEFAULT_JUDGE_MODEL)
    .addOption(new Option("--judge-provider <proveedor>", "proveedor del juez (default: deducido del nombre del modelo)").choices(["openai", "ollama", "anthropic"]))
    .addOption(new Option("--judge-effort <nivel>", "esfuerzo del juez").choices(["low", "medium", "high", "xhigh", "max"]).default(DEFAULT_JUDGE_EFFORT))
    .option("--budget <usd>", "tope en dólares: no arranca respuestas que lo pasarían y guarda lo hecho", positiveNumber)
    .option("--no-flex", "usar el nivel estándar de OpenAI en vez de Flex (Flex: mitad de precio, más lento; es el default de la eval)")
    .option("--concurrency <n>", "respuestas en paralelo (default 3; 1 con ollama)", positiveInt)
    .option("--name <etiqueta>", "etiqueta de la corrida (parte del id)")
    .option("--resume <corrida>", "retomar una corrida cortada (id, prefijo, last o path): saltea lo que ya tiene resultado")
    .option("--dry-run", "valida el dataset contra los índices y estima el costo, sin llamar a ninguna API")
    .option("--yes", "no preguntar antes de gastar")
    .action(async (target: string, opts: RunCliOptions) => {
      const dataset = await loadOrExit(target);
      if (!dataset) return;
      let resume: RunHandle | undefined;
      let config: RunConfig;
      try {
        if (opts.resume) {
          resume = await openRun(opts.resume);
          // The run's own configuration; only budget and concurrency can change.
          config = { ...resume.meta.config, budgetUsd: opts.budget ?? null, ...(opts.concurrency ? { concurrency: opts.concurrency } : {}) };
        } else {
          config = buildConfig(opts);
        }
      } catch (err) {
        return fail(err);
      }
      if (config.judge.model === config.agent.model) process.stderr.write(`! El juez (${config.judge.model}) es el mismo modelo que responde: tiende a calificarse bien. Mejor otro con --judge-model.\n`);

      let prepared;
      try {
        prepared = await prepareRun(dataset, config);
      } catch (err) {
        return fail(err);
      }
      const finished = resume ? new Set((await readResults(resume)).filter((r) => r.status === "ok").map((r) => `${r.caseId}#${r.rep}`)) : new Set<string>();
      const total = prepared.cases.length * config.repeat;
      const pending = total - prepared.cases.reduce((n, c) => n + Array.from({ length: config.repeat }, (_, i) => finished.has(`${c.id}#${i + 1}`)).filter(Boolean).length, 0);
      const history = await costHistory();
      const estimate = estimateRun({
        tasks: pending,
        agent: { provider: config.agent.provider, model: config.agent.model },
        judge: { provider: config.judge.provider, model: config.judge.model },
        agentHistory: history.agent,
        judgeHistory: history.judge,
        flex: config.flex,
      });

      console.log(`${resume ? `Retomando ${resume.id}` : "Corrida nueva"} · dataset ${target} (hash ${dataset.hash})`);
      console.log(configLine({ config }));
      console.log(`Casos: ${prepared.cases.length} (set ${config.set}) × ${config.repeat} repeticiones = ${total} respuestas${total !== pending ? ` · faltan ${pending}` : ""} · concurrencia ${config.concurrency}`);
      console.log(`Ubicaciones esperadas verificadas contra los índices: ${[...prepared.expected.values()].reduce((n, l) => n + l.length, 0)} en ${prepared.repos.size} repos`);
      console.log(formatEstimate(estimate, config.budgetUsd));

      if (opts.dryRun) {
        await closeAll(prepared.repos);
        console.log("\n--dry-run: el dataset es válido y no se llamó a ninguna API.");
        return;
      }
      if (pending === 0) {
        await closeAll(prepared.repos);
        console.log("\nNo hay nada pendiente en esa corrida.");
        return;
      }
      if (!(await confirm(opts.yes, `¿Correr ${pending} respuestas por ${estimate.total ? usd(estimate.total.mean) : "un costo desconocido"} aprox.? (s/N) `))) {
        await closeAll(prepared.repos);
        console.log("No se corrió nada.");
        return;
      }

      const controller = new AbortController();
      // Every concurrent request (and its retries) listens to this one signal: more than the default 10.
      setMaxListeners(100, controller.signal);
      const onSigint = () => {
        if (controller.signal.aborted) process.exit(130);
        process.stderr.write("\n! Cortando: se esperan las respuestas en curso y se guarda lo hecho (Ctrl+C otra vez para salir ya).\n");
        controller.abort();
      };
      process.on("SIGINT", onSigint);
      try {
        const out = await runEval({
          dataset,
          config,
          prepared,
          ...(resume ? { resume } : {}),
          ...(estimate.perTask.agent && estimate.perTask.judge ? { estimatePerTaskUsd: estimate.perTask.agent.high + estimate.perTask.judge.high } : {}),
          signal: controller.signal,
          onEvent: (e) => {
            if (e.type === "start") process.stderr.write(`\nCorrida ${e.run.id} → ${e.run.dir}\n`);
            if (e.type === "task_done") process.stderr.write(`${progressLine(e.result, e.done, e.total, e.spentUsd)}\n`);
            if (e.type === "budget_stop") process.stderr.write(`! Tope de US$ ${e.budgetUsd} alcanzado (gastado ${usd(e.spentUsd)}): ${e.notStarted} respuestas sin empezar.\n`);
          },
        });
        console.log(`\n${formatReport(out.run.meta, out.state, aggregate(out.results))}`);
        if (out.state.state !== "complete") console.log(`\nPara terminarla: pnpm codegraph eval run ${target} --resume ${out.run.id}`);
      } catch (err) {
        return fail(err);
      } finally {
        process.off("SIGINT", onSigint);
      }
    });

  evalCmd
    .command("report")
    .description("Reporte de una corrida (por métrica, tipo de pregunta, repo y lenguaje), o comparación con otra")
    .argument("<corrida>", "id, prefijo del id, last o path de la corrida")
    .option("--compare <otra>", "compara: la corrida del argumento es A (antes) y esta es B (después)")
    .option("--json", "imprimir los datos en JSON")
    .action(async (ref: string, opts: { compare?: string; json?: boolean }) => {
      try {
        const a = await openRun(ref);
        const resultsA = await readResults(a);
        if (!opts.compare) {
          const agg = aggregate(resultsA);
          const state = (await readSummary(a))?.state ?? null;
          console.log(opts.json ? JSON.stringify({ meta: a.meta, state, aggregate: agg }, null, 2) : formatReport(a.meta, state, agg, { worst: 8 }));
          return;
        }
        const b = await openRun(opts.compare);
        const cmp = compareRuns({ meta: a.meta, results: resultsA }, { meta: b.meta, results: await readResults(b) });
        console.log(opts.json ? JSON.stringify({ a: a.meta, b: b.meta, comparison: cmp }, null, 2) : formatComparison(cmp, a.meta, b.meta));
      } catch (err) {
        return fail(err);
      }
    });

  evalCmd
    .command("rejudge")
    .description("Vuelve a calificar con el juez las respuestas de una corrida contra el dataset actual (sin volver a preguntarle al agente)")
    .argument("<corrida>", "id, prefijo del id, last o path de la corrida")
    .option("--dataset <ruta>", "dataset corregido (default: el de la corrida)")
    .option("--only-unjudged", "solo las respuestas que el juez no pudo calificar")
    .option("--concurrency <n>", "calificaciones en paralelo (default 4)", positiveInt)
    .option("--yes", "no preguntar antes de gastar")
    .action(async (ref: string, opts: { dataset?: string; concurrency?: number; onlyUnjudged?: boolean; yes?: boolean }) => {
      try {
        const run = await openRun(ref);
        const dataset = await loadOrExit(opts.dataset ?? run.meta.dataset.target);
        if (!dataset) return;
        const results = (await readResults(run)).filter((r) => r.status === "ok" && (!opts.onlyUnjudged || !r.judge?.verdict));
        const config = run.meta.config;
        const estimate = estimateRun({ tasks: results.length, agent: { provider: "ollama", model: "-" }, judge: { provider: config.judge.provider, model: config.judge.model }, flex: config.flex });
        console.log(`Corrida ${run.id}: ${results.length} respuestas para calificar de nuevo con ${config.judge.model}${config.flex ? " (Flex)" : ""} · dataset ${dataset.hash}${dataset.hash === run.meta.fingerprint.datasetHash ? " (el mismo que ya usó)" : ` (antes ${run.meta.fingerprint.datasetHash})`}`);
        console.log(`Costo estimado: ${estimate.judge ? `≈ ${usd(estimate.judge.mean)} (hasta ${usd(estimate.judge.high)})` : "desconocido"} · el agente no se vuelve a llamar`);
        if (!(await confirm(opts.yes, "¿Calificar de nuevo? (s/N) "))) return;
        const out = await rejudgeRun({
          run,
          dataset,
          ...(opts.concurrency ? { concurrency: opts.concurrency } : {}),
          ...(opts.onlyUnjudged ? { onlyUnjudged: true } : {}),
          onEvent: (e) => {
            const now = e.result.metrics?.judge?.score ?? null;
            const mark = e.previousScore === now ? "" : ` (antes ${e.previousScore ?? "—"})`;
            process.stderr.write(`  [${e.done}/${e.total}] ${e.result.caseId}#${e.result.rep} · puntaje ${now ?? "sin juzgar"}${mark}\n`);
          },
        });
        if (out.skipped.length > 0) console.log(`Casos que ya no están en el dataset (sin tocar): ${out.skipped.join(", ")}`);
        console.log(`\nCalificación nueva: ${usd(out.spentUsd)}\n`);
        console.log(formatReport(run.meta, (await readSummary(run))?.state ?? null, aggregate(out.results)));
      } catch (err) {
        return fail(err);
      }
    });

  evalCmd
    .command("calibrate")
    .description("Calibra al juez: genera respuestas para calificar a mano y, ya calificadas, mide cuánto coincide el juez")
    .argument("<corrida>", "id, prefijo del id, last o path de la corrida")
    .option("--n <n>", "cuántas respuestas calificar", positiveInt, 15)
    .option("--from <corridas...>", "elegir también de estas corridas (mismo juez y dataset) los puntajes que a la corrida le faltan")
    .option("--judge-model <modelo>", "calificar también con otro juez las mismas respuestas, para comparar jueces")
    .addOption(new Option("--judge-effort <nivel>", "esfuerzo de ese juez").choices(["low", "medium", "high", "xhigh", "max"]).default(DEFAULT_JUDGE_EFFORT))
    .option("--yes", "no preguntar antes de gastar (solo con --judge-model)")
    .action(async (ref: string, opts: { n: number; from?: string[]; judgeModel?: string; judgeEffort: Effort; yes?: boolean }) => {
      try {
        await calibrate(ref, opts);
      } catch (err) {
        return fail(err);
      }
    });
}

function buildConfig(opts: RunCliOptions): RunConfig {
  const provider = opts.provider;
  const model = opts.model ?? DEFAULT_MODELS[provider];
  const all = ALL_TOOLS.map((t) => t.name);
  const tools = opts.tools
    ? opts.tools
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t) => (t.startsWith("code_") ? t : `code_${t}`))
    : TOOLS.map((t) => t.name);
  const unknown = tools.filter((t) => !all.includes(t));
  if (unknown.length > 0) throw new InvalidArgumentError(`--tools: ${unknown.join(", ")} no existen. Las que hay: ${all.map((t) => t.replace(/^code_/, "")).join(", ")}`);
  const judgeProvider = opts.judgeProvider ?? inferProvider(opts.judgeModel);
  return {
    name: opts.name ?? defaultName(model, opts),
    set: opts.set,
    repeat: opts.repeat,
    agent: {
      provider,
      model,
      effort: opts.effort ?? (modelFeatures(provider, model).effort ? DEFAULT_EFFORT : null),
      mapTokens: opts.mapTokens ?? DEFAULT_ASK_MAP_TOKENS[provider],
      tools: all.filter((t) => tools.includes(t)),
      limits: DEFAULT_ASK_LIMITS,
      ...(tools.includes("code_search_semantic") ? { semantic: { mode: opts.semanticMode, model: semanticModel(opts.embedModel) } } : {}),
    },
    judge: { provider: judgeProvider, model: opts.judgeModel, effort: modelFeatures(judgeProvider, opts.judgeModel).effort ? opts.judgeEffort : null },
    flex: opts.flex,
    concurrency: opts.concurrency ?? (provider === "ollama" ? 1 : 3),
    budgetUsd: opts.budget ?? null,
  };
}

function semanticModel(id: string): string {
  if (!parseEmbedderId(id)) throw new InvalidArgumentError(`--embed-model ${id}: el formato es ollama:<modelo> u openai:<modelo>[@dimensiones]`);
  return id;
}

/** "gpt-5-nano-nomap-grep+read_file": what differs from the defaults, readable in the run's id. */
function defaultName(model: string, opts: RunCliOptions): string {
  const parts = [model];
  if (opts.mapTokens === 0) parts.push("nomap");
  else if (opts.mapTokens !== undefined) parts.push(`map${opts.mapTokens}`);
  if (opts.tools) parts.push(opts.tools.replace(/code_/g, "").replace(/,/g, "+"));
  if (opts.effort) parts.push(opts.effort);
  return parts.join("-");
}

async function loadOrExit(target: string): Promise<Dataset | null> {
  try {
    return await loadDataset(target);
  } catch (err) {
    fail(err);
    return null;
  }
}

function fail(err: unknown): void {
  if (err instanceof DatasetError || err instanceof EvalSetupError || err instanceof InvalidArgumentError) {
    console.error(`\nError: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  throw err;
}

/** One line per finished answer: case, score, locations touched, citations, cost, time. */
function progressLine(r: CaseResult, done: number, total: number, spent: number): string {
  const head = `  [${String(done).padStart(String(total).length)}/${total}] ${r.caseId}#${r.rep}`;
  if (r.status === "error") return `${head} · ERROR ${r.error}`;
  const m = r.metrics;
  if (!m) return head;
  const score = m.judge ? `puntaje ${m.judge.score}` : `sin juzgar (${r.judge?.error ?? "?"})`;
  const loc = m.locations.total > 0 ? ` · tocó ${m.locations.touched.length}/${m.locations.total}` : "";
  const agentUsd = m.cost.agentUsd ?? 0;
  const judgeUsd = m.cost.judgeUsd ?? 0;
  return `${head} · ${score}${loc} · citas ${m.citations.valid}✓${m.citations.invalid ? ` ${m.citations.invalid}✗` : ""} · ${m.behavior.toolCalls} tools · ${usd(agentUsd + judgeUsd)} · ${(m.time.agentMs / 1000).toFixed(0)} s · total ${usd(spent)}`;
}

/** What previous runs actually spent per answer, by agent and by judge model (for the estimate). */
async function costHistory(): Promise<{ agent: PastCost[]; judge: PastCost[] }> {
  const agent: PastCost[] = [];
  const judge: PastCost[] = [];
  for (const { meta, results } of await allPreviousResults()) {
    for (const r of results) {
      if (r.status !== "ok" || !r.metrics) continue;
      const flex = meta.config.flex === true;
      if (r.metrics.cost.agentUsd !== null) agent.push({ provider: meta.config.agent.provider, model: meta.config.agent.model, usd: r.metrics.cost.agentUsd, flex });
      if (r.metrics.cost.judgeUsd !== null && r.judge?.attempts) judge.push({ provider: meta.config.judge.provider, model: meta.config.judge.model, usd: r.metrics.cost.judgeUsd, flex });
    }
  }
  return { agent, judge };
}

/**
 * `eval calibrate`: first time, writes `<run>/calibration.yaml` (blind) for the person to fill in,
 * plus `calibration-key.json` with where each answer comes from; when filled, compares their grades
 * with the judge's verdicts (and, with --judge-model, with another judge that grades the same
 * answers; its verdicts are saved so they are paid only once).
 *
 * `--from`: a good run has few bad answers (the baseline has no 0 at all), and agreement measured
 * only on good answers says nothing about whether the judge catches a wrong one. Other runs can
 * lend the scores this one lacks, but only if their verdicts mean the same: same judge model, judge
 * prompt and dataset; otherwise it is an error.
 */
async function calibrate(ref: string, opts: { n: number; from?: string[]; judgeModel?: string; judgeEffort: Effort; yes?: boolean }): Promise<void> {
  const run = await openRun(ref);
  const file = path.join(run.dir, "calibration.yaml");
  const keyFile = path.join(run.dir, "calibration-key.json");
  const exists = await fs.stat(file).then(() => true, () => false);
  if (!exists) {
    const dataset = await loadDataset(run.meta.dataset.target);
    if (dataset.hash !== run.meta.fingerprint.datasetHash) process.stderr.write("! El dataset cambió desde la corrida: los hechos que vas a ver pueden no ser los que vio el juez.\n");
    const extra: CalibrationCandidate[] = [];
    for (const other of await Promise.all((opts.from ?? []).map((r) => openRun(r)))) {
      const differs = [
        other.meta.config.judge.model !== run.meta.config.judge.model && "modelo del juez",
        other.meta.fingerprint.judgePromptHash !== run.meta.fingerprint.judgePromptHash && "prompt del juez",
        other.meta.fingerprint.datasetHash !== run.meta.fingerprint.datasetHash && "dataset",
      ].filter(Boolean);
      if (differs.length > 0) throw new Error(`--from ${other.id}: distinto ${differs.join(", ")} que ${run.id}; sus puntajes no son comparables`);
      if (other.id !== run.id) extra.push(...(await readResults(other)).map((result) => ({ run: other.id, result })));
    }
    const main = (await readResults(run)).map((result) => ({ run: run.id, result }));
    const items = selectForCalibration(main, selectCases(dataset, "all"), opts.n, { extra });
    await writeCalibrationFile(file, items);
    await fs.writeFile(keyFile, `${JSON.stringify(calibrationKey(items), null, 2)}\n`);
    const scores = [0, 1, 2].map((s) => `${s}: ${items.filter((it) => verdictOf(it, [...main, ...extra])?.score === s).length}`);
    const borrowed = items.filter((it) => it.run !== run.id).length;
    console.log(`Escribí ${items.length} respuestas para calificar en:\n  ${file}\n`);
    console.log(`Por puntaje del juez (no lo mires antes de calificar si no querés sesgarte): ${scores.join(" · ")}${borrowed > 0 ? ` · ${borrowed} de otras corridas` : ""}`);
    console.log(`\nCompletá "grade" en cada una (las instrucciones están arriba del archivo) y volvé a correr:\n  pnpm codegraph eval calibrate ${run.id}`);
    return;
  }
  const key = await fs.readFile(keyFile, "utf8").then((t) => JSON.parse(t) as CalibrationKey, () => undefined);
  const { items, problems } = await readCalibrationFile(file, { key, defaultRun: run.id });
  if (problems.length > 0) {
    console.log(`Calificadas ${items.length}; faltan o tienen valores inválidos ${problems.length}:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
    if (items.length === 0) return;
  }
  const sources = new Map<string, CaseResult[]>();
  for (const id of new Set(items.map((it) => it.run))) sources.set(id, await readResults(id === run.id ? run : await openRun(id)));
  const candidates = [...sources].flatMap(([id, rs]) => rs.map((result) => ({ run: id, result })));
  const runVerdicts = new Map<string, Verdict>();
  for (const it of items) {
    const v = verdictOf(it, candidates);
    if (v) runVerdicts.set(it.ref, v);
  }
  console.log(formatAgreement(`Juez de la corrida (${run.meta.config.judge.model})`, agreement(items, runVerdicts)));

  if (opts.judgeModel) {
    const other = await otherJudgeVerdicts(run, items, opts);
    if (other) console.log(`\n${formatAgreement(`Otro juez (${opts.judgeModel})`, agreement(items, other))}`);
  }
}

/** The judge's verdict on a calibration answer, looked up in the run it comes from. */
function verdictOf(it: { run: string; caseId: string; rep: number }, candidates: readonly { run: string; result: CaseResult }[]): Verdict | undefined {
  return candidates.find((c) => c.run === it.run && c.result.caseId === it.caseId && c.result.rep === it.rep)?.result.judge?.verdict ?? undefined;
}

/**
 * Grades the calibration answers with another judge (cached in the run folder: paid once). The cache
 * is keyed by the answer (`answerId`), not by the file's ref, which changes if the file is rewritten.
 */
async function otherJudgeVerdicts(
  run: RunHandle,
  items: Awaited<ReturnType<typeof readCalibrationFile>>["items"],
  opts: { judgeModel?: string; judgeEffort: Effort; yes?: boolean },
): Promise<Map<string, Verdict> | null> {
  const model = opts.judgeModel as string;
  const cacheFile = path.join(run.dir, `calibration-${model}.json`);
  const cached = new Map<string, Verdict>(Object.entries(await fs.readFile(cacheFile, "utf8").then((t) => JSON.parse(t) as Record<string, Verdict>, () => ({}))));
  const missing = items.filter((it) => !cached.has(answerId(it)));
  if (missing.length > 0) {
    const provider = inferProvider(model);
    const flex = run.meta.config.flex === true;
    const estimate = estimateRun({ tasks: missing.length, agent: { provider: "ollama", model: "-" }, judge: { provider, model }, flex });
    console.log(`\n${missing.length} respuestas para el juez ${model}: ${estimate.judge ? `≈ ${usd(estimate.judge.mean)}` : "costo desconocido"}`);
    if (!(await confirm(opts.yes, "¿Calificarlas? (s/N) "))) return null;
    const client = clientForProvider(provider, { flex });
    await client.prepare?.(model);
    for (const it of missing) {
      const c = { id: it.caseId, repo: "", set: "dev" as const, type: it.type as never, question: it.question, tags: [], confidence: "high" as const, expected: { locations: [], facts: it.facts, forbidden: it.forbidden } };
      const r = await judgeAnswer({ client, config: { provider, model, effort: modelFeatures(provider, model).effort ? opts.judgeEffort : null }, case: c, answer: it.answer });
      if (r.verdict) cached.set(answerId(it), r.verdict);
      else process.stderr.write(`  ! ${it.ref}: ${r.error}\n`);
      process.stderr.write(`  ${it.ref} · ${r.verdict ? `puntaje ${r.verdict.score}` : "sin juzgar"} · ${usd(r.costUsd)}\n`);
    }
    await fs.writeFile(cacheFile, `${JSON.stringify(Object.fromEntries(cached), null, 2)}\n`);
  }
  // agreement() pairs by the file's ref.
  return new Map(items.flatMap((it) => {
    const v = cached.get(answerId(it));
    return v ? [[it.ref, v] as const] : [];
  }));
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("tiene que ser un entero >= 1");
  return n;
}

function nonNegativeInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new InvalidArgumentError("tiene que ser un entero >= 0");
  return n;
}

function positiveNumber(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError("tiene que ser un número > 0");
  return n;
}

