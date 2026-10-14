/**
 * Entry point of the parsing module: decides between tree-sitter and the line fallback.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { FileEntry } from "../types.ts";
import { hasGrammar } from "./grammars.ts";
import { parseLines, splitLines } from "./lineFallback.ts";
import { parseWithTreeSitter } from "./treeSitter.ts";
import type { ParsedFile } from "./types.ts";

/**
 * Parses source code that is already in memory. Does not touch the disk.
 *
 * - If `language` has a grammar, it is parsed with tree-sitter → `{ kind: "tree" }`.
 * - Otherwise (unknown language or no grammar yet) → `{ kind: "lines" }`.
 *
 * @param source   file contents
 * @param language language as returned by `detectLanguage` (e.g. "typescript"), or null
 * @param filePath path to report in the result (purely informative)
 */
export async function parseSource(
  source: string,
  language: string | null,
  filePath = "<source>",
): Promise<ParsedFile> {
  const lineCount = splitLines(source).length;

  if (hasGrammar(language)) {
    // Inside this branch TypeScript already knows `language` is a GrammarName,
    // thanks to the type guard in hasGrammar().
    const { root, hasErrors, issues } = await parseWithTreeSitter(source, language);
    return { kind: "tree", path: filePath, language, lineCount, source, root, hasErrors, issues };
  }
  return { kind: "lines", path: filePath, language, lineCount, lines: parseLines(source) };
}

/**
 * Reads a file returned by `scanRepo` and parses it.
 *
 * @param repoPath absolute or relative path to the repo root
 * @param file     an entry from `scanRepo(...).files`
 */
export async function parseFile(repoPath: string, file: FileEntry): Promise<ParsedFile> {
  const absPath = path.join(repoPath, ...file.path.split("/"));
  // Strip the UTF-8 BOM if present: tree-sitter would see it as an unexpected character.
  const source = (await fs.readFile(absPath, "utf8")).replace(/^﻿/, "");
  return parseSource(source, file.language, file.path);
}
