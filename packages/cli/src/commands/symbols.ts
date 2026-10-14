/**
 * `codegraph symbols <repo> [file]` — phase 3 debug command.
 *
 * - With a file: its symbols as an outline, indented by container.
 * - Without a file: extracts the whole repo and prints a summary (by kind, by language,
 *   partial files, failures, total time).
 */
import { performance } from "node:perf_hooks";
import {
  extractRepoSymbols,
  extractSymbols,
  parseFile,
  resolveRepo,
  type CodeSymbol,
  type ExtractionStatus,
  type FileSymbols,
  type RepoSymbols,
} from "@codegraph/core";
import type { Command } from "commander";
import { findRepoFile, formatLineRange } from "../shared.ts";

type SymbolsOptions = { json?: boolean };

const STATUS_LABELS: Record<ExtractionStatus, string> = {
  complete: "completo",
  partial: "PARCIAL (errores de sintaxis)",
  unsupported: "sin gramática: no se extraen símbolos",
};

export function registerSymbolsCommand(program: Command): void {
  program
    .command("symbols")
    .description("Extrae las definiciones (clases, funciones, métodos…) de un archivo o de todo el repo")
    .argument("<repo>", "path local o URL del repo")
    .argument("[archivo]", "path del archivo, relativo al repo (sin archivo: resumen del repo entero)")
    .option("--json", "salida JSON cruda")
    .action(async (repo: string, file: string | undefined, opts: SymbolsOptions) => {
      if (file) {
        const { repo: resolved, entry } = await findRepoFile(repo, file);
        const result = extractSymbols(await parseFile(resolved.path, entry));
        console.log(opts.json ? JSON.stringify(result, null, 2) : formatOutline(result));
        return;
      }

      const resolved = await resolveRepo(repo);
      const started = performance.now();
      const result = await extractRepoSymbols(resolved.path);
      const seconds = (performance.now() - started) / 1000;
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const header = `Repo: ${resolved.url ?? resolved.path}${resolved.commit ? ` @ ${resolved.commit.slice(0, 8)}` : ""}`;
      console.log(`${header}\n\n${formatSummary(result, seconds)}`);
    });
}

/**
 * One file's outline. Each symbol takes two or three lines:
 *   + kind name [lines]        ("+" = exported / public)
 *       signature
 *       » doc
 * Members are indented under their container.
 */
function formatOutline(result: FileSymbols): string {
  const count = result.symbols.length;
  const out = [
    `${result.path} · ${result.language ?? "desconocido"} · ${count} ${count === 1 ? "símbolo" : "símbolos"} · ${STATUS_LABELS[result.status]}`,
  ];
  if (count === 0) return out.join("\n");
  out.push("(+ = exportado / público)", "");

  // Depth of each symbol = number of containers above it.
  const byId = new Map(result.symbols.map((s) => [s.id, s]));
  const depthOf = (symbol: CodeSymbol): number => {
    const parent = symbol.containerId ? byId.get(symbol.containerId) : undefined;
    return parent ? depthOf(parent) + 1 : 0;
  };
  const kindWidth = Math.max(...result.symbols.map((s) => s.kind.length));

  for (const symbol of result.symbols) {
    const pad = "    ".repeat(depthOf(symbol));
    const marker = symbol.exported ? "+" : " ";
    out.push(`${pad}${marker} ${symbol.kind.padEnd(kindWidth)}  ${symbol.name}  ${formatLineRange(symbol.range)}`);
    out.push(`${pad}      ${symbol.signature}`);
    if (symbol.doc) out.push(`${pad}      » ${symbol.doc}`);
  }
  return out.join("\n");
}

/** Counts items by a key and returns "key n · key n" sorted by count, descending. */
function countLine<T>(items: readonly T[], key: (item: T) => string, suffix?: (key: string) => string): string {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return sorted.map(([k, n]) => `${k} ${n}${suffix ? suffix(k) : ""}`).join(" · ") || "-";
}

/** Whole-repo summary. */
function formatSummary(result: RepoSymbols, seconds: number): string {
  const { files, failures } = result;
  const symbols = files.flatMap((f) => f.symbols);
  const byStatus = (status: ExtractionStatus) => files.filter((f) => f.status === status);
  const partial = byStatus("partial");
  const supported = files.filter((f) => f.status !== "unsupported");
  const filesPerLanguage = (lang: string) => {
    const n = supported.filter((f) => f.language === lang).length;
    return ` (${n} ${n === 1 ? "archivo" : "archivos"})`;
  };

  const out = [
    `Archivos: ${files.length + failures.length} · con gramática ${supported.length} ` +
      `(completos ${byStatus("complete").length}, parciales ${partial.length}) · ` +
      `sin gramática ${byStatus("unsupported").length} · fallos ${failures.length}`,
    `Símbolos: ${symbols.length} (exportados/públicos ${symbols.filter((s) => s.exported).length})`,
    "",
    `Por kind:      ${countLine(symbols, (s) => s.kind)}`,
    `Por lenguaje:  ${countLine(symbols, (s) => s.language, filesPerLanguage)}`,
  ];
  if (partial.length > 0) {
    out.push("", "Archivos parciales (errores de sintaxis):");
    for (const f of partial) out.push(`  ${f.path}  (${f.issueCount} problemas, ${f.symbols.length} símbolos)`);
  }
  if (failures.length > 0) {
    out.push("", "Fallos:");
    for (const f of failures) out.push(`  ${f.path}: ${f.message}`);
  }
  out.push("", `Tiempo total: ${seconds.toFixed(2)} s (escanear + parsear + extraer)`);
  return out.join("\n");
}
