import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExcludedEntry, FileEntry, ScanOptions, ScanResult } from "../types.ts";
import { hasBinaryExtension, looksBinary } from "./binary.ts";
import { GitignoreStack } from "./gitignore.ts";
import { detectLanguage } from "./language.ts";

/** Carpetas que nunca se recorren, estén o no en un .gitignore. */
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

/** Recorre el repo y devuelve los archivos indexables y lo que se excluyó (con motivo). */
export async function scanRepo(repoPath: string, options: ScanOptions = {}): Promise<ScanResult> {
  const root = path.resolve(repoPath);
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error(`No es un directorio: ${root}`);

  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const extraLanguages = options.extraLanguages ?? {};
  const files: FileEntry[] = [];
  const excluded: ExcludedEntry[] = [];

  async function walk(absDir: string, relDir: string, parentIgnores: GitignoreStack): Promise<void> {
    const ignores = await parentIgnores.enter(absDir, relDir);
    const entries: Dirent[] = await fs.readdir(absDir, { withFileTypes: true });

    for (const entry of entries) {
      const relPath = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      const absPath = path.join(absDir, entry.name);

      // Symlinks, sockets, etc.: no se siguen (evita ciclos y salir del repo).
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

  const byPath = (a: { path: string }, b: { path: string }) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  files.sort(byPath);
  excluded.sort(byPath);
  return { files, excluded };
}

/** Lista los archivos indexables de un repo local. */
export async function listFiles(repoPath: string, options: ScanOptions = {}): Promise<FileEntry[]> {
  return (await scanRepo(repoPath, options)).files;
}
