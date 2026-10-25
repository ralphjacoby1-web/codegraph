/**
 * Helpers shared by several CLI commands.
 */
import path from "node:path";
import readline from "node:readline/promises";
import { resolveRepo, scanRepo, type FileEntry, type Range, type ResolvedRepo } from "@codegraph/core";

/**
 * Resolves a repo (local path or URL) and finds one of its files by path.
 *
 * Uses `scanRepo` so the file goes through the same rules as `codegraph files` (.gitignore,
 * binaries, size limit) and so we get its `FileEntry` with the detected language.
 * Throws a readable error if the file is excluded (saying why) or does not exist.
 */
export async function findRepoFile(repo: string, file: string): Promise<{ repo: ResolvedRepo; entry: FileEntry }> {
  const resolved = await resolveRepo(repo);
  const relPath = toRepoPath(resolved.path, file);
  const { files, excluded } = await scanRepo(resolved.path);
  const entry = files.find((f) => f.path === relPath);
  if (!entry) {
    const why = excluded.find((e) => relPath === e.path || relPath.startsWith(`${e.path}/`));
    throw new Error(
      why ? `${relPath} está excluido (${why.reason}: ${why.path})` : `${relPath} no existe en el repo`,
    );
  }
  return { repo: resolved, entry };
}

/** Accepts "src\\a.ts", "./src/a.ts" or an absolute path inside the repo; returns "src/a.ts". */
export function toRepoPath(repoRoot: string, file: string): string {
  const abs = path.resolve(repoRoot, file);
  const rel = path.relative(repoRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${file} está fuera del repo`);
  return rel.split(path.sep).join("/");
}

/**
 * Formats a range as "[12]" or "[12-30]".
 * Range ends are exclusive: an end at column 0 means the node really ends on the previous line.
 */
export function formatLineRange(range: Range): string {
  const { start, end } = range;
  const lastLine = end.column === 0 && end.line > start.line ? end.line - 1 : end.line;
  return start.line === lastLine ? `[${start.line}]` : `[${start.line}-${lastLine}]`;
}

/** Asks before spending money. Without a terminal (a script, a pipe) it requires --yes. */
export async function confirm(yes: boolean | undefined, question: string): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.error("\nSin terminal para preguntar: agregá --yes para correr sin confirmación.");
    process.exitCode = 1;
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^s(i|í)?$/i.test((await rl.question(`\n${question}`)).trim());
  } finally {
    rl.close();
  }
}
