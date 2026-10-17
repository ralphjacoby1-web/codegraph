/**
 * `codegraph index <repo>` — phase 5 debug command.
 *
 * - Default: (re)indexes the repo incrementally and prints what changed and how long each stage took.
 * - `--rebuild`: ignores the extraction cache and parses everything again.
 * - `--stats`: READS the index (no indexing): snapshots, recent runs, files by status, graph sizes.
 * - `--verify`: recomputes everything in memory (like `codegraph refs`) and checks that the store
 *   returns exactly the same symbols and resolved references.
 */
import fs from "node:fs";
import {
  extractRepoReferences,
  indexRepo,
  openIndex,
  type IndexResult,
  type IndexRunStats,
} from "@codegraph/core";
import type { Command } from "commander";

type IndexCommandOptions = { rebuild?: boolean; json?: boolean; stats?: boolean; verify?: boolean };

export function registerIndexCommand(program: Command): void {
  program
    .command("index")
    .description("Indexa el repo en SQLite (incremental) o inspecciona el índice existente")
    .argument("<repo>", "path local o URL del repo")
    .option("--rebuild", "ignora el caché de extracciones y reparsea todo")
    .option("--stats", "solo lee el índice: snapshots, corridas, archivos y tamaño del grafo")
    .option("--verify", "compara lo guardado con un cálculo en memoria (como `refs`)")
    .option("--json", "salida JSON cruda")
    .action(async (repo: string, opts: IndexCommandOptions) => {
      if (opts.stats) return printStats(repo, opts.json ?? false);
      if (opts.verify) return verify(repo);
      const result = await indexRepo(repo, { rebuild: opts.rebuild ?? false });
      console.log(opts.json ? JSON.stringify(result, null, 2) : formatResult(result));
    });
}

// ---- formatting helpers -------------------------------------------------------------------------

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}

