/**
 * Whole-repo symbol extraction: scanRepo → parseFile → extractSymbols for every file.
 *
 * This is the impure counterpart of `extractSymbols` (it reads the disk). It still returns
 * plain data and leaves timing and formatting to the caller.
 */
import { scanRepo } from "../files/listFiles.ts";
import { parseFile } from "../parsing/parse.ts";
import type { ScanOptions } from "../types.ts";
import { extractSymbols } from "./extract.ts";
import type { FileSymbols, RepoSymbols, SymbolFailure } from "./types.ts";

/**
 * Extracts the symbols of every indexable file in a repo (same file rules as `codegraph files`).
 *
 * Files are processed one at a time: parsing is CPU-bound and synchronous inside tree-sitter,
 * so running them concurrently would not make it faster. A file that throws (unreadable,
 * unexpected bug) is reported in `failures` and does not stop the rest.
 */
export async function extractRepoSymbols(repoPath: string, options: ScanOptions = {}): Promise<RepoSymbols> {
  const { files: entries } = await scanRepo(repoPath, options);
  const files: FileSymbols[] = [];
  const failures: SymbolFailure[] = [];

  for (const entry of entries) {
    try {
      files.push(extractSymbols(await parseFile(repoPath, entry)));
    } catch (err) {
      failures.push({ path: entry.path, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { files, failures };
}
