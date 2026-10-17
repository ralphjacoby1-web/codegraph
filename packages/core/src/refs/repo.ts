/**
 * Whole-repo reference extraction and resolution:
 * scanRepo → parseFile → extractSymbols + extractReferences (per file) → resolveReferences (once).
 *
 * Each file is parsed once and used for both symbols and references. Like `extractRepoSymbols`,
 * a file that throws is reported in `failures` and does not stop the rest. The workspace packages
 * (monorepos) are read from the package.json files, so imports by package name resolve exactly
 * as `indexRepo` resolves them.
 */
import { scanRepo } from "../files/listFiles.ts";
import { parseFile } from "../parsing/parse.ts";
import { extractSymbols } from "../symbols/extract.ts";
import type { FileSymbols, SymbolFailure } from "../symbols/types.ts";
import type { ScanOptions } from "../types.ts";
import { extractReferences } from "./extract.ts";
import { resolveReferences } from "./resolve.ts";
import type { FileReferences, ModuleInfo, RepoReferences } from "./types.ts";
import { readWorkspace } from "./workspace.ts";

export async function extractRepoReferences(repoPath: string, options: ScanOptions = {}): Promise<RepoReferences> {
  const { files: entries } = await scanRepo(repoPath, options);
  const symbols: FileSymbols[] = [];
  const fileRefs: FileReferences[] = [];
  const failures: SymbolFailure[] = [];

  for (const entry of entries) {
    try {
      const parsed = await parseFile(repoPath, entry);
      const fileSymbols = extractSymbols(parsed);
      symbols.push(fileSymbols);
      fileRefs.push(extractReferences(parsed, fileSymbols));
    } catch (err) {
      failures.push({ path: entry.path, message: err instanceof Error ? err.message : String(err) });
    }
  }

  const workspace = await readWorkspace(repoPath, entries.map((e) => e.path));
  const references = resolveReferences(symbols, fileRefs, { workspace });
  // The raw references are all represented in `references`; keep only the per-file module info.
  const modules: ModuleInfo[] = fileRefs.map(({ references: raw, ...info }) => ({ ...info, referenceCount: raw.length }));
  return { symbols, modules, references, failures, workspace };
}
