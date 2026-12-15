/**
 * Keeps the index in step with the files on disk: before each tool call the server asks this guard,
 * which notices edits and commits and re-indexes, so nobody has to run `codegraph index` by hand.
 *
 * `beforeCall()`:
 *  1. at most once every `intervalMs`, computes the fingerprint of the working tree (a few git
 *     commands and a stat per modified file, ~0.1 s);
 *  2. if it is not the one of the last indexing, starts a re-index — one at a time, shared by every
 *     call that arrives meanwhile (the index is incremental: only changed files are parsed);
 *  3. waits for it until it has been running for `waitMs`. Small repos finish in time and the call
 *     sees the new code; big ones answer with the previous index plus a note, and the new one is
 *     used when it is ready. The limit counts from the start of the re-index, not of each call:
 *     otherwise, while a big repo takes 20 s, every call would lose `waitMs` for nothing.
 *
 * The re-index runs in ANOTHER PROCESS (see `reindex.ts`). In this one it would freeze the server:
 * resolving and writing are synchronous (measured on Saleor, 4,700 files: 17 s without attending
 * anything, the `waitMs` timer included).
 *
 * The tools of core still never index: this is a decision of the server, taken before the query.
 *
 * An index that exists is always kept up to date. The FIRST one is only created for a directory that
 * is clearly a project (see `canCreateIndex`): a client can open any directory, the user's home
 * included, and indexing all of it unasked is not what anyone wants.
 *
 * Without git there is no cheap fingerprint: the indexer itself checks (it hashes every file), at
 * most every `noGitIntervalMs`.
 *
 * Nothing here throws to the caller: a failure is logged and the call answers with what there is.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultDbPath, repoRecordFor, resolveRepo, workingTreeFingerprint, type ToolContext } from "@codegraph/core";
import { reindexInChild, type ReindexResult } from "./reindex.ts";

export const DEFAULT_FRESH_INTERVAL_MS = 2000;
export const DEFAULT_FRESH_WAIT_MS = 3000;
export const NO_GIT_INTERVAL_MS = 30_000;
/** A failed re-index of the same files is not repeated before this (a new edit does retry). */
export const RETRY_AFTER_FAILURE_MS = 30_000;

/** Added to an answer given while the index is being built or updated. */
export const UPDATING_NOTE =
  "[Note: the index is being updated in the background because the files changed. Symbols, references and line numbers above may be from the previous version " +
  "(or missing, if the repository is being indexed for the first time). Call again in a few seconds for the current ones; nobody needs to run a command.]";

/** Added to an answer when the last attempt to update the index failed. */
export const failedNote = (repo: string): string =>
  `[Note: the files changed but updating the index failed, so symbols, references and line numbers above may be outdated. The user can see why with: pnpm codegraph index ${repo}]`;

export type Freshness = { stale: false } | { stale: true; note: string };

/** What the environment or a test can set. */
export type FreshnessOptions = {
  /** Minimum time between two checks for changes. */
  intervalMs?: number;
  /** Longest a call waits for a re-index, counted from the start of the re-index. */
  waitMs?: number;
  noGitIntervalMs?: number;
  /** Runs `indexRepo` on the repo. Default: in a child process. */
  reindex?: () => Promise<ReindexResult>;
};

export type FreshnessGuard = {
  /** Call it before every tool call. Never throws. */
  beforeCall(): Promise<Freshness>;
  /** Resolves when no check or re-index is running (tests, measurements). */
  idle(): Promise<void>;
  /** Stops checking. A re-index in progress finishes on its own, in its process. */
  close(): void;
};

export type FreshnessTarget = {
  /** A local path (git URLs are not guarded: their clone only changes when someone refreshes it). */
  repo: string;
  dbPath?: string;
  context: ToolContext;
  log: (message: string) => void;
  /** Called after the context dropped the old index. */
  onRefresh?: () => void;
};

const FRESH: Freshness = { stale: false };
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Whether a directory without an index may get one unasked: it is the top of a git repo (or of a
 * worktree, where .git is a file) and not the user's home. Being somewhere inside a git repo is not
 * enough: some people version their home directory, and then everything under it would qualify.
 */
export function canCreateIndex(repo: string): boolean {
  const dir = path.resolve(repo);
  return fs.existsSync(path.join(dir, ".git")) && path.relative(os.homedir(), dir) !== "";
}

async function indexExists(target: FreshnessTarget): Promise<boolean> {
  return fs.existsSync(target.dbPath ?? defaultDbPath(repoRecordFor(await resolveRepo(target.repo, { noClone: true }))));
}

