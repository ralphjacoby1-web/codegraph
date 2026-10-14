/**
 * `codegraph files <repo>` — phase 1 debug command.
 * Lists the indexable files of a repo as a table, plus a summary of what was excluded and why.
 */
import { resolveRepo, scanRepo, type ExcludedEntry, type ExclusionReason, type FileEntry } from "@codegraph/core";
import type { Command } from "commander";

type FilesOptions = { json?: boolean; showExcluded?: boolean; refresh?: boolean };

export function registerFilesCommand(program: Command): void {
  program
    .command("files")
    .description("Lista los archivos indexables de un repo (path local o URL de git)")
    .argument("<repo>", "path local o URL (https://… o git@…)")
    .option("--json", "salida JSON cruda")
    .option("--show-excluded", "lista también cada archivo/carpeta excluido")
    .option("--refresh", "si es una URL, vuelve a clonar aunque esté en caché")
    .action(async (repo: string, opts: FilesOptions) => {
      const resolved = await resolveRepo(repo, { refresh: opts.refresh ?? false });
      const result = await scanRepo(resolved.path);

      if (opts.json) {
        console.log(JSON.stringify({ repo: resolved, ...result }, null, 2));
        return;
      }

      const source = resolved.url
        ? `${resolved.url} → ${resolved.path}${resolved.fromCache ? " (caché)" : " (clonado)"}`
        : resolved.path;
      console.log(`Repo:   ${source}`);
      console.log(`Commit: ${resolved.commit ?? "(no es un repo git)"}\n`);
      console.log(formatTable(result.files));
      console.log();
      console.log(formatSummary(result.files, result.excluded));
      if (opts.showExcluded) {
        console.log("\nExcluidos:");
        for (const e of result.excluded) {
          console.log(`  ${e.reason.padEnd(16)} ${e.path}${e.isDirectory ? "/" : ""}`);
        }
      }
    });
}

/** Human-readable size: "310 B", "1.2 KB", "3.4 MB". */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Aligned table: PATH, LANG, SIZE (right-aligned), HASH (first 8 chars of the sha256). */
function formatTable(files: FileEntry[]): string {
  const rows = files.map((f) => [f.path, f.language ?? "-", formatSize(f.sizeBytes), f.hash.slice(0, 8)]);
  const header = ["PATH", "LANG", "SIZE", "HASH"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === 2 ? c.padStart(widths[i] ?? 0) : c.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

/** Counts items by key; sorted by count (descending), then alphabetically. */
function countBy<T>(items: T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const REASON_LABELS: Record<ExclusionReason, string> = {
  gitignore: "por .gitignore",
  "always-excluded": "carpeta siempre excluida",
  binary: "binario",
  "too-large": "más de 1 MB",
};

/** Totals, files per language and exclusions per reason. */
function formatSummary(files: FileEntry[], excluded: ExcludedEntry[]): string {
  const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
  const byLang = countBy(files, (f) => f.language ?? "(desconocido)")
    .map(([lang, n]) => `${lang} ${n}`)
    .join(" · ");
  const byReason = countBy(excluded, (e) => e.reason).map(([reason, n]) => {
    const dirs = excluded.filter((e) => e.reason === reason && e.isDirectory).length;
    const dirNote = dirs > 0 ? ` (${dirs} carpeta${dirs === 1 ? "" : "s"})` : "";
    return `  ${REASON_LABELS[reason as ExclusionReason].padEnd(26)} ${n}${dirNote}`;
  });
  return [
    `Total: ${files.length} archivos (${formatSize(totalBytes)})`,
    `Por lenguaje: ${byLang || "-"}`,
    `Excluidos: ${excluded.length}`,
    ...byReason,
  ].join("\n");
}
