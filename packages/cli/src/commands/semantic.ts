/**
 * Phase 11 commands: `codegraph embed` (writes the semantic index) and `codegraph search` (reads it).
 *
 * - `embed <repo>`: cuts the CURRENT index snapshot into chunks, writes them with their keyword index
 *   (BM25) and embeds the ones without a cached vector. Like `index`, it is the only way the semantic
 *   index gets written; it never indexes (it needs `codegraph index` first). With a paid provider it
 *   first estimates the cost and asks (`--yes` skips the question, `--dry-run` only estimates,
 *   `--max-usd` stops before spending more). Ctrl+C stops between batches; the next run resumes.
 * - `search <repo> "<query>"`: the same search code_search_semantic does, with the ranks of each
 *   ranking, the scores and the timings (opening = loading vectors into memory, embedding the query,
 *   ranking). Debug command of the phase: it shows WHY each result came out.
 */
import {
  embedRepo,
  openIndex,
  openSemanticIndex,
  readIndexedFile,
  SEARCH_MODES,
  SemanticIndexNotFoundError,
  type EmbedProgress,
  type EmbedResult,
  type SearchMode,
  type SemanticSearchResult,
} from "@codegraph/core";
import { createEmbedder, EMBED_PROVIDERS, embedderFactory, EmbedError, embedSpecFromEnv, type EmbedProvider } from "@codegraph/embeddings";
import type { Command } from "commander";
import { confirm } from "../shared.ts";

type EmbedCliOptions = {
  provider?: EmbedProvider;
  model?: string;
  dimensions?: string;
  vectors: boolean;
  rebuild?: boolean;
  dryRun?: boolean;
  maxUsd?: string;
  yes?: boolean;
  json?: boolean;
};

type SearchCliOptions = { mode: SearchMode; top: string; path?: string; model?: string; json?: boolean };

export function registerSemanticCommands(program: Command): void {
  program
    .command("embed")
    .description("Arma el índice semántico (chunks + BM25 + vectores) del snapshot actual del índice")
    .argument("<repo>", "path local o URL del repo (ya indexado con codegraph index)")
    .option("--provider <p>", `proveedor de embeddings: ${EMBED_PROVIDERS.join(" | ")} (por defecto CODEGRAPH_EMBED_PROVIDER u ollama)`)
    .option("--model <m>", "modelo de embeddings (ollama: bge-m3; openai: text-embedding-3-small)")
    .option("--dimensions <n>", "con openai: vectores más cortos (text-embedding-3-*)")
    .option("--no-vectors", "solo chunks + BM25, sin llamar a ningún modelo")
    .option("--rebuild", "reescribe los chunks aunque el snapshot ya esté (los vectores siguen saliendo del caché)")
    .option("--dry-run", "solo cuenta y estima el costo: no escribe ni llama a ningún modelo")
    .option("--max-usd <usd>", "no gastar más que esto (lo que falte queda pendiente para la próxima)")
    .option("--yes", "no preguntar antes de gastar")
    .option("--json", "salida JSON cruda")
    .action(async (repo: string, opts: EmbedCliOptions) => {
      try {
        await embedCommand(repo, opts);
      } catch (err) {
        fail(err);
      }
    });

  program
    .command("search")
    .description("Busca en el índice semántico (lo mismo que code_search_semantic, con rankings y tiempos)")
    .argument("<repo>", "path local o URL del repo")
    .argument("<query>", "qué hace el código que buscás, en palabras")
    .option("--mode <m>", `${SEARCH_MODES.join(" | ")}`, "hybrid")
    .option("--top <n>", "cuántos resultados", "8")
    .option("--path <dir>", "solo resultados en este archivo o directorio")
    .option("--model <id>", "id del modelo de vectores a usar si hay varios (p. ej. ollama:bge-m3)")
    .option("--json", "salida JSON cruda")
    .action(async (repo: string, query: string, opts: SearchCliOptions) => {
      try {
        await searchCommand(repo, query, opts);
      } catch (err) {
        fail(err);
      }
    });
}