function megabytes(file: string): string {
  const size = ["", "-journal"].reduce((sum, suffix) => {
    try {
      return sum + fs.statSync(file + suffix).size;
    } catch {
      return sum;
    }
  }, 0);
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function commitLabel(commit: string, dirty: boolean): string {
  if (commit === "") return "(sin git)";
  return `${commit.slice(0, 8)} · ${dirty ? "con cambios sin commitear" : "limpio"}`;
}

function n(value: number): string {
  return value.toLocaleString("es-AR");
}

function runLines(run: IndexRunStats): string[] {
  const total = run.filesNew + run.filesChanged + run.filesUnchanged;
  return [
    `Archivos: ${n(total)} · nuevos ${n(run.filesNew)} · cambiados ${n(run.filesChanged)} · sin cambios ${n(run.filesUnchanged)} · ` +
      `borrados ${n(run.filesDeleted)} · fallidos ${n(run.filesFailed)}`,
    run.upToDate
      ? "Parseados: 0 · el índice ya estaba al día (no se resolvió ni se escribió nada)"
      : `Parseados: ${n(run.filesParsed)} (${n(total - run.filesParsed - run.filesFailed)} desde el caché por hash)`,
    `Símbolos: ${n(run.symbolCount)} · Referencias: ${n(run.referenceCount)}`,
    `Tiempo:   escanear ${seconds(run.scanMs)} · extraer ${seconds(run.extractMs)} · resolver ${seconds(run.resolveMs)} · ` +
      `ranking ${seconds(run.rankMs)} · escribir ${seconds(run.writeMs)} · total ${seconds(run.totalMs)}`,
  ];
}

function formatResult(r: IndexResult): string {
  const lines = [
    `Repo:     ${r.repo.repoId}${r.repo.kind === "url" ? `  (${r.repo.location})` : ""}`,
    `Commit:   ${commitLabel(r.commit, r.dirty)}`,
    `Base:     ${r.dbPath} · ${megabytes(r.dbPath)}`,
    "",
    ...runLines(r.run),
  ];
  if (r.resolverChanged) {
    lines.push(
      "",
      `Las reglas de resolución cambiaron (resolver v${r.resolverChanged.from} → v${r.resolverChanged.to}): ` +
        "se volvieron a resolver todas las referencias desde el caché, sin parsear lo que no cambió.",
    );
  }
  if (r.rankOnly) {
    lines.push("", "Los archivos no cambiaron: solo se recalculó el ranking (cambió RANK_VERSION).");
  }
  if (r.recoveredFromCorruption) {
    lines.push("", "Aviso: la base estaba dañada; se borró y se reindexó todo desde cero.");
  }
  if (r.failures.length > 0) {
    lines.push("", "Fallos:");
    for (const f of r.failures.slice(0, 20)) lines.push(`  ${f.path}: ${f.message}`);
  }
  return lines.join("\n");
}

// ---- --stats ------------------------------------------------------------------------------------

async function printStats(repo: string, json: boolean): Promise<void> {
  const index = await openIndex(repo);
  try {
    const { reader, store } = index;
    const [snapshots, runs, files, symbolEdges, fileEdges] = await Promise.all([
      store.listSnapshots(index.repo.repoId),
      store.runs(index.repo.repoId, 5),
      reader.files(),
      reader.symbolGraph(),
      reader.fileGraph(),
    ]);
    if (json) {
      console.log(JSON.stringify({ snapshot: reader.info, snapshots, runs, dbPath: index.dbPath }, null, 2));
      return;
    }
    const byStatus = new Map<string, number>();
    for (const f of files) byStatus.set(f.status, (byStatus.get(f.status) ?? 0) + 1);
    const info = reader.info;
    const lines = [
      `Repo:     ${info.repoId}`,
      `Commit:   ${commitLabel(info.commit, info.dirty)} · indexado ${info.indexedAt} · extractor v${info.extractorVersion} · resolver v${info.resolverVersion}`,
      `Base:     ${index.dbPath} · ${megabytes(index.dbPath)}`,
      "",
      `Archivos: ${n(info.fileCount)} (${[...byStatus].map(([s, c]) => `${s} ${n(c)}`).join(" · ")})`,
      `Símbolos: ${n(info.symbolCount)} · Referencias: ${n(info.referenceCount)}`,
      `Grafo:    ${n(symbolEdges.length)} aristas símbolo→símbolo · ${n(fileEdges.length)} aristas archivo→archivo`,
      "",
      `Snapshots guardados (${snapshots.length}):`,
      ...snapshots.map((s) => `  ${commitLabel(s.commit, s.dirty)} · ${s.indexedAt} · ${n(s.symbolCount)} símbolos · ${n(s.referenceCount)} refs`),
      "",
      "Últimas corridas:",
      ...runs.map(
        (r) =>
          `  ${r.startedAt} · ${r.upToDate ? "al día" : `parseados ${n(r.filesParsed)}`} · ` +
          `nuevos ${r.filesNew} cambiados ${r.filesChanged} borrados ${r.filesDeleted} · total ${seconds(r.totalMs)}`,
      ),
    ];
    console.log(lines.join("\n"));
  } finally {
    await index.store.close();
  }
}

// ---- --verify -----------------------------------------------------------------------------------

/** JSON with sorted keys, so two equal objects built in different key order compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/** Items of `a` missing from `b`, counting duplicates (multiset difference). */
function missing(a: readonly string[], b: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const x of b) counts.set(x, (counts.get(x) ?? 0) + 1);
  const out: string[] = [];
  for (const x of a) {
    const c = counts.get(x) ?? 0;
    if (c > 0) counts.set(x, c - 1);
    else out.push(x);
  }
  return out;
}

async function verify(repo: string): Promise<void> {
  const index = await openIndex(repo);
  try {
    const memory = await extractRepoReferences(index.repoPath);
    const stored = { symbols: await index.reader.allSymbols(), references: await index.reader.allReferences() };
    const sets = {
      symbols: [memory.symbols.flatMap((f) => f.symbols).map(canonical), stored.symbols.map(canonical)] as const,
      referencias: [memory.references.map(canonical), stored.references.map(canonical)] as const,
    };
    let ok = true;
    for (const [label, [inMemory, inStore]] of Object.entries(sets)) {
      const onlyMemory = missing(inMemory, inStore);
      const onlyStore = missing(inStore, inMemory);
      const same = onlyMemory.length === 0 && onlyStore.length === 0;
      ok &&= same;
      console.log(
        `${label.padEnd(12)} memoria ${n(inMemory.length)} · índice ${n(inStore.length)} · ` +
          (same ? "idénticos ✓" : `solo en memoria ${onlyMemory.length} · solo en el índice ${onlyStore.length} ✗`),
      );
      for (const x of [...onlyMemory.slice(0, 3)]) console.log(`  - memoria: ${x.slice(0, 200)}`);
      for (const x of [...onlyStore.slice(0, 3)]) console.log(`  - índice:  ${x.slice(0, 200)}`);
    }
    if (!ok) {
      console.log("\nSi el repo cambió después del último `codegraph index`, las diferencias son esperables: reindexá y verificá de nuevo.");
      process.exitCode = 1;
    }
  } finally {
    await index.store.close();
  }
}
