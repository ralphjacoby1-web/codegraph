/**
 * Turns what the user typed (a local path or a git URL) into a local directory to index.
 *
 * Remote repos are shallow-cloned (`--depth 1`) into a cache under ~/.codegraph/repos and reused
 * on later calls. Uses the system's `git` binary through `execFile` (no shell involved).
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { codegraphHome } from "../home.ts";

/** `execFile` returning a Promise instead of taking a callback. */
const exec = promisify(execFile);

export type ResolvedRepo = {
  /** Absolute local path of the repo (the original directory or the cached clone). */
  path: string;
  /** HEAD commit, or null if the directory is not a git repo. */
  commit: string | null;
  /** Original URL when it came from a remote, otherwise null. */
  url: string | null;
  /** True if an existing cached clone was reused. */
  fromCache: boolean;
};

export type ResolveOptions = {
  /** Where clones are stored. Default: <codegraph home>/repos (~/.codegraph/repos). */
  cacheDir?: string;
  /** Delete the cached clone and clone again. */
  refresh?: boolean;
  /** Never clone: if a URL is not in the cache yet, throw instead (used by read-only commands). */
  noClone?: boolean;
};

const URL_PATTERN = /^(https?|ssh|git|file):\/\//i;
// git's "scp-like" syntax: git@github.com:owner/repo.git
const SCP_PATTERN = /^[\w.-]+@([\w.-]+):(.+)$/;

/** True for git URLs (https://, ssh://, git://, file:// or git@host:path); false for local paths. */
export function isRemoteUrl(input: string): boolean {
  return URL_PATTERN.test(input) || SCP_PATTERN.test(input);
}

/**
 * Relative path inside the cache for a URL: <host>/<owner>/<repo>.
 * Only keeps safe characters and drops "." / ".." segments, so a weird URL cannot escape the cache.
 */
export function cacheKeyForUrl(url: string): string {
  let host: string;
  let pathname: string;
  const scp = SCP_PATTERN.exec(url);
  if (scp && !URL_PATTERN.test(url)) {
    host = scp[1] ?? "";
    pathname = scp[2] ?? "";
  } else {
    const parsed = new URL(url);
    host = parsed.hostname;
    pathname = parsed.pathname;
  }
  const segments = [host, ...pathname.replace(/\.git\/?$/, "").split("/")]
    .map((s) => s.replace(/[^\w.-]/g, "_"))
    .filter((s) => s !== "" && s !== "." && s !== "..");
  if (segments.length < 2) throw new Error(`URL de repo no reconocida: ${url}`);
  return segments.join("/");
}

/**
 * Runs a git command and returns its stdout, trimmed unless `trim: false` (formats where a leading
 * space or a trailing NUL means something, like `status --porcelain -z`).
 */
export async function git(args: string[], cwd?: string, options: { trim?: boolean } = {}): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    // No credential prompts: a private repo fails instead of hanging forever.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    // The MCP server runs git every few seconds: no console window may flash on Windows.
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return options.trim === false ? stdout : stdout.trim();
}

/** HEAD commit of a directory, or null if it is not a git repo. */
export async function headCommit(dir: string): Promise<string | null> {
  try {
    return await git(["rev-parse", "HEAD"], dir);
  } catch {
    return null;
  }
}

/**
 * True if a git working tree has uncommitted changes (modified, added, deleted or untracked
 * files). False for clean trees and for directories that are not git repos.
 */
export async function hasUncommittedChanges(dir: string): Promise<boolean> {
  try {
    return (await git(["status", "--porcelain"], dir)) !== "";
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Converts the user's input (local path or git URL) into a local directory.
 * URLs are cloned with --depth 1 into a cache and reused on later calls.
 */
export async function resolveRepo(input: string, options: ResolveOptions = {}): Promise<ResolvedRepo> {
  if (!isRemoteUrl(input)) {
    const local = path.resolve(input);
    if (!(await fs.stat(local)).isDirectory()) throw new Error(`No es un directorio: ${local}`);
    return { path: local, commit: await headCommit(local), url: null, fromCache: false };
  }

  const cacheDir = options.cacheDir ?? path.join(codegraphHome(), "repos");
  const target = path.join(cacheDir, ...cacheKeyForUrl(input).split("/"));

  if (options.refresh) await fs.rm(target, { recursive: true, force: true });

  if (await exists(target)) {
    return { path: target, commit: await headCommit(target), url: input, fromCache: true };
  }
  if (options.noClone) throw new Error(`${input} no está clonado todavía en ${target}`);

  // Clone into a temporary directory and rename it at the end: if the clone fails halfway,
  // no broken clone is left behind for the next call to mistake for a valid one.
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    // "--" stops a URL starting with "-" from being read as a git option.
    // core.longpaths: on Windows, paths over 260 characters (MAX_PATH) fail to check out unless
    // git is told to use long paths (big repos like microsoft/TypeScript need it). Ignored elsewhere.
    await git(["-c", "core.longpaths=true", "clone", "--depth", "1", "--quiet", "--", input, tmp]);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true });
    const detail = err instanceof Error && "stderr" in err ? String(err.stderr).trim() : String(err);
    throw new Error(`No se pudo clonar ${input}: ${detail}`);
  }
  return { path: target, commit: await headCommit(target), url: input, fromCache: false };
}