async function embedCommand(repo: string, opts: EmbedCliOptions): Promise<void> {
  const fromEnv = embedSpecFromEnv();
  const provider = opts.provider ?? fromEnv.provider;
  if (!EMBED_PROVIDERS.includes(provider)) throw new EmbedError("bad-model", `--provider ${provider}: tiene que ser ${EMBED_PROVIDERS.join(" u ")}.`);
  const embedder = opts.vectors
    ? createEmbedder({
        provider,
        ...(opts.model ? { model: opts.model } : provider === fromEnv.provider && fromEnv.model ? { model: fromEnv.model } : {}),
        ...(opts.dimensions ? { dimensions: Number(opts.dimensions) } : {}),
      })
    : null;

  // A paid model: estimate first and ask.
  let maxTokens: number | undefined;
  if (embedder && embedder.pricePerMillionTokens > 0 && !opts.dryRun) {
    const estimate = await embedRepo(repo, { embedder, dryRun: true });
    const usd = (estimate.vectors.estimatedTokens / 1e6) * embedder.pricePerMillionTokens;
    console.log(
      `${embedder.id}: faltan ${n(estimate.vectors.pending)} textos (≈ ${n(estimate.vectors.estimatedTokens)} tokens, estimado alto) · ` +
        `≈ US$ ${usd.toFixed(4)} a US$ ${embedder.pricePerMillionTokens} por millón`,
    );
    if (estimate.vectors.pending > 0 && !(await confirm(opts.yes, `¿Embeber por ≈ US$ ${usd.toFixed(4)}? (s/N) `))) return;
    if (opts.maxUsd) maxTokens = (Number(opts.maxUsd) / embedder.pricePerMillionTokens) * 1e6;
  }

  const controller = new AbortController();
  const onSigint = () => {
    if (controller.signal.aborted) process.exit(130);
    console.error("\nCortando después del lote en curso (Ctrl+C de nuevo sale ya)…");
    controller.abort();
  };
  process.on("SIGINT", onSigint);
  try {
    const result = await embedRepo(repo, {
      embedder,
      ...(opts.rebuild ? { rebuild: true } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      signal: controller.signal,
      ...(opts.json ? {} : { onProgress: progressPrinter() }),
    });
    if (process.stderr.isTTY) process.stderr.write("\n");
    console.log(opts.json ? JSON.stringify(result, null, 2) : formatEmbed(result));
  } finally {
    process.off("SIGINT", onSigint);
  }
}

function progressPrinter(): (p: EmbedProgress) => void {
  let last = 0;
  return (p) => {
    if (p.stage === "chunked") {
      console.error(`  chunks: ${n(p.chunks)} de ${n(p.files)} archivos`);
      return;
    }
    const now = Date.now();
    if (now - last < 1000 && p.done < p.total) return;
    last = now;
    const line = `  embebiendo: ${n(p.done)}/${n(p.total)} · ${n(p.tokens)} tokens`;
    if (process.stderr.isTTY) process.stderr.write(`\r${line}   `);
    else console.error(line);
  };
}

function formatEmbed(r: EmbedResult): string {
  const s = r.files.skipped;
  const skipped = [`tests ${n(s.test)}`, `generados ${n(s.generated)}`, `grandes ${n(s["too-large"])}`, `secretos ${n(s.secret)}`, `desactualizados ${n(s.stale)}`, `ilegibles ${n(s.unreadable)}`];
  const lines = [
    `Índice semántico de ${r.repoId} @ ${r.commit.slice(0, 8) || "(sin git)"}${r.stoppedBy === "dry-run" ? "  (dry run: no se escribió nada)" : ""}`,
    `  archivos con chunks: ${n(r.files.chunked)} · salteados: ${skipped.join(", ")}`,
    `  chunks: ${n(r.chunks)} (${(r.chunkChars / 1e6).toFixed(1)} M caracteres) · ${r.reusedSnapshot ? "snapshot ya estaba (solo vectores)" : "snapshot nuevo"} · chunker v${r.chunkerVersion}, embed v${r.embedVersion}`,
  ];
  if (r.model) {
    lines.push(
      `  vectores ${r.model}: ${n(r.vectors.cached)} del caché · ${n(r.vectors.embedded)} nuevos · ${n(r.vectors.pending)} pendientes · ` +
        `${n(r.vectors.tokens)} tokens${r.stoppedBy === "dry-run" ? ` (estimado: ${n(r.vectors.estimatedTokens)})` : ""} · US$ ${r.costUsd.toFixed(4)}`,
    );
  } else {
    lines.push("  vectores: no se pidieron (--no-vectors): solo funciona el modo bm25");
  }
  const t = r.timings;
  lines.push(`  tiempos: chunks ${sec(t.chunkMs)} · escritura ${sec(t.writeMs)} · embebido ${sec(t.embedMs)} · total ${sec(t.totalMs)}`);
  if (r.semanticDbBytes > 0) lines.push(`  base: ${r.semanticDbPath} (${(r.semanticDbBytes / 1024 / 1024).toFixed(1)} MB)`);
  if (r.stalePaths.length > 0) lines.push(`  ojo: ${r.stalePaths.length} archivos cambiaron desde el indexado y no entraron (corré codegraph index): ${r.stalePaths.slice(0, 3).join(", ")}${r.stalePaths.length > 3 ? ", …" : ""}`);
  if (r.stoppedBy === "max-tokens") lines.push("  cortado por --max-usd: lo pendiente se embebe en la próxima corrida");
  if (r.stoppedBy === "aborted") lines.push("  interrumpido: lo pendiente se embebe en la próxima corrida");
  return lines.join("\n");
}

async function searchCommand(repo: string, query: string, opts: SearchCliOptions): Promise<void> {
  if (!SEARCH_MODES.includes(opts.mode)) throw new EmbedError("bad-model", `--mode ${opts.mode}: tiene que ser ${SEARCH_MODES.join(", ")}.`);
  const opened = await openIndex(repo);
  try {
    const semantic = await openSemanticIndex(opened, {
      mode: opts.mode,
      embedderFor: embedderFactory(),
      repoLabel: repo,
      ...(opts.model ? { preferModel: opts.model } : process.env.CODEGRAPH_EMBED_MODEL ? { preferModel: process.env.CODEGRAPH_EMBED_MODEL } : {}),
    });
    try {
      const result = await semantic.search(query, { mode: opts.mode, limit: Number(opts.top), ...(opts.path ? { path: opts.path } : {}) });
      if (opts.json) {
        console.log(JSON.stringify({ model: semantic.model, chunkCount: semantic.chunkCount, openMs: semantic.openMs, ...result }, null, 2));
        return;
      }
      const files = new Map((await opened.reader.files()).map((f) => [f.path, f]));
      const body: string[] = [];
      for (const [i, hit] of result.hits.entries()) {
        const c = hit.chunk;
        const ranks = [hit.semanticRank !== null ? `sem #${hit.semanticRank}` : null, hit.keywordRank !== null ? `bm25 #${hit.keywordRank}` : null].filter(Boolean).join(" · ");
        const what = c.name ? `${c.name} (${c.kind})` : c.kind === "module" ? "código de nivel superior" : "contenido";
        body.push(`${String(i + 1).padStart(2)}. ${c.path}:${c.startLine}-${c.endLine}  ${what}${c.parts > 1 ? ` [parte ${c.part}/${c.parts}]` : ""}   ${ranks} · score ${hit.score.toFixed(4)}`);
        const file = files.get(c.path);
        const content = file ? await readIndexedFile(opened, file).catch(() => null) : null;
        const first = content?.lines.slice(c.startLine - 1, Math.min(c.endLine, c.startLine + 2)) ?? [];
        for (const line of first) body.push(`      ${line.length > 110 ? `${line.slice(0, 109)}…` : line}`);
      }
      console.log([`"${query}" · modo ${result.mode}${semantic.model ? ` · ${semantic.model}` : ""}`, "", ...(body.length > 0 ? body : ["(sin resultados)"]), "", searchStats(result, semantic.chunkCount, semantic.openMs)].join("\n"));
    } finally {
      await semantic.close();
    }
  } finally {
    await opened.store.close();
  }
}

function searchStats(r: SemanticSearchResult, chunks: number, openMs: number): string {
  const t = r.timings;
  return [
    `Chunks: ${n(chunks)} · resultados distintos: ${n(r.total)}${r.keywordQuery ? ` · consulta BM25: ${r.keywordQuery.length > 80 ? `${r.keywordQuery.slice(0, 79)}…` : r.keywordQuery}` : ""}`,
    `Tiempos: abrir (chunks + vectores a memoria) ${ms(openMs)} · embeber la consulta ${ms(t.embedMs)} · vectores ${ms(t.semanticMs)} · BM25 ${ms(t.keywordMs)} · búsqueda total ${ms(t.totalMs)}`,
  ].join("\n");
}

function fail(err: unknown): void {
  if (err instanceof EmbedError || err instanceof SemanticIndexNotFoundError || (err instanceof Error && err.name === "IndexNotFoundError")) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  throw err;
}

function n(x: number): string {
  return Math.round(x).toLocaleString("es-AR");
}
function sec(msValue: number): string {
  return `${(msValue / 1000).toFixed(1)} s`;
}
function ms(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}
