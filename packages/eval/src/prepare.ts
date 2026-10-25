/**
 * `eval prepare`: puts every repository of the dataset at its pinned commit and indexes it. It is a
 * separate step on purpose: indexing and querying are separate operations (an eval run only reads
 * indexes, like `ask`), and a dry run needs the indexes to check that the dataset's symbols and
 * line ranges exist.
 *
 * Each repository gets its own checkout, `<codegraph home>/evals/checkouts/<name>@<sha12>`, apart
 * from the clone cache of `codegraph index <url>` (that one follows the default branch) and from
 * this project's working copy (whose uncommitted changes must not move the right answer). The
 * checkout fetches only the pinned commit (`--depth 1`); if the server refuses to fetch a commit by
 * sha, everything is fetched and the commit checked out.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { codegraphHome, indexRepo, openIndex, type IndexResult } from "@codegraph/core";
import type { RepoSpec } from "./dataset.ts";

const exec = promisify(execFile);

export function checkoutDir(repo: Pick<RepoSpec, "name" | "commit">, home: string = codegraphHome()): string {
  return path.join(home, "evals", "checkouts", `${repo.name}@${repo.commit.slice(0, 12)}`);
}

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec("git", ["-c", "core.longpaths=true", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

async function headOf(dir: string): Promise<string | null> {
  try {
    return await git(["rev-parse", "HEAD"], dir);
  } catch {
    return null;
  }
}

/** Is the repository checked out at its commit and indexed? (What `eval run` requires.) */
export async function checkoutState(repo: RepoSpec, home?: string): Promise<{ dir: string; ready: boolean; problem: string | null }> {
  const dir = checkoutDir(repo, home);
  const head = await headOf(dir);
  if (head !== repo.commit) {
    return { dir, ready: false, problem: head === null ? "no está clonado" : `el checkout está en ${head.slice(0, 12)}, no en ${repo.commit.slice(0, 12)}` };
  }
  try {
    const index = await openIndex(dir);
    await index.store.close();
    return { dir, ready: true, problem: null };
  } catch {
    return { dir, ready: false, problem: "no está indexado" };
  }
}

/**
 * Clones (if needed) and indexes one repository at its pinned commit. Indexing an index that is
 * already up to date is the fast path of `indexRepo` (nothing parsed), so preparing twice is cheap.
 */
export async function prepareRepo(repo: RepoSpec, options: { home?: string; onStep?: (step: string) => void } = {}): Promise<{ dir: string; cloned: boolean; index: IndexResult }> {
  const dir = checkoutDir(repo, options.home);
  const step = options.onStep ?? (() => undefined);
  let cloned = false;
  if ((await headOf(dir)) !== repo.commit) {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    step(`clonando ${repo.source} en ${repo.commit.slice(0, 12)}`);
    await git(["init", "--quiet"], dir);
    await git(["config", "core.longpaths", "true"], dir);
    await git(["remote", "add", "origin", repo.source], dir);
    try {
      await git(["fetch", "--quiet", "--depth", "1", "origin", repo.commit], dir);
    } catch {
      step("el servidor no da un commit suelto: bajando todo el historial");
      await git(["fetch", "--quiet", "origin"], dir);
    }
    await git(["checkout", "--quiet", "--detach", repo.commit], dir);
    cloned = true;
  }
  step("indexando");
  const index = await indexRepo(dir);
  return { dir, cloned, index };
}
