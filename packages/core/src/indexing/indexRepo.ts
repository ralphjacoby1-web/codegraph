/**
 * `indexRepo`: the ONLY function that parses a repo and writes the index (phase 5).
 *
 * Incremental algorithm:
 *  1. resolve the repo (path, commit) and compute its identity (repoId);
 *  2. scan the files (with their content hashes);
 *  3. compare against the previous snapshot of this commit (or the latest of the repo) and classify
 *     every file as new / changed / unchanged / deleted;
 *  4. if this commit is already indexed, nothing changed and its references were resolved with the
 *     current RESOLVER_VERSION → record the run and stop (fast path);
 *  5. for every file, reuse the cached extraction for (hash, language, extractor version), or parse
 *     it (cache miss) — a failing file is recorded and does not stop the run;
 *  6. resolve the references of the WHOLE repo again, from the extractions (pure, in memory, no
 *     parsing), plus the workspace packages read from the package.json files. Resolution is global:
 *     changing file A can change the resolved references of a file B that imports A, so resolving
 *     only the changed files would leave B stale;
 *  6b. compute the global ranking (phase 6): weighted graphs + PageRank, from the resolved references;
 *  7. write the new snapshot in one transaction (all or nothing).
 *
 * The whole run holds the database's write lock: a second indexer of the same repo waits for the
 * first one (see `store/sqlite/writeLock.ts`). Readers are never blocked.
 *
 * Special cases when no file changed:
 * - the references were resolved with another RESOLVER_VERSION (the resolution rules changed): the
 *   normal path runs, but every extraction comes from the cache (nothing is parsed) — steps 6-7
 *   re-resolve, re-rank and rewrite the snapshot (`resolverChanged` says so);
 * - only the ranking was computed with another RANK_VERSION (the weights changed): only the ranking
 *   is recomputed from the stored graph — no parsing, no resolving.
 */
import { performance } from "node:perf_hooks";
import { scanRepo } from "../files/listFiles.ts";
import { parseFile } from "../parsing/parse.ts";
import { extractReferences } from "../refs/extract.ts";
import { graphEdgesFromReferences } from "../rank/graphEdges.ts";
import { computeGlobalRank } from "../rank/rank.ts";
import { RANK_VERSION } from "../rank/weights.ts";
import { RESOLVER_VERSION, resolveReferences } from "../refs/resolve.ts";
import type { FileReferences } from "../refs/types.ts";
import { readWorkspace } from "../refs/workspace.ts";
import { hasUncommittedChanges, resolveRepo, type ResolvedRepo } from "../repo/resolveRepo.ts";
import { isCorruptionError, removeDatabaseFiles } from "../store/sqlite/driver.ts";
import { openSqliteStore } from "../store/sqlite/store.ts";
import { withWriteLock } from "../store/sqlite/writeLock.ts";
import type { EncodedExtraction, IndexedFile, IndexRunStats, RepoRecord } from "../store/types.ts";
import { extractSymbols } from "../symbols/extract.ts";
import type { FileSymbols, SymbolFailure } from "../symbols/types.ts";
import type { ScanOptions } from "../types.ts";
import {
  decodeExtraction,
  encodeExtraction,
  EXTRACTOR_VERSION,
  fromCached,
  toCached,
  type CachedExtraction,
} from "./extraction.ts";
import { defaultDbPath, repoRecordFor } from "./repoId.ts";

export type IndexOptions = {
  /** Database file. Default: one file per repo under ~/.codegraph/index (see `defaultDbPath`). */
  dbPath?: string;
  /** Ignore the extraction cache and parse every file again. */
  rebuild?: boolean;
  /** Override of EXTRACTOR_VERSION (for tests). */
  extractorVersion?: string;
  /** Snapshots kept per repo (older ones are deleted). Default 5. */
  keepSnapshots?: number;
  /** Where URL clones are cached (see `resolveRepo`). */
  cacheDir?: string;
  scan?: ScanOptions;
};

export type IndexResult = {
  repo: RepoRecord;
  /** HEAD commit, or "" if not a git repo. */
  commit: string;
  dirty: boolean;
  dbPath: string;
  run: IndexRunStats;
  failures: SymbolFailure[];
  /** True if the database was found corrupt, deleted, and rebuilt in this run. */
  recoveredFromCorruption: boolean;
  /** True if only the ranking was recomputed (files unchanged, RANK_VERSION changed). */
  rankOnly: boolean;
  /**
   * Set when the base snapshot's references had been resolved with another RESOLVER_VERSION, so
   * this run resolved them again (even if no file changed).
   */
  resolverChanged: { from: string; to: string } | null;
  /**
   * When the snapshot was already up to date (`run.upToDate`), the time it was written: with the
   * commit, it tells a reader whether the snapshot it has open is this one. Otherwise null.
   */
  upToDateSince: string | null;
};

