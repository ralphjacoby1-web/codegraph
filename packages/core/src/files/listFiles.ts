/**
 * Phase 1 (files): walks a repo and lists the files worth indexing.
 *
 * Rules, applied in this order:
 * 1. some directories are always skipped (.git, node_modules, dist…);
 * 2. .gitignore files are honored, including nested ones (see gitignore.ts);
 * 3. binary files are skipped (by extension, then by content);
 * 4. files over the size limit (1 MB by default) are skipped.
 */
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExcludedEntry, FileEntry, ScanOptions, ScanResult } from "../types.ts";
import { hasBinaryExtension, looksBinary } from "./binary.ts";
import { GitignoreStack } from "./gitignore.ts";
import { detectLanguage } from "./language.ts";

/** Directories that are never walked, whether or not a .gitignore mentions them. */
export const ALWAYS_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "bin",
  "target",
  ".gradle",
  ".idea",
  ".vscode",
]);

export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

/**
 * Walks the repo and returns the indexable files plus everything that was excluded (with the reason).
 *
 * @param repoPath path to the repo root (absolute or relative to the current directory)
 */
export async function scanRepo(repoPath: string, options: ScanOptions = {}): Promise<ScanResult> {
  const root = path.resolve(repoPath);
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error(`No es un directorio: ${root}`);

  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const extraLanguages = options.extraLanguages ?? {};
  const files: FileEntry[] = [];
  const excluded: ExcludedEntry[] = [];

  /**
   * Recursive walk. Each call handles one directory with the .gitignore stack that applies to it.
   * Excluded directories are recorded once and never entered.
   */
  async function walk(absDir: string, relDir: string, parentIgnores: GitignoreStack): Promise<void> {
    const ignores = await parentIgnores.enter(absDir, relDir);
    const entries: Dirent[] = await fs.readdir(absDir, { withFileTypes: true });

    for (const entry of entries) {
      const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      const absPath = path.join(absDir, entry.name);

      // Symlinks, sockets, etc. are not followed (avoids cycles and leaving the repo).
      if (entry.isDirectory()) {
        if (ALWAYS_EXCLUDED_DIRS.has(entry.name)) {
          excluded.push({ path: relPath, reason: "always-excluded", isDirectory: true });
        } else if (ignores.isIgnored(relPath, true)) {
          excluded.push({ path: relPath, reason: "gitignore", isDirectory: true });
        } else {
          await walk(absPath, relPath, ignores);
        }
        continue;
      }
      if (!entry.isFile()) continue;

      if (ignores.isIgnored(relPath, false)) {
        excluded.push({ path: relPath, reason: "gitignore", isDirectory: false });
        continue;
      }
      if (hasBinaryExtension(relPath)) {
        excluded.push({ path: relPath, reason: "binary", isDirectory: false });
        continue;
      }
      // Size is checked with stat BEFORE reading, so big files are never loaded into memory.
      const { size } = await fs.stat(absPath);
      if (size > maxFileBytes) {
        excluded.push({ path: relPath, reason: "too-large", isDirectory: false });
        continue;
      }
      const content = await fs.readFile(absPath);
      if (looksBinary(content)) {
        excluded.push({ path: relPath, reason: "binary", isDirectory: false });
        continue;
      }
      files.push({
        path: relPath,
        language: detectLanguage(relPath, extraLanguages),
        sizeBytes: content.length,
        hash: createHash("sha256").update(content).digest("hex"),
      });
    }
  }

  await walk(root, "", GitignoreStack.empty());

  // Sorted by path so the output is deterministic (stable tests, stable diffs).
  const byPath = (a: { path: string }, b: { path: string }) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  files.sort(byPath);
  excluded.sort(byPath);
  return { files, excluded };
}

/** Lists the indexable files of a local repo (just the `files` part of `scanRepo`). */
export async function listFiles(repoPath: string, options: ScanOptions = {}): Promise<FileEntry[]> {
  return (await scanRepo(repoPath, options)).files;
}
