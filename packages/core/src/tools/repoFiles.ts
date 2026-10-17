/**
 * Safe access to the repo's files for the tools.
 *
 * The arguments are written by a model, so every path is treated as untrusted:
 * - it must be relative to the repo root: absolute paths and `..` are refused outright;
 * - it must be a file of the INDEX (or a directory containing some): that alone keeps out what
 *   `.gitignore` excludes, binaries, files over 1 MB and anything outside the repo;
 * - its real path (symlinks resolved) must still be inside the repo;
 * - secret files that are not ignored (`.env`, private keys…) are listed but never read.
 *
 * The index stores symbols and ranges, not code, so reading code means reading the file from disk.
 * If the file changed since it was indexed (its hash differs), the ranges may be off: the content
 * is still returned, flagged as `stale`, and the tool says so. Nothing is re-indexed.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenedIndex } from "../indexing/openIndex.ts";
import type { IndexedFile } from "../store/types.ts";
import { ToolError, type ToolContext } from "./types.ts";

/**
 * A path argument as a repo path ("packages/core/src", "" for the root). Throws `ToolError` for
 * absolute paths and paths that climb out of the repo.
 */
export function normalizeToolPath(input: string, argName = "path"): string {
  const raw = input.trim().replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) {
    throw new ToolError(
      `\`${argName}\` must be relative to the repository root, not absolute (got "${input}").`,
      `Example: "${argName}": "packages/core/src/index.ts"`,
    );
  }
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) {
    throw new ToolError(`\`${argName}\` cannot contain ".." (got "${input}"): tools only read files inside the repository.`);
  }
  return parts.join("/");
}

/** Basename rules for files whose content is never shown, even if not ignored by git. */
const SENSITIVE_NAMES: readonly RegExp[] = [
  /^\.env$/,
  /^\.env\.(?!(example|sample|template|dist)$).+$/, // .env.local, .env.production… (but not .env.example)
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!\.pub$)/,
  /^\.(npmrc|pypirc|netrc)$/,
];

/** True for files that may hold secrets (see `SENSITIVE_NAMES`). */
export function isSensitivePath(repoPath: string): boolean {
  const name = repoPath.slice(repoPath.lastIndexOf("/") + 1);
  return SENSITIVE_NAMES.some((r) => r.test(name));
}

/** True if `file` is the directory `dir` itself or under it ("" is the repo root). */
export function isUnder(file: string, dir: string): boolean {
  return dir === "" || file === dir || file.startsWith(`${dir}/`);
}

/** What a repo path is in the index. */
export type IndexedPath = { kind: "file"; file: IndexedFile } | { kind: "dir"; path: string; files: IndexedFile[] };

/**
 * The indexed file or directory at `repoPath`, or a `ToolError` that says why not and suggests
 * indexed files with the same name.
 */
export async function requireIndexedPath(ctx: ToolContext, repoPath: string, argName = "path"): Promise<IndexedPath> {
  const files = await ctx.files();
  const file = files.find((f) => f.path === repoPath);
  if (file) return { kind: "file", file };
  const under = files.filter((f) => isUnder(f.path, repoPath));
  if (under.length > 0) return { kind: "dir", path: repoPath, files: under };
  const base = repoPath.slice(repoPath.lastIndexOf("/") + 1);
  const similar = base === "" ? [] : files.filter((f) => f.path.endsWith(`/${base}`) || f.path === base).slice(0, 5);
  throw new ToolError(
    `\`${argName}\` "${repoPath}" is not a file or directory of the index: it does not exist, or it is excluded ` +
      "(ignored by .gitignore, binary, or larger than 1 MB).",
    similar.length > 0
      ? `Did you mean: ${similar.map((f) => `"${f.path}"`).join(", ")}?`
      : 'Paths are relative to the repository root, e.g. "packages/core/src". Use code_read_file with path "" to list the root.',
  );
}

/** A file read from disk. */
export type FileContent = {
  path: string;
  text: string;
  /** Lines without their line breaks (a final newline does not add an empty line). */
  lines: string[];
  /** True if the content's hash differs from the indexed one: line numbers of the index may be off. */
  stale: boolean;
};

/** Reads an indexed file (refusing secret files and symlinks that leave the repo). */
export async function readIndexedFile(index: OpenedIndex, file: IndexedFile): Promise<FileContent> {
  if (isSensitivePath(file.path)) {
    throw new ToolError(
      `"${file.path}" looks like a secrets file (.env, private keys, credentials): its content is never shown.`,
      "If you need to know which settings exist, look for where the code reads them (e.g. code_grep for \"process.env\").",
    );
  }
  const root = await fs.realpath(index.repoPath);
  const absolute = path.join(root, ...file.path.split("/"));
  let real: string;
  let bytes: Buffer;
  try {
    real = await fs.realpath(absolute);
    bytes = await fs.readFile(real);
  } catch {
    throw new ToolError(`"${file.path}" is in the index but cannot be read from disk anymore (deleted or moved since indexing).`);
  }
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new ToolError(`"${file.path}" is a link to a location outside the repository: it is not read.`);
  }
  const stale = createHash("sha256").update(bytes).digest("hex") !== file.hash;
  const text = bytes.toString("utf8");
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return { path: file.path, text, lines, stale };
}

/** The note added when files changed since indexing. */
export function staleNote(paths: readonly string[], repo: string): string {
  const which = paths.length === 1 ? `${paths[0]} changed` : `${paths.length} files changed (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", …" : ""})`;
  return `[Note: ${which} since the repository was indexed: line numbers from the index may be off. To refresh: pnpm codegraph index ${repo}]`;
}
