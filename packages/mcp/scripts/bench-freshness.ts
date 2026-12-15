/**
 * What keeping the index up to date costs (see `src/freshness.ts`), measured on a CLONE of a repo in
 * a temporary directory: neither the repo nor its index is touched.
 *
 *   node node_modules/tsx/dist/cli.mjs packages/mcp/scripts/bench-freshness.ts <git repo> <file to edit> <symbol>
 *
 * - without changes: the fingerprint alone, and a code_get_symbol with automatic indexing off, within
 *   the interval (no check) and checking on every call;
 * - with one changed file: what the first call takes and whether it is stale, when the new index is
 *   in use, and how the calls made meanwhile do;
 * - the same re-index in THIS process: how long it blocks everything else;
 * - reads while another process runs up-to-date re-indexes, which read and write the live database:
 *   nonstop reads, the worst case for both sides (a model pauses between calls).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { indexRepo, workingTreeFingerprint } from "@codegraph/core";
import { createCodegraphServer, reindex, reindexInChild, type FreshnessOptions } from "../src/index.ts";

const [source, file, symbol] = process.argv.slice(2);
if (!source || !file || !symbol) {
  console.error("uso: bench-freshness.ts <repo git> <archivo a editar> <símbolo>");
  process.exit(2);
}

const ms = (n: number) => `${Math.round(n)} ms`;
const summary = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return `mediana ${ms(sorted[Math.floor(sorted.length / 2)] ?? 0)}, peor ${ms(sorted.at(-1) ?? 0)} (n=${values.length})`;
};
async function time<T>(work: () => Promise<T>): Promise<[number, T]> {
  const started = performance.now();
  const value = await work();
  return [performance.now() - started, value];
}
async function repeat(n: number, work: () => Promise<unknown>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((await time(work))[0]);
  return out;
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-bench-"));
const repo = path.join(dir, "repo");
const dbPath = path.join(dir, "index.db");
const edit = () => fs.appendFile(path.join(repo, file), "\n");

async function connect(autoIndex: FreshnessOptions | null) {
  const codegraph = await createCodegraphServer({ repo, dbPath, autoIndex, log: () => undefined });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await codegraph.server.connect(serverSide);
  const client = new Client({ name: "bench", version: "0.0.0" });
  await client.connect(clientSide);
  return {
    codegraph,
    async call(): Promise<{ text: string; isError: boolean }> {
      const r = await client.callTool({ name: "code_get_symbol", arguments: { symbol } });
      return { text: (r.content as { text: string }[])[0]?.text ?? "", isError: r.isError === true };
    },
    async close() {
      await codegraph.freshness?.idle();
      await client.close();
      await codegraph.close();
    },
  };
}

try {
  execFileSync("git", ["-c", "core.longpaths=true", "clone", "--quiet", "--no-hardlinks", path.resolve(source), repo], { stdio: ["ignore", "ignore", "ignore"] });
  const [firstMs, first] = await time(() => indexRepo(repo, { dbPath }));
  console.log(`${path.basename(path.resolve(source))}: ${first.run.filesNew} archivos, primer indexado ${ms(firstMs)}`);

  console.log("\nSin cambios");
  console.log(`  huella: ${summary(await repeat(10, () => workingTreeFingerprint(repo)))}`);
  for (const [label, options] of [
    ["code_get_symbol, AUTO_INDEX=off", null],
    ["code_get_symbol, dentro del intervalo", { intervalMs: 3_600_000, waitMs: 60_000 }],
    ["code_get_symbol, comprobando en cada llamada", { intervalMs: 0, waitMs: 60_000 }],
  ] as const) {
    const server = await connect(options);
    const [warmMs] = await time(server.call);
    console.log(`  ${label}: ${summary(await repeat(10, server.call))}; la primera ${ms(warmMs)}`);
    await server.close();
  }

  console.log("\nUn archivo cambiado, con los valores por defecto (proceso hijo, espera hasta 3 s)");
  const server = await connect({ intervalMs: 0 });
  await server.call();
  await server.codegraph.freshness?.idle();
  for (let round = 1; round <= 3; round++) {
    await edit();
    const started = performance.now();
    const [callMs, answer] = await time(server.call);
    const during: number[] = [];
    let errors = answer.isError ? 1 : 0;
    let stale = answer.text.includes("being updated");
    const firstStale = stale;
    while (stale) {
      const [t, r] = await time(server.call);
      during.push(t);
      if (r.isError) errors++;
      stale = r.text.includes("being updated");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    console.log(
      `  ${round}: la primera llamada ${ms(callMs)}${firstStale ? " (con nota)" : " (ya con el índice nuevo)"}; índice nuevo en uso a los ${ms(performance.now() - started)}` +
        (during.length > 0 ? `; llamadas mientras tanto: ${summary(during)}, errores ${errors}` : `; errores ${errors}`),
    );
  }

  console.log("\nEl mismo reindexado en este proceso (lo que se evita)");
  await edit();
  let last = performance.now();
  let blocked = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    blocked = Math.max(blocked, now - last);
    last = now;
  }, 10);
  const [inProcessMs] = await time(() => reindex(repo, { dbPath }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  clearInterval(ticker);
  console.log(`  ${ms(inProcessMs)} en total; el proceso no atendió nada durante ${ms(blocked)} seguidos`);
  await server.close();

  console.log("\nLecturas sin pausa mientras otro proceso reindexa sin cambios (los dos usan la misma base)");
  const reader = await connect(null);
  await reader.call();
  let finished = false;
  const writers = (async () => {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) times.push((await time(() => reindexInChild(repo, { dbPath })))[0]);
    return times;
  })().finally(() => {
    finished = true;
  });
  const reads: number[] = [];
  const failures = new Map<string, number>();
  while (!finished) {
    const [t, r] = await time(reader.call);
    reads.push(t);
    if (r.isError) failures.set(r.text.split("\n")[0] ?? "", (failures.get(r.text.split("\n")[0] ?? "") ?? 0) + 1);
    await new Promise((resolve) => setImmediate(resolve));
  }
  console.log(`  reindexado: ${summary(await writers)}`);
  console.log(`  lecturas: ${summary(reads)}; errores: ${failures.size === 0 ? "ninguno" : JSON.stringify(Object.fromEntries(failures))}`);
  await reader.close();
} finally {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
