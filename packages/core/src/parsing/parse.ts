import fs from "node:fs/promises";
import path from "node:path";
import type { FileEntry } from "../types.ts";
import { hasGrammar } from "./grammars.ts";
import { parseLines, splitLines } from "./lineFallback.ts";
import { parseWithTreeSitter } from "./treeSitter.ts";
import type { ParsedFile } from "./types.ts";

/**
 * Parsea código fuente ya leído. Si el lenguaje tiene gramática usa tree-sitter;
 * si no, cae al fallback por líneas. No toca el disco.
 */
export async function parseSource(
  source: string,
  language: string | null,
  filePath = "<source>",
): Promise<ParsedFile> {
  const lineCount = splitLines(source).length;

  if (hasGrammar(language)) {
    // Acá adentro TypeScript ya sabe que `language` es un GrammarName (por el type guard).
    const { root, hasErrors, issues } = await parseWithTreeSitter(source, language);
    return { kind: "tree", path: filePath, language, lineCount, root, hasErrors, issues };
  }
  return { kind: "lines", path: filePath, language, lineCount, lines: parseLines(source) };
}

/** Lee un archivo devuelto por scanRepo y lo parsea. */
export async function parseFile(repoPath: string, file: FileEntry): Promise<ParsedFile> {
  const absPath = path.join(repoPath, ...file.path.split("/"));
  // Se saca el BOM de UTF-8 si lo hay: para tree-sitter sería un carácter inesperado.
  const source = (await fs.readFile(absPath, "utf8")).replace(/^﻿/, "");
  return parseSource(source, file.language, file.path);
}
