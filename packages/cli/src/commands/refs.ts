/**
 * `codegraph refs <repo> [file] [--symbol <id|name>]` — phase 4 debug command.
 *
 * Resolving needs the whole repo, so every mode extracts and resolves everything first, then:
 * - with a file: its outgoing references, grouped by the symbol they are made from;
 * - with --symbol: the incoming references of that symbol (who uses it, from where);
 * - with neither: a summary of the repo (strategies, languages, externals, unresolved, top targets).
 */
import { performance } from "node:perf_hooks";
import {
  displayId,
  extractRepoReferences,
  listSymbolSource,
  resolveRepo,
  resolveSymbolRef,
  type CodeSymbol,
  type RepoReferences,
  type ResolvedReference,
} from "@codegraph/core";
import type { Command } from "commander";
import { findRepoFile, formatLineRange, toRepoPath } from "../shared.ts";

type RefsOptions = { json?: boolean; symbol?: string };

export function registerRefsCommand(program: Command): void {
  program
    .command("refs")
    .description("Referencias resueltas: salientes de un archivo, entrantes de un símbolo, o resumen del repo")
    .argument("<repo>", "path local o URL del repo")
    .argument("[archivo]", "path del archivo, relativo al repo: muestra sus referencias salientes")
    .option("--symbol <nombre>", "símbolo (nombre, Clase.metodo o path:Nombre): muestra quién lo usa")
    .option("--json", "salida JSON cruda")
    .action(async (repo: string, file: string | undefined, opts: RefsOptions) => {
      const resolved = await resolveRepo(repo);
      const started = performance.now();
      const result = await extractRepoReferences(resolved.path);
      const seconds = (performance.now() - started) / 1000;
      const symbols = result.symbols.flatMap((f) => f.symbols);
      const byId = new Map(symbols.map((s) => [s.id, s]));

      if (opts.symbol) {
        const target = await findSymbol(symbols, opts.symbol);
        const incoming = result.references.filter((r) => r.targetId === target.id);
        if (opts.json) console.log(JSON.stringify({ symbol: target, references: incoming }, null, 2));
        else console.log(formatIncoming(target, incoming, byId));
        return;
      }

      if (file) {
        const relPath = toRepoPath(resolved.path, file);
        const module = result.modules.find((m) => m.path === relPath);
        if (!module) await findRepoFile(repo, file); // throws a precise error (excluded / missing)
        const outgoing = result.references.filter((r) => r.path === relPath);
        if (opts.json) console.log(JSON.stringify({ module, references: outgoing }, null, 2));
        else console.log(formatOutgoing(relPath, module?.language ?? null, module?.status, outgoing, byId));
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const header = `Repo: ${resolved.url ?? resolved.path}${resolved.commit ? ` @ ${resolved.commit.slice(0, 8)}` : ""}`;
      console.log(`${header}\n\n${formatSummary(result, byId, seconds)}`);
    });
}

// ---- helpers ------------------------------------------------------------------------------------

/**
 * Finds a symbol the way the tools do (`resolveSymbolRef`): name, `Class.method`, `path:Name` or
 * id. Ambiguous or unknown names fail with the candidates or similar names.
 */
async function findSymbol(symbols: readonly CodeSymbol[], query: string): Promise<CodeSymbol> {
  const found = await resolveSymbolRef(listSymbolSource(symbols), query);
  if (found.status === "found") return found.symbol;
  if (found.status === "ambiguous") {
    throw new Error(`"${query}" es ambiguo (${found.total} definiciones), usá una de estas:\n${found.candidates.map((s) => `  ${displayId(s)}`).join("\n")}`);
  }
  const similar = found.suggestions.length > 0 ? `. ¿Quisiste decir…?\n${found.suggestions.map((s) => `  ${displayId(s)}`).join("\n")}` : "";
  throw new Error(`no hay ningún símbolo "${query}"${similar}`);
}

function percent(n: number, total: number): string {
  return total === 0 ? "0%" : `${((n / total) * 100).toFixed(1)}%`;
}

/** "ParseOptions.run (method)" or, for another file, "path · ParseOptions.run (method)". */
function describeSymbol(s: CodeSymbol, fromPath?: string): string {
  const where = s.path === fromPath ? "" : `${s.path} · `;
  return `${where}${s.qualifiedName} (${s.kind})`;
}

/** Where a reference points, in one short phrase. */
function describeTarget(r: ResolvedReference, byId: ReadonlyMap<string, CodeSymbol>): string {
  const target = r.targetId ? byId.get(r.targetId) : undefined;
  if (target) {
    const extra = r.candidates.length > 0 ? `  (+${r.candidates.length} candidatos)` : "";
    return `${describeSymbol(target, r.path)}${extra}`;
  }
  if (r.strategy === "external") return `externo: ${r.externalModule}`;
  if (r.strategy === "ambiguous") return `? ${r.candidates.length} candidatos: ${r.candidates.slice(0, 3).map((id) => byId.get(id)?.qualifiedName ?? id).join(", ")}`;
  if (r.targetPath) return `archivo ${r.targetPath}${r.reason ? `  (${r.reason})` : ""}`;
  return `✗ sin resolver (${r.reason ?? "?"})`;
}

function refLabel(r: ResolvedReference): string {
  return r.receiver ? `${r.receiver}.${r.name}` : r.name;
}

// ---- file: outgoing ------------------------------------------------------------------------------

function formatOutgoing(
  path: string,
  language: string | null,
  status: string | undefined,
  refs: readonly ResolvedReference[],
  byId: ReadonlyMap<string, CodeSymbol>,
): string {
  const toSymbol = refs.filter((r) => r.targetId).length;
  const external = refs.filter((r) => r.strategy === "external").length;
  const out = [
    `${path} · ${language ?? "desconocido"} · ${refs.length} referencias · ` +
      `${percent(toSymbol, refs.length)} a un símbolo del repo · ${percent(external, refs.length)} externas` +
      (status === "unsupported" ? " · sin gramática: no se extraen referencias" : status === "partial" ? " · PARCIAL (errores de sintaxis)" : ""),
  ];
  if (refs.length === 0) return out.join("\n");

  // Group by the symbol the reference is made from, top level first, then in order of appearance.
  const groups = new Map<string | null, ResolvedReference[]>([[null, []]]);
  for (const r of [...refs].sort((a, b) => a.range.startIndex - b.range.startIndex)) {
    const list = groups.get(r.fromSymbolId) ?? [];
    list.push(r);
    groups.set(r.fromSymbolId, list);
  }
  const labelWidth = Math.min(32, Math.max(...refs.map((r) => refLabel(r).length)));
  for (const [fromId, list] of groups) {
    if (list.length === 0) continue;
    const from = fromId ? byId.get(fromId) : undefined;
    out.push("", from ? `${from.kind} ${from.qualifiedName}  ${formatLineRange(from.range)}` : "(nivel superior)");
    for (const r of list) {
      out.push(
        `  L${String(r.range.start.line).padEnd(4)} ${r.kind.padEnd(10)} ${refLabel(r).padEnd(labelWidth)} → ` +
          `${describeTarget(r, byId)}  [${r.strategy}]`,
      );
    }
  }
  return out.join("\n");
}

// ---- symbol: incoming ----------------------------------------------------------------------------

function formatIncoming(target: CodeSymbol, refs: readonly ResolvedReference[], byId: ReadonlyMap<string, CodeSymbol>): string {
  const files = new Map<string, ResolvedReference[]>();
  for (const r of refs) files.set(r.path, [...(files.get(r.path) ?? []), r]);
  const out = [
    `${target.qualifiedName} · ${target.kind} · ${target.path} ${formatLineRange(target.range)}`,
    `${target.id}`,
    `${refs.length} referencias entrantes desde ${files.size} archivos · ${countLine(refs, (r) => r.kind)} · por estrategia: ${countLine(refs, (r) => r.strategy)}`,
  ];
  for (const [path, list] of [...files].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push("", path);
    for (const r of list.sort((a, b) => a.range.startIndex - b.range.startIndex)) {
      const from = r.fromSymbolId ? byId.get(r.fromSymbolId) : undefined;
      out.push(
        `  L${String(r.range.start.line).padEnd(4)} ${r.kind.padEnd(10)} desde ${from ? `${from.qualifiedName} (${from.kind})` : "(nivel superior)"}  [${r.strategy}]`,
      );
    }
  }
  return out.join("\n");
}

// ---- repo: summary -------------------------------------------------------------------------------

/** "a 10 · b 3" sorted by count, descending. */
function countLine<T>(items: readonly T[], key: (item: T) => string, limit = Infinity): string {
  return topCounts(items, key)
    .slice(0, limit)
    .map(([k, n]) => `${k} ${n}`)
    .join(" · ") || "-";
}

function topCounts<T>(items: readonly T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function formatSummary(result: RepoReferences, byId: ReadonlyMap<string, CodeSymbol>, seconds: number): string {
  const refs = result.references;
  const modules = result.modules;
  const total = refs.length;
  const out = [
    `Archivos: ${modules.length + result.failures.length} · con gramática ${modules.filter((m) => m.status !== "unsupported").length} ` +
      `(parciales ${modules.filter((m) => m.status === "partial").length}) · sin gramática ${modules.filter((m) => m.status === "unsupported").length} ` +
      `(0 referencias) · fallos ${result.failures.length}`,
    `Referencias: ${total} · a un símbolo del repo ${percent(refs.filter((r) => r.targetId).length, total)} · ` +
      `solo al archivo ${percent(refs.filter((r) => !r.targetId && r.targetPath).length, total)}`,
    result.workspace.packages.length === 0
      ? "Workspace: sin paquetes importables por nombre"
      : `Workspace: ${result.workspace.packages.map((p) => `${p.name} → ${p.dir === "" ? "(raíz)" : p.dir}`).join(" · ")}`,
    "",
    "Por estrategia:",
  ];
  for (const [strategy, n] of topCounts(refs, (r) => r.strategy)) {
    out.push(`  ${strategy.padEnd(11)} ${String(n).padStart(6)}  ${percent(n, total).padStart(6)}`);
  }

  out.push("", "Por lenguaje:");
  for (const [language, n] of topCounts(refs, (r) => r.language)) {
    const own = refs.filter((r) => r.language === language);
    const sym = own.filter((r) => r.targetId).length;
    const ext = own.filter((r) => r.strategy === "external").length;
    const bad = own.filter((r) => r.strategy === "unresolved" || r.strategy === "ambiguous").length;
    out.push(
      `  ${language.padEnd(11)} ${String(n).padStart(6)} refs · a símbolo ${percent(sym, n)} · externas ${percent(ext, n)} · sin resolver/ambiguas ${percent(bad, n)}`,
    );
  }
  out.push("", `Por tipo: ${countLine(refs, (r) => r.kind)}`);

  out.push("", `Externas por módulo: ${countLine(refs.filter((r) => r.externalModule), (r) => r.externalModule ?? "", 15)}`);

  const unresolved = refs.filter((r) => r.strategy === "unresolved" || r.strategy === "ambiguous");
  out.push("", `Sin resolver / ambiguas por motivo: ${countLine(unresolved, (r) => r.reason ?? r.strategy)}`);
  out.push("Nombres sin resolver más frecuentes:");
  const example = new Map<string, string>();
  for (const r of unresolved) example.set(`${r.name}|${r.reason ?? r.strategy}`, refLabel(r));
  for (const [key, n] of topCounts(unresolved, (r) => `${r.name}|${r.reason ?? r.strategy}`).slice(0, 15)) {
    const [name, reason] = key.split("|");
    out.push(`  ${String(n).padStart(5)}  ${(name ?? "").padEnd(24)} ${(reason ?? "").padEnd(18)} ej: ${example.get(key)}`);
  }

  out.push("", "Símbolos más referenciados:");
  for (const [id, n] of topCounts(refs.filter((r) => r.targetId), (r) => r.targetId ?? "").slice(0, 15)) {
    const s = byId.get(id);
    out.push(`  ${String(n).padStart(5)}  ${s ? describeSymbol(s) : id}`);
  }
  out.push("", `Tiempo total: ${seconds.toFixed(2)} s (escanear + parsear + símbolos + referencias + resolver)`);
  return out.join("\n");
}