/** Indexes (or re-indexes, incrementally) a repo given as a local path or a git URL. */
export async function indexRepo(input: string, options: IndexOptions = {}): Promise<IndexResult> {
  const resolve = () => resolveRepo(input, options.cacheDir ? { cacheDir: options.cacheDir } : {});
  const resolved = await resolve();
  const dbPath = options.dbPath ?? defaultDbPath(repoRecordFor(resolved));
  // After waiting for another indexer, HEAD may have moved: look again.
  return withWriteLock(dbPath, async (waited) => indexResolved(waited ? await resolve() : resolved, dbPath, options));
}

/** `indexRepo` once the repo is resolved and the write lock is held. */
async function indexResolved(resolved: ResolvedRepo, dbPath: string, options: IndexOptions): Promise<IndexResult> {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const version = options.extractorVersion ?? EXTRACTOR_VERSION;
  const rebuild = options.rebuild ?? false;

  // 1. identity
  const repo = repoRecordFor(resolved);
  const commit = resolved.commit ?? "";
  const dirty = resolved.commit ? await hasUncommittedChanges(resolved.path) : false;

  // 2. scan
  let t = performance.now();
  const { files: entries } = await scanRepo(resolved.path, options.scan);
  const scanMs = performance.now() - t;

  // Steps 3-7 run against the database. The index is derived data: if the file turns out to be
  // corrupt (e.g. damaged by a crash), it is deleted and the repo is indexed again from scratch.
  const attempt = async (): Promise<IndexResult> => {
    const store = openSqliteStore(dbPath, { mode: "write" });
    try {
      // 3. classify against the base snapshot
      const base = await store.snapshotState(repo.repoId, commit);
      const counts = { filesNew: 0, filesChanged: 0, filesUnchanged: 0, filesDeleted: 0 };
      const current = new Set<string>();
      for (const entry of entries) {
        current.add(entry.path);
        const before = base?.files.get(entry.path);
        if (!before) counts.filesNew++;
        else if (before.hash !== entry.hash || before.language !== entry.language) counts.filesChanged++;
        else counts.filesUnchanged++;
      }
      for (const path of base?.files.keys() ?? []) if (!current.has(path)) counts.filesDeleted++;

      // 4. fast path: this commit is indexed with these exact files, extraction and resolution rules
      const resolverChanged = base !== null && base.resolverVersion !== RESOLVER_VERSION
        ? { from: base.resolverVersion, to: RESOLVER_VERSION }
        : null;
      const filesUpToDate =
        base !== null && base.commit === commit && base.extractorVersion === version && !rebuild && resolverChanged === null &&
        counts.filesNew === 0 && counts.filesChanged === 0 && counts.filesDeleted === 0;
      const done = { failures: [], recoveredFromCorruption: false, resolverChanged, upToDateSince: null };
      if (filesUpToDate && base.rankVersion === RANK_VERSION) {
        const info = (await store.openSnapshot(repo.repoId, commit)).info;
        const run = makeRun({ startedAt, version, rebuild, upToDate: true, counts, scanMs, started,
          filesFailed: 0, filesParsed: 0, symbolCount: info.symbolCount, referenceCount: info.referenceCount });
        await store.recordRun(repo.repoId, commit, run);
        return { repo, commit, dirty, dbPath, run, ...done, rankOnly: false, upToDateSince: info.indexedAt };
      }
      if (filesUpToDate) {
        // 4b. only the ranking is stale: recompute it from what the index already has.
        const reader = await store.openSnapshot(repo.repoId, commit);
        t = performance.now();
        const [symbolEdges, fileEdges, stored, files] = await Promise.all([
          reader.symbolGraph(), reader.fileGraph(), reader.allSymbols(), reader.files(),
        ]);
        const rank = computeGlobalRank({ symbolEdges, fileEdges, symbols: stored, paths: files.map((f) => f.path) });
        const rankMs = performance.now() - t;
        const rankRun = { startedAt, version, rebuild, upToDate: false, counts, scanMs, started, rankMs,
          filesFailed: 0, filesParsed: 0, symbolCount: reader.info.symbolCount, referenceCount: reader.info.referenceCount };
        t = performance.now();
        await store.replaceRank(repo.repoId, commit, rank, makeRun(rankRun));
        const run = makeRun({ ...rankRun, writeMs: performance.now() - t });
        return { repo, commit, dirty, dbPath, run, ...done, rankOnly: true };
      }

      // 5. extraction: cache hit by (hash, language, version), or parse
      t = performance.now();
      const cached = new Map<string, CachedExtraction>();
      if (!rebuild) {
        const keys = entries.map((e) => ({ hash: e.hash, language: e.language }));
        for (const e of await store.loadExtractions(keys, version)) cached.set(cacheKey(e.hash, e.language), decodeExtraction(e.data));
      }
      const newExtractions: EncodedExtraction[] = [];
      const symbols: FileSymbols[] = [];
      const fileRefs: FileReferences[] = [];
      const files: IndexedFile[] = [];
      const failures: SymbolFailure[] = [];
      let filesParsed = 0;

      for (const entry of entries) {
        const key = cacheKey(entry.hash, entry.language);
        let extraction = cached.get(key);
        if (!extraction) {
          try {
            const parsed = await parseFile(resolved.path, entry);
            const fileSymbols = extractSymbols(parsed);
            extraction = toCached(fileSymbols, extractReferences(parsed, fileSymbols));
            filesParsed++;
            cached.set(key, extraction); // a second file with the same content reuses it
            newExtractions.push({ hash: entry.hash, language: entry.language, data: encodeExtraction(extraction) });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            failures.push({ path: entry.path, message });
            files.push({ ...fileRow(entry), status: "failed", issueCount: 0, error: message });
            continue;
          }
        }
        const { symbols: s, refs } = fromCached(extraction, entry.path, entry.language);
        symbols.push(s);
        fileRefs.push(refs);
        files.push({ ...fileRow(entry), status: s.status, issueCount: s.issueCount, error: null });
      }
      const extractMs = performance.now() - t;

      // 6. resolve the whole repo from the extractions (no parsing) and the workspace packages
      t = performance.now();
      const workspace = await readWorkspace(resolved.path, entries.map((e) => e.path));
      const references = resolveReferences(symbols, fileRefs, { workspace });
      const resolveMs = performance.now() - t;

      // 6b. global ranking from the resolved references
      t = performance.now();
      const allSymbols = symbols.flatMap((f) => f.symbols);
      const { symbolEdges, fileEdges } = graphEdgesFromReferences(references);
      const rank = computeGlobalRank({ symbolEdges, fileEdges, symbols: allSymbols, paths: files.map((f) => f.path) });
      const rankMs = performance.now() - t;

      // 7. write everything in one transaction
      t = performance.now();
      const partialRun = { startedAt, version, rebuild, upToDate: false, counts, scanMs, started,
        filesFailed: failures.length, filesParsed, symbolCount: allSymbols.length, referenceCount: references.length };
      await store.writeSnapshot({
        repo,
        commit,
        dirty,
        extractorVersion: version,
        resolverVersion: RESOLVER_VERSION,
        files,
        symbols: allSymbols,
        references,
        newExtractions,
        rank,
        run: makeRun({ ...partialRun, extractMs, resolveMs, rankMs }),
        keepSnapshots: options.keepSnapshots ?? 5,
      });
      const writeMs = performance.now() - t;
      const run = makeRun({ ...partialRun, extractMs, resolveMs, rankMs, writeMs });
      return { repo, commit, dirty, dbPath, run, ...done, failures, rankOnly: false };
    } finally {
      await store.close();
    }

  };
  try {
    return await attempt();
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    removeDatabaseFiles(dbPath);
    return { ...(await attempt()), recoveredFromCorruption: true };
  }
}

