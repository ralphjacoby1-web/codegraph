/**
 * Citations: the `path:line` / `path:start-end` references of an answer, checked against the index.
 *
 * Invalid citations are kept in the answer and only marked in the result and the transcript: an
 * answer citing lines that do not exist is exactly what the eval (phase 10) has to see.
 *
 * A citation is valid when its file is in the index and its lines exist in the file's CURRENT
 * content. A written path may be cut at the start ("rank/rank.ts:230"): it is accepted when it
 * matches exactly one indexed file at a folder boundary.
 */
import { readIndexedFile, type IndexedFile, type ToolContext } from "@codegraph/core";
import type { Citation } from "./types.ts";

/**
 * `path.ext:12` or `path.ext:12-30`, not preceded by a path character (so a URL's host:port or a
 * longer path is not split) and not followed by one. The file must have an extension.
 */
const CITATION = /(?<![\w./@-])((?:[\w.@-]+\/)*[\w.@-]*\w\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?(?![\w/])/g;

/** The distinct citations of a text, in order of first appearance. */
export function extractCitations(text: string): { text: string; path: string; startLine: number; endLine: number }[] {
  const seen = new Set<string>();
  const out: { text: string; path: string; startLine: number; endLine: number }[] = [];
  for (const m of text.matchAll(CITATION)) {
    const [whole, path, start, end] = m;
    if (!path || !start || seen.has(whole)) continue;
    seen.add(whole);
    out.push({ text: whole, path: path.replace(/^\.\//, ""), startLine: Number(start), endLine: Number(end ?? start) });
  }
  return out;
}

/** Extracts and validates the citations of an answer (see the module comment). */
export async function validateCitations(answer: string, ctx: ToolContext): Promise<Citation[]> {
  const raw = extractCitations(answer);
  if (raw.length === 0) return [];
  const files = await ctx.files();
  const index = await ctx.index();
  const lineCounts = new Map<string, { lines: number; stale: boolean } | null>();
  const out: Citation[] = [];
  for (const c of raw) {
    const base = { text: c.text, startLine: c.startLine, endLine: c.endLine };
    const matches = findFiles(files, c.path);
    if (matches.length !== 1) {
      // What it may have meant: the files it matches, or files with that name under those folders.
      const candidates = (matches.length > 1 ? matches.map((f) => f.path) : similarFiles(files, c.path)).slice(0, MAX_CANDIDATES);
      out.push({
        ...base,
        path: null,
        valid: false,
        reason: matches.length === 0 ? "not-in-index" : "ambiguous-path",
        stale: false,
        ...(candidates.length > 0 ? { candidates } : {}),
      });
      continue;
    }
    const file = matches[0] as IndexedFile;
    if (!lineCounts.has(file.path)) {
      try {
        const content = await readIndexedFile(index, file);
        lineCounts.set(file.path, { lines: content.lines.length, stale: content.stale });
      } catch {
        lineCounts.set(file.path, null); // secrets file, or deleted since indexing
      }
    }
    const count = lineCounts.get(file.path) ?? null;
    if (!count) {
      out.push({ ...base, path: file.path, valid: false, reason: "not-readable", stale: false });
      continue;
    }
    const inRange = c.startLine >= 1 && c.endLine >= c.startLine && c.endLine <= count.lines;
    out.push({ ...base, path: file.path, valid: inRange, reason: inRange ? null : "out-of-range", stale: count.stale });
  }
  return out;
}

/** Candidates listed for an unusable citation (they go into the repair request). */
const MAX_CANDIDATES = 5;

/** Indexed files a written path may mean: the exact path, else files ending with it at a folder boundary. */
function findFiles(files: readonly IndexedFile[], written: string): IndexedFile[] {
  const exact = files.filter((f) => f.path === written);
  return exact.length > 0 ? exact : files.filter((f) => f.path.endsWith(`/${written}`));
}

/**
 * For a path that is not in the index: files with the same name whose folders include the written
 * ones, in order. "core/index.ts" (a cut that skips "src/") → "packages/core/src/index.ts", …
 */
function similarFiles(files: readonly IndexedFile[], written: string): string[] {
  const parts = written.split("/");
  const name = parts.pop() ?? written;
  return files
    .map((f) => f.path)
    .filter((p) => {
      const segments = p.split("/");
      if (segments.pop() !== name) return false;
      let at = 0;
      for (const dir of parts) {
        at = segments.indexOf(dir, at);
        if (at === -1) return false;
        at++;
      }
      return true;
    });
}
