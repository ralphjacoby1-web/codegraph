/**
 * Read side of the index: open the snapshot of a repo's CURRENT commit, without indexing anything.
 *
 * Indexing and querying are separate operations: if there is no index for this repo and commit,
 * this throws `IndexNotFoundError` (whose message says to run `codegraph index`) instead of
 * building one on the fly.
 */
import fs from "node:fs";
import { resolveRepo } from "../repo/resolveRepo.ts";
import { openSqliteStore } from "../store/sqlite/store.ts";
import { IndexNotFoundError, type RepoRecord, type SnapshotReader, type SymbolStore } from "../store/types.ts";
import { defaultDbPath, repoRecordFor } from "./repoId.ts";

export type OpenIndexOptions = {
  /** Database file (default: the same one `indexRepo` uses). */
  dbPath?: string;
  /** Commit to read; default: the repo's current HEAD ("" if not a git repo). */
  commit?: string;
  /** Where URL clones are cached. */
  cacheDir?: string;
};

export type OpenedIndex = {
  repo: RepoRecord;
  commit: string;
  dbPath: string;
  /** The repo's local directory (for tools that need to read files). */
  repoPath: string;
  store: SymbolStore;
  reader: SnapshotReader;
};

/** Opens the index of a repo for reading. Remember to `store.close()` when done. */
export async function openIndex(input: string, options: OpenIndexOptions = {}): Promise<OpenedIndex> {
  let resolved;
  try {
    resolved = await resolveRepo(input, { noClone: true, ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}) });
  } catch (err) {
    throw new IndexNotFoundError(input, "", err instanceof Error ? err.message : String(err));
  }
  const repo = repoRecordFor(resolved);
  const commit = options.commit ?? resolved.commit ?? "";
  const dbPath = options.dbPath ?? defaultDbPath(repo);
  if (!fs.existsSync(dbPath)) throw new IndexNotFoundError(repo.repoId, commit, `no existe ${dbPath}`);

  let store: SymbolStore;
  try {
    store = openSqliteStore(dbPath, { mode: "read" });
  } catch (err) {
    throw new IndexNotFoundError(repo.repoId, commit, err instanceof Error ? err.message : String(err));
  }
  try {
    const reader = await store.openSnapshot(repo.repoId, commit);
    return { repo, commit, dbPath, repoPath: resolved.path, store, reader };
  } catch (err) {
    await store.close();
    throw err;
  }
}