export function createFreshnessGuard(target: FreshnessTarget, options: FreshnessOptions = {}): FreshnessGuard {
  const { repo, context, log } = target;
  const intervalMs = options.intervalMs ?? DEFAULT_FRESH_INTERVAL_MS;
  const waitMs = options.waitMs ?? DEFAULT_FRESH_WAIT_MS;
  const noGitIntervalMs = options.noGitIntervalMs ?? NO_GIT_INTERVAL_MS;
  const reindex = options.reindex ?? (() => reindexInChild(repo, target.dbPath ? { dbPath: target.dbPath } : {}));

  let closed = false;
  let lastCheck = -Infinity;
  let lastNoGitRun = -Infinity;
  /** Fingerprint of the files the index was last built from. Unknown until the first run. */
  let indexed: string | null = null;
  let failure: { fingerprint: string | null; at: number } | null = null;
  let checking: Promise<void> | null = null;
  let running: { startedAt: number; done: Promise<void> } | null = null;

  /** Drops the open index, unless the indexer found that it is exactly the current one. */
  const refreshContext = async (result: ReindexResult): Promise<void> => {
    if (result.upToDate) {
      const open = await context.index().catch(() => null);
      if (open && open.commit === result.commit && open.reader.info.indexedAt === result.upToDateSince) return;
    }
    await context.refresh();
    target.onRefresh?.();
  };

  /**
   * Starts the re-index. `fingerprint` was taken BEFORE it: an edit made while it runs gives another
   * fingerprint, so a later check starts a new one.
   */
  const start = (fingerprint: string | null): void => {
    const startedAt = performance.now();
    const run = async (): Promise<void> => {
      try {
        const result = await reindex();
        if (!closed) await refreshContext(result);
        indexed = fingerprint;
        failure = null;
        const what = result.upToDate ? "ya al día" : `actualizado (${result.filesParsed} archivos parseados)`;
        log(`índice ${what} @ ${result.commit.slice(0, 12) || "(sin git)"}, ${Math.round(performance.now() - startedAt)} ms`);
      } catch (err) {
        failure = { fingerprint, at: performance.now() };
        log(`no se pudo actualizar el índice: ${messageOf(err)}`);
      } finally {
        running = null;
      }
    };
    running = { startedAt, done: run() };
  };

  const check = async (): Promise<void> => {
    lastCheck = performance.now();
    // First, so that a directory that will not be indexed costs nothing (git status on a home is slow).
    if (!canCreateIndex(repo) && !(await indexExists(target))) return;
    const fingerprint = await workingTreeFingerprint(repo);
    if (closed) return;
    if (fingerprint === null) {
      if (performance.now() - lastNoGitRun < noGitIntervalMs) return;
      lastNoGitRun = performance.now();
      start(null);
      return;
    }
    if (fingerprint === indexed) {
      failure = null; // e.g. the edit that could not be indexed was undone
      return;
    }
    if (failure?.fingerprint === fingerprint && performance.now() - failure.at < RETRY_AFTER_FAILURE_MS) return;
    start(fingerprint);
  };

  /** Checks if it is time to, then waits for the re-index in progress, if any. */
  const settle = async (): Promise<void> => {
    if (!closed && !running && !checking && performance.now() - lastCheck >= intervalMs) {
      checking = check()
        .catch((err: unknown) => log(`no se pudo comprobar si el índice está al día: ${messageOf(err)}`))
        .finally(() => {
          checking = null;
        });
    }
    if (checking) await checking;
    if (running) await running.done;
  };

  return {
    async beforeCall() {
      const budget = running ? Math.max(0, waitMs - (performance.now() - running.startedAt)) : waitMs;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), budget);
      });
      const outcome = await Promise.race([settle(), timeout]);
      clearTimeout(timer);
      if (outcome === "timeout") return { stale: true, note: UPDATING_NOTE };
      return failure ? { stale: true, note: failedNote(repo) } : FRESH;
    },
    async idle() {
      while (checking || running) await (checking ?? running?.done);
    },
    close() {
      closed = true;
    },
  };
}

/**
 * The guard's configuration from the environment, or null with CODEGRAPH_AUTO_INDEX=off.
 * - CODEGRAPH_AUTO_INDEX: on (default) | off.
 * - CODEGRAPH_FRESH_INTERVAL_MS (2000) and CODEGRAPH_FRESH_WAIT_MS (3000): see `FreshnessOptions`.
 */
export function freshnessFromEnv(env: NodeJS.ProcessEnv = process.env): FreshnessOptions | null {
  const auto = env.CODEGRAPH_AUTO_INDEX?.trim().toLowerCase() || "on";
  if (auto !== "on" && auto !== "off") throw new Error(`CODEGRAPH_AUTO_INDEX="${auto}": tiene que ser on u off`);
  const milliseconds = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    if (!/^\d+$/.test(raw)) throw new Error(`${name}="${raw}": tiene que ser un número de milisegundos`);
    return Number(raw);
  };
  const intervalMs = milliseconds("CODEGRAPH_FRESH_INTERVAL_MS", DEFAULT_FRESH_INTERVAL_MS);
  const waitMs = milliseconds("CODEGRAPH_FRESH_WAIT_MS", DEFAULT_FRESH_WAIT_MS);
  return auto === "off" ? null : { intervalMs, waitMs };
}