function cacheKey(hash: string, language: string | null): string {
  return `${hash}:${language ?? ""}`;
}

function fileRow(entry: { path: string; hash: string; language: string | null; sizeBytes: number }) {
  return { path: entry.path, hash: entry.hash, language: entry.language, sizeBytes: entry.sizeBytes };
}

function makeRun(p: {
  startedAt: string;
  version: string;
  rebuild: boolean;
  upToDate: boolean;
  counts: { filesNew: number; filesChanged: number; filesUnchanged: number; filesDeleted: number };
  scanMs: number;
  started: number;
  filesFailed: number;
  filesParsed: number;
  symbolCount: number;
  referenceCount: number;
  extractMs?: number;
  resolveMs?: number;
  rankMs?: number;
  writeMs?: number;
}): IndexRunStats {
  return {
    startedAt: p.startedAt,
    extractorVersion: p.version,
    rebuild: p.rebuild,
    upToDate: p.upToDate,
    ...p.counts,
    filesFailed: p.filesFailed,
    filesParsed: p.filesParsed,
    symbolCount: p.symbolCount,
    referenceCount: p.referenceCount,
    scanMs: p.scanMs,
    extractMs: p.extractMs ?? 0,
    resolveMs: p.resolveMs ?? 0,
    rankMs: p.rankMs ?? 0,
    writeMs: p.writeMs ?? 0,
    totalMs: performance.now() - p.started,
  };
}
