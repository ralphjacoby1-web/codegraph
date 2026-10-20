/**
 * code_read_file: lines of a file with their numbers; for a directory, its listing.
 */
import { z } from "zod";
import type { IndexedFile } from "../store/types.ts";
import { location, numbered, TextBudget } from "./format.ts";
import { isSensitivePath, normalizeToolPath, readIndexedFile, requireIndexedPath, staleNote } from "./repoFiles.ts";
import { defineTool, ToolError } from "./types.ts";

const schema = z
  .object({
    path: z.string().describe('File or directory, relative to the repository root (e.g. "packages/core/src/map/tokens.ts"; "" is the root).'),
    start_line: z.number().int().min(1).optional().describe("First line to show (1-based). Default: 1."),
    end_line: z.number().int().min(1).optional().describe("Last line to show. Default: the end of the file (or as far as the size limit allows)."),
  })
  .strict()
  .refine((a) => a.start_line === undefined || a.end_line === undefined || a.end_line >= a.start_line, {
    message: "`end_line` must be greater than or equal to `start_line`.",
  });

export const readFileTool = defineTool({
  name: "code_read_file",
  description:
    "Read lines of a file of the repository, with line numbers (`<line>│<code>`); the first line gives the range " +
    "as `path:start-end`. Use it to see the code around a line another tool pointed to, or code that is not inside a " +
    "definition (imports, top-level setup, config and docs files). To read one function or class use code_get_symbol, " +
    "which finds its exact lines, instead of reading the file around it. Ask for the lines you need (a few dozen), not " +
    "the whole file: long files come in parts, and the response says which `start_line` to continue from. Given a " +
    "directory (or \"\" for the root), it lists the indexed files and subdirectories in it.",
  schema,
  examples: [{ path: "packages/core/src/map/tokens.ts", start_line: 14, end_line: 19 }, { path: "packages/core/src/map" }],
  async handler(ctx, args) {
    const path = normalizeToolPath(args.path);
    const target = await requireIndexedPath(ctx, path);
    if (target.kind === "dir") {
      if (args.start_line !== undefined || args.end_line !== undefined) {
        throw new ToolError(`"${path}" is a directory: \`start_line\`/\`end_line\` only apply to files.`, `Example: "path": "${target.files[0]?.path ?? "README.md"}"`);
      }
      return listing(ctx.countTokens, ctx.limits.maxResponseTokens, path, target.files);
    }

    const index = await ctx.index();
    const content = await readIndexedFile(index, target.file);
    const total = content.lines.length;
    if (total === 0) return { text: `${path} — empty file.`, truncated: false };
    const start = args.start_line ?? 1;
    if (start > total) throw new ToolError(`\`start_line\` ${start} is past the end of ${path}, which has ${total} lines.`, `Example: "start_line": 1, "end_line": ${Math.min(total, 50)}`);
    const end = Math.min(args.end_line ?? total, total);

    const body = new TextBudget(ctx.countTokens, ctx.limits.maxResponseTokens);
    const width = String(end).length;
    let line = start;
    for (; line <= end; line++) {
      if (!body.tryAdd([numbered(line, width, content.lines[line - 1] ?? "")])) break;
    }
    const last = line - 1;
    const notes: string[] = [];
    if (last < end) notes.push(`[Showing lines ${start}-${last} of ${total} (size limit). Continue with start_line ${last + 1}.]`);
    if (content.stale) notes.push(staleNote([path], ctx.repo));
    return { text: `${location(path, start, last)} (the file has ${total} lines):\n${body.text(notes)}`, truncated: last < end };
  },
});

/** A directory listing: subdirectories (with how many indexed files they hold) first, then files. */
function listing(count: (text: string) => number, max: number, dir: string, files: readonly IndexedFile[]) {
  const prefix = dir === "" ? "" : `${dir}/`;
  const subdirs = new Map<string, number>();
  const direct: IndexedFile[] = [];
  for (const f of files) {
    const rest = f.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) direct.push(f);
    else subdirs.set(rest.slice(0, slash), (subdirs.get(rest.slice(0, slash)) ?? 0) + 1);
  }
  const entries = [
    ...[...subdirs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, n]) => `  ${name}/  (${n} ${n === 1 ? "file" : "files"})`),
    ...direct.map((f) => `  ${f.path.slice(prefix.length)}  (${size(f.sizeBytes)}${isSensitivePath(f.path) ? ", sensitive: content not readable" : ""})`),
  ];
  const body = new TextBudget(count, max);
  let shown = 0;
  for (const entry of entries) {
    if (!body.tryAdd([entry])) break;
    shown++;
  }
  const notes = shown < entries.length ? [`[Showing ${shown} of ${entries.length} entries. List a subdirectory to see the rest.]`] : [];
  const title = dir === "" ? "Repository root" : `${dir}/`;
  return { text: `${title} — ${files.length} indexed files (${subdirs.size} subdirectories, ${direct.length} files here):\n${body.text(notes)}`, truncated: shown < entries.length };
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
