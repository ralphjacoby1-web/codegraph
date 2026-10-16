/**
 * `codegraph rank <repo>` — phase 6 debug command. Reads the index; never indexes.
 *
 * - Default: the top symbols by global PageRank (stored by `codegraph index`).
 * - `--files`: the top files (PageRank over the file graph).
 * - `--focus <file|symbol>...`: personalized PageRank towards those files/symbols, with a column
 *   showing how each entry moved compared to the global ranking.
 */
import path from "node:path";
import {
  FILE_NODE_PREFIX,
  openIndex,
  RANK_VERSION,
  rankFromIndex,
  resolveFocus,
  type CodeSymbol,
  type RankedEntry,
  type RankReport,
  type SnapshotReader,
} from "@codegraph/core";
import { InvalidArgumentError, type Command } from "commander";
import { toRepoPath } from "../shared.ts";

type RankOptions = { files?: boolean; top?: number; focus?: string[]; includeFocus?: boolean; json?: boolean };

export function registerRankCommand(program: Command): void {
  program
    .command("rank")
    .description("Ranking de símbolos o archivos por importancia (PageRank sobre el grafo de referencias del índice)")
    .argument("<repo>", "path local o URL del repo (ya indexado con `codegraph index`)")
    .option("--files", "ranking de archivos en vez de símbolos")
    .option("--top <n>", "cuántos mostrar (default 20)", parsePositiveInt)
    .option("--focus <archivo|símbolo...>", "PageRank personalizado hacia estos archivos o símbolos")
    .option("--include-focus", "con --focus, mostrar también los nodos del foco (por defecto se omiten)")
    .option("--json", "salida JSON cruda")
    .action(async (repo: string, opts: RankOptions) => {
      const index = await openIndex(repo);
      try {
        const { reader } = index;
        const focus = await Promise.all(
          (opts.focus ?? []).map((arg) => resolveFocus(reader, path.isAbsolute(arg) ? toRepoPath(index.repoPath, arg) : arg)),
        );
        const report = await rankFromIndex(reader, {
          graph: opts.files ? "file" : "symbol",
          top: opts.top ?? 20,
          focus,
          excludeFocus: !opts.includeFocus,
        });
        const details = await describeEntries(reader, report);
        if (opts.json) {
          console.log(JSON.stringify({ ...report, entries: report.entries.map((e, i) => ({ ...e, ...details[i] })) }, null, 2));
          return;
        }
        const commit = index.commit === "" ? "(sin git)" : index.commit.slice(0, 8);
        console.log(`Repo: ${index.repo.repoId} @ ${commit} · ranking v${RANK_VERSION}`);
        console.log(formatReport(report, details));
      } finally {
        await index.store.close();
      }
    });
}

function parsePositiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("tiene que ser un entero >= 1");
  return n;
}

/** What to print next to each entry: kind, name, path and incoming reference count. */
type EntryDetail = { kind: string; name: string; path: string; incoming: number | null };

async function describeEntries(reader: SnapshotReader, report: RankReport): Promise<EntryDetail[]> {
  if (report.graph === "file") {
    const counts = await reader.referenceCounts(report.entries.map((e) => e.id), { byPath: true });
    return report.entries.map((e) => ({ kind: "archivo", name: e.id, path: e.id, incoming: counts.get(e.id) ?? 0 }));
  }
  const symbolIds = report.entries.filter((e) => e.nodeKind === "symbol").map((e) => e.id);
  const counts = await reader.referenceCounts(symbolIds);
  const symbols = new Map<string, CodeSymbol | null>();
  for (const id of symbolIds) symbols.set(id, await reader.symbol(id));
  return report.entries.map((e) => {
    if (e.nodeKind === "file") {
      return { kind: "nivel sup.", name: "(código de nivel superior)", path: e.id.slice(FILE_NODE_PREFIX.length), incoming: null };
    }
    const s = symbols.get(e.id);
    return { kind: s?.kind ?? "?", name: s?.qualifiedName ?? e.id, path: s?.path ?? "", incoming: counts.get(e.id) ?? 0 };
  });
}

/** Score as a percentage with 3 significant digits (big repos have scores like 0.00812%). */
function percent(score: number): string {
  const p = score * 100;
  return `${p >= 1 ? p.toFixed(2) : p.toPrecision(3)}%`;
}

/** "↑ 87→4", "↓ 3→9", "=" */
function movement(e: RankedEntry): string {
  if (e.globalPosition === e.position) return "=";
  return `${e.globalPosition > e.position ? "↑" : "↓"} ${e.globalPosition}→${e.position}`;
}

function formatReport(report: RankReport, details: readonly EntryDetail[]): string {
  const what = report.graph === "file" ? "archivos" : "símbolos";
  const lines: string[] = [];
  if (report.personalized) {
    lines.push(
      `Ranking PERSONALIZADO de ${what} hacia: ${report.focus.map((f) => `${f.kind === "file" ? "archivo" : "símbolo"} ${f.id}`).join(", ")}`,
      `(PageRank sobre ${report.nodeCount ?? "?"} nodos · ${report.iterations} iteraciones${report.converged ? "" : " · NO convergió"} · ` +
        `${report.entries.some((e) => e.isFocus) ? "● = parte del foco" : "se omiten los nodos del foco; posiciones entre el resto del repo"})`,
    );
  } else {
    lines.push(`Ranking GLOBAL de ${what}`);
  }
  lines.push("");

  const nameWidth = Math.min(44, Math.max(10, ...details.map((d) => d.name.length)));
  const header = report.graph === "file"
    ? `   #  score     ${report.personalized ? "cambio     " : ""}${"archivo".padEnd(nameWidth)}  refs desde otros archivos`
    : `   #  score     ${report.personalized ? "cambio     " : ""}${"kind".padEnd(11)}${"símbolo".padEnd(nameWidth)}  ${"refs".padStart(5)}  archivo`;
  lines.push(header);
  report.entries.forEach((e, i) => {
    const d = details[i] as EntryDetail;
    const mark = e.isFocus ? "●" : " ";
    const change = report.personalized ? movement(e).padEnd(11) : "";
    const name = d.name.length > nameWidth ? `${d.name.slice(0, nameWidth - 1)}…` : d.name;
    if (report.graph === "file") {
      lines.push(`${mark}${String(e.position).padStart(3)}  ${percent(e.score).padStart(7)}   ${change}${name.padEnd(nameWidth)}  ${d.incoming ?? "-"}`);
      return;
    }
    const total = e.totalScore > e.score * 1.0001 ? `  (con miembros ${percent(e.totalScore)})` : "";
    lines.push(
      `${mark}${String(e.position).padStart(3)}  ${percent(e.score).padStart(7)}   ${change}${d.kind.padEnd(11)}${name.padEnd(nameWidth)}  ` +
        `${String(d.incoming ?? "-").padStart(5)}  ${d.path}${total}`,
    );
  });
  return lines.join("\n");
}
