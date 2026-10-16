/**
 * Identity of a repo in the index, and where its database lives.
 *
 * - A URL is identified by its normalized form, the same key as the clone cache:
 *   "https://github.com/expressjs/express.git" → "github.com/expressjs/express".
 * - A local directory is identified by its absolute path: "local:c:/users/me/projects/app".
 *   Not by its git remote: two checkouts of the same repo (with different uncommitted changes)
 *   would overwrite each other's index. The price: moving the folder makes it a new repo.
 *
 * The commit is NOT part of the repoId: a repo has one snapshot per indexed commit.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { codegraphHome } from "../home.ts";
import { cacheKeyForUrl, type ResolvedRepo } from "../repo/resolveRepo.ts";
import type { RepoRecord } from "../store/types.ts";

/** Normalized absolute path: forward slashes, lowercase drive letter on Windows. */
function normalizePath(p: string): string {
  return path.resolve(p).split(path.sep).join("/").replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`);
}

/** The repo's identity record. */
export function repoRecordFor(repo: ResolvedRepo): RepoRecord {
  if (repo.url) return { repoId: cacheKeyForUrl(repo.url), kind: "url", location: repo.url };
  const abs = normalizePath(repo.path);
  return { repoId: `local:${abs}`, kind: "local", location: abs };
}

/**
 * Default database file of a repo: one SQLite file per repo, outside the indexed repo.
 * - URL:   <home>/index/github.com__expressjs__express.db
 * - local: <home>/index/<folder name>-<first 10 chars of sha1(path)>.db
 */
export function defaultDbPath(record: RepoRecord, home = codegraphHome()): string {
  const name =
    record.kind === "url"
      ? record.repoId.replace(/\//g, "__")
      : `${path.posix.basename(record.location) || "root"}-${createHash("sha1").update(record.location).digest("hex").slice(0, 10)}`;
  return path.join(home, "index", `${name.replace(/[^\w.-]/g, "_")}.db`);
}
